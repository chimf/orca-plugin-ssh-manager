import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { Duplex } from 'node:stream'
import type { OrcaWorkerApi } from 'orca/worker'
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from '../../dist/ssh2-runtime.mjs'
import { toJson } from '../shared/format.ts'
import type {
  PortForwardRuntime,
  SshAuthPromptPayload,
  SshHostKeyPromptPayload,
  SshServerInput,
  SshServerProfile,
  SshSessionInfo,
  SshTestResult
} from '../shared/types.ts'
import { classifySshConnectError } from './errors.ts'
import { expandLocalPath } from './local-dialogs.ts'
import { PortForwardManager } from './port-forward.ts'
import type { PluginStore, ResolvedServerSecrets } from './store.ts'

const MAX_SCROLLBACK_BYTES = 64 * 1024
const TERMINAL_COALESCE_MS = 55
const TERMINAL_MAX_CHUNK_BYTES = 40 * 1024
const PROMPT_TIMEOUT_MS = 90_000

interface PendingAuthPrompt {
  resolve: (answers: string[]) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface PendingHostKeyPrompt {
  resolve: (accepted: boolean) => void
  timer: NodeJS.Timeout
}

export interface LiveSshSession {
  info: SshSessionInfo
  client: Client
  jumpClients: Client[]
  shell?: ClientChannel
  sftp?: SFTPWrapper
  sftpPromise?: Promise<SFTPWrapper>
  scrollback: string
  pendingChunks: string[]
  pendingLength: number
  outputSeq: number
  flushTimer?: NodeJS.Timeout
  lastFlushAt: number
  cols: number
  rows: number
  closedByUser: boolean
}

export interface SshManagerOptions {
  /** For headless testing or automated checks when no panel is listening to host key prompts. */
  autoAcceptHostKeyInTests?: boolean
  /** Optional override for interactive auth prompt handling (used in tests). */
  onAuthPrompt?: (payload: SshAuthPromptPayload) => void
  /** Optional override for host key prompt handling (used in tests). */
  onHostKeyPrompt?: (payload: SshHostKeyPromptPayload) => void
}

function parseHostKeyAlgorithm(keyBuf: Buffer): string | undefined {
  try {
    if (keyBuf.length < 4) return undefined
    const len = keyBuf.readUInt32BE(0)
    if (len <= 0 || len > 64 || 4 + len > keyBuf.length) return undefined
    return keyBuf.subarray(4, 4 + len).toString('ascii')
  } catch {
    return undefined
  }
}

export function computeHostKeyFingerprint(keyBuf: Buffer | string): string {
  const buf = typeof keyBuf === 'string' ? Buffer.from(keyBuf, 'binary') : keyBuf
  const digest = createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

function nativeTarget(server: SshServerProfile, jump = false): string {
  if (!/^[\w.][\w.-]*$/.test(server.username) || !/^[\w:][\w.:-]*$/.test(server.host) ||
      !Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
    throw new Error('主机名、用户名或端口无法安全传入原生终端，请使用内置终端')
  }
  const host = jump && server.host.includes(':') ? '[' + server.host + ']' : server.host
  return server.username + '@' + host + (jump && server.port !== 22 ? ':' + server.port : '')
}

export class SshSessionManager {
  onSessionEnd?: (sessionId: string) => void
  private readonly connecting = new Set<Client>()
  private generation = 0
  private readonly reconnecting = new Set<string>()
  private disposed = false
  private readonly sessions = new Map<string, LiveSshSession>()
  private readonly pendingAuth = new Map<string, PendingAuthPrompt>()
  private readonly pendingHostKey = new Map<string, PendingHostKeyPrompt>()
  readonly portForwards: PortForwardManager

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly store: PluginStore,
    private readonly options: SshManagerOptions = {}
  ) {
    this.portForwards = new PortForwardManager((forwards) => {
      this.orca.panels.post('forward.updated', toJson({ forwards }))
    })
  }

  listSessions(): SshSessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info }))
  }

  getSession(sessionId: string): LiveSshSession | undefined {
    return this.sessions.get(sessionId)
  }

  findActiveSessionByServerId(serverId: string): LiveSshSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.info.serverId === serverId && session.info.status === 'connected') {
        return session
      }
    }
    return undefined
  }

  respondAuthPrompt(promptId: string, answers: string[], cancelled?: boolean): boolean {
    const pending = this.pendingAuth.get(promptId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingAuth.delete(promptId)
    if (cancelled) {
      pending.reject(new Error('用户取消了交互式认证'))
    } else {
      pending.resolve(answers)
    }
    return true
  }

  respondHostKeyPrompt(promptId: string, accepted: boolean): boolean {
    const pending = this.pendingHostKey.get(promptId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingHostKey.delete(promptId)
    pending.resolve(accepted)
    return true
  }

  private emitSessionUpdated(session: LiveSshSession): void {
    this.orca.panels.post('session.updated', toJson({ session: { ...session.info } }))
    void this.updateStatusBar()
  }

  async updateStatusBar(): Promise<void> {
    const connectedCount = [...this.sessions.values()].filter((s) => s.info.status === 'connected').length
    try {
      await this.orca.host.call('statusBar.update', {
        id: 'ssh-manager-status',
        text: connectedCount > 0 ? `SSH (${connectedCount})` : 'SSH',
        tone: connectedCount > 0 ? 'success' : 'neutral',
        tooltip:
          connectedCount > 0
            ? `SSH 管理：当前 ${connectedCount} 个活跃 SSH 会话`
            : 'SSH 管理（点击查看连接与编辑同步状态）'
      })
    } catch {
      // statusBar.update is desktop-only; ignore when unavailable
    }
  }

  private async buildConnectConfig(
    profile: {
      id: string
      name: string
      host: string
      port: number
      username: string
      authType: SshServerProfile['authType']
      privateKeyPath?: string
      agentForward?: boolean
      keepaliveIntervalSec?: number
      readyTimeoutSec?: number
    },
    secrets: ResolvedServerSecrets,
    signal: AbortSignal,
    waitingForUser: (waiting: boolean) => void,
    sock?: Duplex,
    onFingerprint?: (fp: string) => void
  ): Promise<ConnectConfig> {
    if (profile.privateKeyPath && /[\r\n]|-----BEGIN .*PRIVATE KEY/.test(profile.privateKeyPath)) {
      throw new Error('私钥路径只能填写文件路径')
    }
    if (!profile.host || !profile.username || !Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) {
      throw new Error('未配置有效的主机、账号和端口')
    }
    const settings = await this.store.getSettings()
    const keepaliveSec = profile.keepaliveIntervalSec ?? settings.defaultKeepaliveSec
    const timeoutSec = profile.readyTimeoutSec ?? settings.defaultTimeoutSec

    const cfg: ConnectConfig = {
      host: profile.host,
      port: profile.port,
      username: profile.username,
      readyTimeout: Math.max(3000, Math.min(120000, timeoutSec * 1000 || 15000)),
      keepaliveInterval: keepaliveSec > 0 ? keepaliveSec * 1000 : 0,
      keepaliveCountMax: 3,
      sock
    }

    if (profile.authType === 'password') {
      if (!secrets.password) {
        throw new Error('未配置登录密码，请先在服务器设置中填写密码')
      }
      cfg.password = secrets.password
      // Also allow keyboard-interactive fallback when servers disable plain password auth
      cfg.tryKeyboard = true
    } else if (profile.authType === 'privateKey') {
      let keyContent: Buffer | string | undefined
      if (secrets.privateKeyText && secrets.privateKeyText.trim()) {
        keyContent = secrets.privateKeyText
      } else if (profile.privateKeyPath && profile.privateKeyPath.trim()) {
        const resolvedPath = expandLocalPath(profile.privateKeyPath)
        if (!existsSync(resolvedPath)) {
          const err = new Error(`找不到私钥文件：${resolvedPath}`) as Error & { code?: string }
          err.code = 'ENOENT'
          throw err
        }
        const st = statSync(resolvedPath)
        if (!st.isFile() || st.size > 1024 * 1024) throw new Error('私钥必须是 1 MB 以内的普通文件')
        keyContent = readFileSync(resolvedPath)
      } else {
        throw new Error('未配置私钥文件或私钥内容')
      }
      cfg.privateKey = keyContent
      if (secrets.passphrase) {
        cfg.passphrase = secrets.passphrase
      }
    } else if (profile.authType === 'agent') {
      const agentSocket =
        process.env.SSH_AUTH_SOCK ||
        (process.platform === 'win32' ? 'pageant' : undefined)
      if (!agentSocket) {
        throw new Error('未检测到 SSH_AUTH_SOCK 环境变量，请先启动 ssh-agent 并加载密钥')
      }
      cfg.agent = agentSocket
      cfg.agentForward = Boolean(profile.agentForward)
    } else if (profile.authType === 'keyboardInteractive') {
      cfg.tryKeyboard = true
    }

    // Host Key Fingerprint Verification (async callback supported by ssh2 v1.x)
    const hostPort = `${profile.host.toLowerCase()}:${profile.port}`
    cfg.hostVerifier = ((key: Buffer, verify: (valid: boolean) => void) => {
      const fingerprint = computeHostKeyFingerprint(key)
      const algorithm = parseHostKeyAlgorithm(key)
      onFingerprint?.(fingerprint)

      void (async () => {
        try {
          const known = await this.store.getKnownHost(hostPort)
          if (signal.aborted) return
          const now = Date.now()
          if (known && known.fingerprint === fingerprint) {
            await this.store.saveKnownHost({ ...known, lastVerifiedAt: now, algorithm: algorithm || known.algorithm }, known.fingerprint)
            if (!signal.aborted) verify(true)
            return
          }

          if (!known && (settings.hostKeyPolicy === 'accept-new' || this.options.autoAcceptHostKeyInTests)) {
            await this.store.saveKnownHost({
              hostPort,
              fingerprint,
              algorithm,
              firstSeenAt: now,
              lastVerifiedAt: now
            })
            if (!signal.aborted) verify(true)
            return
          }

          // Unknown (with policy=ask) OR fingerprint changed (ALWAYS warn!)
          const promptId = `hk_${randomUUID().slice(0, 10)}`
          const payload: SshHostKeyPromptPayload = {
            promptId,
            serverId: profile.id,
            serverName: profile.name,
            host: profile.host,
            port: profile.port,
            status: known ? 'changed' : 'unknown',
            fingerprint,
            previousFingerprint: known?.fingerprint,
            algorithm
          }

          waitingForUser(true)
          const accepted = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => {
              this.pendingHostKey.delete(promptId)
              this.orca.panels.post('ssh.prompt.closed', { promptId })
              resolve(false)
            }, PROMPT_TIMEOUT_MS)
            this.pendingHostKey.set(promptId, { resolve, timer })
            signal.addEventListener('abort', () => {
              if (this.respondHostKeyPrompt(promptId, false)) this.orca.panels.post('ssh.prompt.closed', { promptId })
            }, { once: true })
            if (this.options.onHostKeyPrompt) {
              this.options.onHostKeyPrompt(payload)
            } else {
              this.orca.panels.post('ssh.hostkey.prompt', toJson(payload))
            }
          }).finally(() => waitingForUser(false))

          if (signal.aborted) return
          if (accepted) {
            await this.store.saveKnownHost({
              hostPort,
              fingerprint,
              algorithm,
              firstSeenAt: known?.firstSeenAt ?? now,
              lastVerifiedAt: now
            }, known?.fingerprint)
          }
          if (!signal.aborted) verify(accepted)
        } catch {
          if (!signal.aborted) verify(false)
        }
      })()
    }) as unknown as ConnectConfig['hostVerifier']

    return cfg
  }

  private attachKeyboardInteractive(
    client: Client,
    profile: { id: string; name: string; authType: SshServerProfile['authType'] },
    secrets: ResolvedServerSecrets,
    signal: AbortSignal,
    waitingForUser: (waiting: boolean) => void,
    sessionId?: string
  ): void {
    let answeredPassword = false
    client.on('keyboard-interactive', (name, instructions, _lang, prompts, finish) => {
      // If authType is password and server only asks a single password prompt, auto-answer once
      if (
        !answeredPassword && profile.authType === 'password' &&
        secrets.password &&
        prompts.length === 1 &&
        /password|口令|密码/i.test(prompts[0].prompt) &&
        !prompts[0].echo
      ) {
        answeredPassword = true
        finish([secrets.password])
        return
      }

      if (prompts.length === 0) {
        finish([])
        return
      }

      const promptId = `kbi_${randomUUID().slice(0, 10)}`
      const payload: SshAuthPromptPayload = {
        promptId,
        sessionId,
        serverId: profile.id,
        serverName: profile.name,
        name: name || 'SSH 交互式验证 (MFA / 2FA)',
        instructions: instructions || '',
        prompts: prompts.map((p) => ({ prompt: p.prompt, echo: Boolean(p.echo) }))
      }

      waitingForUser(true)
      const timer = setTimeout(() => {
        this.pendingAuth.delete(promptId)
        this.orca.panels.post('ssh.prompt.closed', { promptId })
        client.emit('error', Object.assign(new Error('交互式认证超时'), { code: 'AUTH_TIMEOUT' }))
        client.destroy()
      }, PROMPT_TIMEOUT_MS)

      this.pendingAuth.set(promptId, {
        resolve: (answers) => {
          waitingForUser(false)
          finish(answers)
        },
        reject: err => {
          client.emit('error', Object.assign(err, { code: 'AUTH_CANCELLED' }))
          client.destroy()
        },
        timer
      })

      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        if (this.pendingAuth.delete(promptId)) this.orca.panels.post('ssh.prompt.closed', { promptId })
      }, { once: true })

      if (this.options.onAuthPrompt) {
        this.options.onAuthPrompt(payload)
      } else {
        this.orca.panels.post('ssh.auth.prompt', toJson(payload))
      }
    })
  }

  private async establishRawClient(
    profile: {
      id: string
      name: string
      host: string
      port: number
      username: string
      authType: SshServerProfile['authType']
      privateKeyPath?: string
      agentForward?: boolean
      jumpHostId?: string | null
      keepaliveIntervalSec?: number
      readyTimeoutSec?: number
    },
    secrets: ResolvedServerSecrets,
    sessionId?: string,
    requestSignal?: AbortSignal,
    visitedIds = new Set<string>()
  ): Promise<{ client: Client; jumpClients: Client[]; jumpChain: string[]; fingerprint?: string; banner?: string }> {
    requestSignal?.throwIfAborted()
    if (visitedIds.has(profile.id)) {
      throw new Error('跳板机配置存在循环引用')
    }
    if (visitedIds.size >= 5) {
      throw new Error('跳板机级联层级不能超过 5 层')
    }
    const nextVisited = new Set(visitedIds)
    nextVisited.add(profile.id)

    let sock: Duplex | undefined
    const jumpClients: Client[] = []
    const jumpChain: string[] = []

    if (profile.jumpHostId) {
      const jumpProfile = await this.store.getServer(profile.jumpHostId)
      if (!jumpProfile) {
        throw new Error('配置的跳板机服务器不存在，请检查跳板机设置')
      }
      const jumpSecrets = await this.store.getServerSecrets(jumpProfile.id)
      const jumpEstablished = await this.establishRawClient(jumpProfile, jumpSecrets, sessionId, requestSignal, nextVisited)
      jumpClients.push(...jumpEstablished.jumpClients, jumpEstablished.client)
      jumpChain.push(...jumpEstablished.jumpChain, jumpProfile.name)

      try {
        sock = await new Promise<Duplex>((resolve, reject) => {
          const timeout = setTimeout(() => reject(Object.assign(new Error('跳板机转发超时'), { code: 'ETIMEDOUT' })),
            (profile.readyTimeoutSec ?? 15) * 1000)
          jumpEstablished.client.forwardOut('127.0.0.1', 0, profile.host, profile.port, (err, stream) => {
            clearTimeout(timeout)
            if (err) reject(new Error(`跳板机 ${jumpProfile.name} 转发至 ${profile.host}:${profile.port} 失败: ${err.message}`))
            else {
              stream.on('error', () => stream.destroy())
              resolve(stream)
            }
          })
        })
      } catch (err) {
        for (const jc of jumpClients) {
          try {
            jc.end()
          } catch {
            // ignore
          }
        }
        throw err
      }
    }

    const client = new Client()
    let fingerprint: string | undefined
    let banner: string | undefined

    client.on('banner', (msg) => {
      banner = msg.trim().slice(0, 4096)
      for (const secret of Object.values(secrets)) {
        if (secret) banner = banner.replaceAll(secret, '[已隐藏]')
      }
    })
    const lifecycle = new AbortController()
    client.once('close', () => lifecycle.abort())
    // ssh2's readyTimeout includes the time spent reading fingerprints and entering MFA.
    // Bound each network wait separately while prompts and the panel RPC keep their own deadlines.
    let networkTimer: NodeJS.Timeout | undefined
    let networkTimeout = 0
    const waitingForUser = (waiting: boolean) => {
      clearTimeout(networkTimer)
      if (!waiting && networkTimeout && !lifecycle.signal.aborted) {
        networkTimer = setTimeout(() => {
          client.emit('error', Object.assign(new Error('SSH 握手超时'), { code: 'ETIMEDOUT' }))
        }, networkTimeout)
      }
    }
    this.attachKeyboardInteractive(client, profile, secrets, lifecycle.signal, waitingForUser, sessionId)
    this.connecting.add(client)
    try {
      const cfg = await this.buildConnectConfig(profile, secrets, lifecycle.signal, waitingForUser, sock, (fp) => {
        fingerprint = fp
      })
      requestSignal?.throwIfAborted()
      if (this.disposed || !this.connecting.has(client)) throw new Error('连接已取消')
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const onReady = () => {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        }
        const onError = (err: Error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
        const onClose = () => {
          if (settled) return
          settled = true
          cleanup()
          reject(new Error('SSH 连接在握手完成前关闭'))
        }
        const onAbort = () => onError(new Error('连接已取消'))
        requestSignal?.addEventListener('abort', onAbort, { once: true })
        const cleanup = () => {
          networkTimeout = 0
          clearTimeout(networkTimer)
          requestSignal?.removeEventListener('abort', onAbort)
          client.removeListener('ready', onReady)
          client.removeListener('error', onError)
          client.removeListener('close', onClose)
          // Keep a no-op error listener so late ECONNRESET on teardown never crashes the process
          if (client.listenerCount('error') === 0) {
            client.on('error', () => {})
          }
        }
        client.once('ready', onReady)
        client.once('error', onError)
        client.once('close', onClose)
        try {
          networkTimeout = cfg.readyTimeout ?? 15_000
          waitingForUser(false)
          client.connect({ ...cfg, readyTimeout: 0 })
        } catch (err) {
          onError(err as Error)
        }
      })
    } catch (err) {
      lifecycle.abort()
      sock?.destroy()
      try {
        client.destroy()
      } catch {
        // ignore
      }
      for (const jc of jumpClients) {
        try {
          jc.end()
        } catch {
          // ignore
        }
      }
      throw err
    } finally {
      this.connecting.delete(client)
    }

    return { client, jumpClients, jumpChain, fingerprint, banner }
  }

  async testConnection(input: { serverId?: string; config?: SshServerInput }, signal?: AbortSignal): Promise<SshTestResult> {
    const start = Date.now()
    try {
      let profile: {
        id: string
        name: string
        host: string
        port: number
        username: string
        authType: SshServerProfile['authType']
        privateKeyPath?: string
        agentForward?: boolean
        jumpHostId?: string | null
        keepaliveIntervalSec?: number
        readyTimeoutSec?: number
      }
      let secrets: ResolvedServerSecrets

      if (input.config) {
        const existing = input.config.id ? await this.store.getServer(input.config.id) : undefined
        const existingSecrets = existing ? await this.store.getServerSecrets(existing.id) : {}
        profile = {
          id: existing?.id ?? `test_${randomUUID().slice(0, 6)}`,
          name: input.config.name || input.config.host,
          host: input.config.host.trim(),
          port: Number(input.config.port ?? 22),
          username: input.config.username.trim(),
          authType: input.config.authType,
          privateKeyPath: input.config.privateKeyPath,
          agentForward: input.config.agentForward,
          jumpHostId: input.config.jumpHostId,
          keepaliveIntervalSec: input.config.keepaliveIntervalSec,
          readyTimeoutSec: input.config.readyTimeoutSec
        }
        secrets = {
          password: input.config.password !== undefined ? (input.config.password || undefined) : existingSecrets.password,
          privateKeyText:
            input.config.privateKeyText !== undefined
              ? (input.config.privateKeyText || undefined)
              : existingSecrets.privateKeyText,
          passphrase:
            input.config.passphrase !== undefined ? (input.config.passphrase || undefined) : existingSecrets.passphrase
        }
      } else if (input.serverId) {
        const stored = await this.store.getServer(input.serverId)
        if (!stored) {
          return { ok: false, latencyMs: Date.now() - start, error: '服务器配置不存在', errorCode: 'NOT_FOUND' }
        }
        profile = stored
        secrets = await this.store.getServerSecrets(stored.id)
      } else {
        return { ok: false, latencyMs: 0, error: '缺少测试连接参数', errorCode: 'INVALID_PARAMS' }
      }

      const established = await this.establishRawClient(profile, secrets, undefined, signal)
      const latencyMs = Date.now() - start
      try {
        established.client.end()
      } catch {
        // ignore
      }
      for (const jc of established.jumpClients) {
        try {
          jc.end()
        } catch {
          // ignore
        }
      }
      return {
        ok: true,
        latencyMs,
        serverBanner: established.banner,
        fingerprint: established.fingerprint
      }
    } catch (err) {
      const classified = classifySshConnectError(err)
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: classified.message,
        errorCode: classified.code
      }
    }
  }

  private queueTerminalOutput(session: LiveSshSession, chunk: string): void {
    if (!chunk || session.closedByUser) return
    session.pendingChunks.push(chunk)
    session.pendingLength += chunk.length
    if (session.pendingLength >= 4 * TERMINAL_MAX_CHUNK_BYTES) {
      session.shell?.pause()
      session.shell?.stderr.pause()
    }
    const now = Date.now()
    const elapsed = now - session.lastFlushAt

    if (elapsed >= TERMINAL_COALESCE_MS && !session.flushTimer) {
      this.flushTerminalOutput(session)
      return
    }
    if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => {
        session.flushTimer = undefined
        this.flushTerminalOutput(session)
      }, Math.max(10, TERMINAL_COALESCE_MS - elapsed))
    }
  }

  private flushTerminalOutput(session: LiveSshSession): void {
    if (session.pendingChunks.length === 0) return
    const combined = session.pendingChunks.join('')
    session.pendingChunks = []
    session.lastFlushAt = Date.now()

    // Keep surrogate pairs intact and leave room for JSON control-character escapes.
    let end = Math.min(combined.length, TERMINAL_MAX_CHUNK_BYTES)
    if (end < combined.length && /[\uD800-\uDBFF]/.test(combined[end - 1])) end--
    const head = combined.slice(0, end)
    const tail = combined.slice(end)
    session.pendingLength = tail.length
    session.scrollback = (session.scrollback + head).slice(-MAX_SCROLLBACK_BYTES)
    this.orca.panels.post('terminal.data', { sessionId: session.info.sessionId, data: head, seq: ++session.outputSeq })
    if (tail.length < TERMINAL_MAX_CHUNK_BYTES) {
      session.shell?.resume()
      session.shell?.stderr.resume()
    }
    if (tail) {
      session.pendingChunks.unshift(tail)
      if (!session.flushTimer) {
        session.flushTimer = setTimeout(() => {
          session.flushTimer = undefined
          this.flushTerminalOutput(session)
        }, TERMINAL_COALESCE_MS)
      }
    }
  }

  async connect(serverId: string, cols = 100, rows = 30, existingSessionId?: string, signal?: AbortSignal): Promise<SshSessionInfo> {
    const generation = this.generation
    const profile = await this.store.getServer(serverId)
    if (!profile) throw new Error('服务器配置不存在')
    const secrets = await this.store.getServerSecrets(serverId)

    if (generation !== this.generation) throw new Error('连接已取消')
    const sessionId = existingSessionId || `sess_${randomUUID().slice(0, 8)}`
    if (existingSessionId && !this.sessions.has(existingSessionId)) throw new Error('连接已取消')
    if (existingSessionId) {
      await this.teardownSessionConnections(this.sessions.get(existingSessionId)!, true)
    }

    const established = await this.establishRawClient(profile, secrets, sessionId, signal).catch(err => {
      throw new Error(classifySshConnectError(err).message)
    })
    const { client, jumpClients, jumpChain } = established
    if (signal?.aborted || generation !== this.generation || this.disposed || (existingSessionId && !this.sessions.has(existingSessionId))) {
      client.destroy()
      for (const jump of jumpClients) jump.destroy()
      throw new Error('连接已取消')
    }

    const session: LiveSshSession = {
      info: {
        sessionId,
        serverId: profile.id,
        serverName: profile.name,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        status: 'connected',
        connectedAt: Date.now(),
        cwd: profile.startupPath || '/',
        homeDir: '/',
        fingerprint: established.fingerprint,
        jumpChain: jumpChain.length > 0 ? jumpChain : undefined
      },
      client,
      jumpClients,
      scrollback: '',
      pendingChunks: [],
      pendingLength: 0,
      outputSeq: this.sessions.get(sessionId)?.outputSeq ?? 0,
      lastFlushAt: 0,
      cols,
      rows,
      closedByUser: false
    }

    this.sessions.set(sessionId, session)
    const ensureConnected = () => {
      if (session.closedByUser || session.info.status !== 'connected') {
        signal?.removeEventListener('abort', cancelSetup)
        if (!existingSessionId && this.sessions.get(sessionId) === session) {
          this.sessions.delete(sessionId)
          this.orca.panels.post('session.removed', { sessionId })
        }
        throw new Error('SSH 会话已断开')
      }
    }

    client.on('error', (err) => {
      if (session.closedByUser) return
      const classified = classifySshConnectError(err)
      session.info.status = 'error'
      session.info.error = classified.message
      session.info.disconnectedAt = Date.now()
      this.queueTerminalOutput(session, `\r\n\x1b[31m[SSH 错误] ${classified.message}\x1b[0m\r\n`)
      this.emitSessionUpdated(session)
    })

    client.on('close', () => {
      if (session.closedByUser || this.sessions.get(sessionId) !== session) return
      this.onSessionEnd?.(sessionId)
      void this.portForwards.stopAllForSession(sessionId, client)
      for (const jc of session.jumpClients) {
        try {
          jc.end()
        } catch {
          // ignore
        }
      }
      if (session.info.status === 'connected') {
        session.info.status = 'disconnected'
        session.info.disconnectedAt = Date.now()
        this.queueTerminalOutput(session, '\r\n\x1b[33m[连接已断开，点击右上角「重连」可恢复会话]\x1b[0m\r\n')
        this.emitSessionUpdated(session)
      }
    })

    const cancelSetup = () => { void this.disconnect(sessionId) }
    signal?.addEventListener('abort', cancelSetup, { once: true })
    // Open interactive PTY shell
    try {
      const shell = await new Promise<ClientChannel>((resolve, reject) => {
        client.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
          if (err) reject(err)
          else resolve(stream)
        })
      })
      session.shell = shell
      for (const stream of [shell, shell.stderr]) {
        const decoder = new StringDecoder('utf8')
        stream.on('data', (data: Buffer) => this.queueTerminalOutput(session, decoder.write(data)))
        stream.on('end', () => this.queueTerminalOutput(session, decoder.end()))
        stream.on('error', () => shell.close())
      }
      shell.on('close', () => {
        session.shell = undefined
        if (session.info.status === 'connected') {
          this.queueTerminalOutput(session, '\r\n\x1b[33m[SSH 终端会话已结束]\x1b[0m\r\n')
        }
      })
    } catch (err) {
      this.orca.log('SSH 终端打开失败')
      this.queueTerminalOutput(
        session,
        `\r\n\x1b[33m[提示] 交互式 Shell 打开失败（${err instanceof Error ? err.message : String(err)}），但 SFTP 可能仍可用。\x1b[0m\r\n`
      )
    }

    // Best-effort resolve SFTP home directory
    try {
      const sftp = await this.getSftp(sessionId)
      const home = await new Promise<string>((resolve) => {
        sftp.realpath('.', (err, absPath) => {
          if (err || !absPath) resolve('/')
          else resolve(absPath)
        })
      })
      session.info.homeDir = home
      if (!profile.startupPath) {
        session.info.cwd = home
      }
    } catch {
      // SFTP might not be enabled on shell-only hosts; keep '/'
    }

    ensureConnected()
    // Auto-start configured port forwards marked autoStart
    for (const pf of profile.portForwards) {
      if (pf.autoStart) {
        this.portForwards.start(sessionId, client, pf).catch((err) => {
          this.orca.log(`Auto-start port forward ${pf.name} failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    }

    await this.store.touchServerLastConnected(profile.id).catch(() => this.orca.log('无法更新最近连接时间'))
    ensureConnected()
    signal?.removeEventListener('abort', cancelSetup)
    this.emitSessionUpdated(session)
    return { ...session.info }
  }

  async reconnect(sessionId: string, cols?: number, rows?: number, signal?: AbortSignal): Promise<SshSessionInfo> {
    const existing = this.sessions.get(sessionId)
    if (!existing) throw new Error('会话不存在')
    if (this.reconnecting.has(sessionId)) throw new Error('该会话正在重新连接')
    this.reconnecting.add(sessionId)
    try {
      return await this.connect(existing.info.serverId, cols ?? existing.cols, rows ?? existing.rows, sessionId, signal)
    } finally {
      this.reconnecting.delete(sessionId)
    }
  }

  private async teardownSessionConnections(session: LiveSshSession, keepInMap = false): Promise<void> {
    session.closedByUser = true
    session.info.status = 'disconnected'
    this.onSessionEnd?.(session.info.sessionId)
    if (keepInMap) this.emitSessionUpdated(session)
    session.pendingChunks = []
    session.pendingLength = 0
    if (session.flushTimer) {
      clearTimeout(session.flushTimer)
      session.flushTimer = undefined
    }
    await this.portForwards.stopAllForSession(session.info.sessionId, session.client)
    try {
      session.shell?.close()
    } catch {
      // ignore
    }
    try {
      session.sftp?.end()
    } catch {
      // ignore
    }
    try {
      session.client.end()
    } catch {
      // ignore
    }
    for (const jc of session.jumpClients) {
      try {
        jc.end()
      } catch {
        // ignore
      }
    }
    session.shell = undefined
    session.sftp = undefined
    session.sftpPromise = undefined
    if (!keepInMap) {
      this.sessions.delete(session.info.sessionId)
    }
  }

  async disconnect(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    await this.teardownSessionConnections(session, false)
    this.orca.panels.post('session.removed', { sessionId })
    await this.updateStatusBar()
    return true
  }

  async disconnectAll(): Promise<number> {
    this.generation++
    for (const client of this.connecting) client.destroy()
    this.connecting.clear()
    const ids = [...this.sessions.keys()]
    for (const id of ids) {
      await this.disconnect(id)
    }
    return ids.length
  }

  attach(sessionId: string): { session: SshSessionInfo | null; scrollback: string; seq: number } {
    const session = this.sessions.get(sessionId)
    if (!session) return { session: null, scrollback: '', seq: 0 }
    return { session: { ...session.info }, scrollback: session.scrollback, seq: session.outputSeq }
  }

  writeTerminal(sessionId: string, data: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || session.info.status !== 'connected' || !session.shell) return false
    session.shell.write(data)
    return true
  }

  resizeTerminal(sessionId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || !Number.isFinite(cols) || !Number.isFinite(rows)) return false
    session.cols = Math.max(10, Math.floor(cols))
    session.rows = Math.max(4, Math.floor(rows))
    if (session.shell && session.info.status === 'connected') {
      session.shell.setWindow(session.rows, session.cols, 0, 0)
      return true
    }
    return false
  }

  async getSftp(sessionId: string): Promise<SFTPWrapper> {
    const session = this.sessions.get(sessionId)
    if (!session || session.info.status !== 'connected') {
      const err = new Error('SSH 会话未连接或已断开') as Error & { code?: string }
      err.code = 'DISCONNECTED'
      throw err
    }
    if (session.sftp) return session.sftp
    if (session.sftpPromise) return session.sftpPromise

    session.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      session.client.sftp((err, sftp) => {
        if (err) {
          session.sftpPromise = undefined
          reject(err)
          return
        }
        if (session.closedByUser) {
          sftp.end()
          reject(new Error('SSH 会话已断开'))
          return
        }
        session.sftp = sftp
        sftp.on('error', () => sftp.end())
        sftp.once('close', () => {
          session.sftp = undefined
          session.sftpPromise = undefined
        })
        resolve(sftp)
      })
    })
    try {
      return await session.sftpPromise
    } finally {
      session.sftpPromise = undefined
    }
  }

  async startPortForward(sessionId: string, config: PortForwardRuntime | Parameters<PortForwardManager['start']>[2]): Promise<PortForwardRuntime> {
    const session = this.sessions.get(sessionId)
    if (!session || session.info.status !== 'connected') {
      throw new Error('当前 SSH 会话未连接，无法启动端口转发')
    }
    return this.portForwards.start(sessionId, session.client, config)
  }

  async stopPortForward(sessionId: string, forwardId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    await this.portForwards.stop(sessionId, forwardId, session?.client)
  }

  async openInOrcaTerminal(serverId: string): Promise<{ opened: boolean; terminalId?: string; command: string; error?: string }> {
    const server = await this.store.getServer(serverId)
    if (!server) throw new Error('服务器配置不存在')

    const parts = ['ssh']
    const destination = nativeTarget(server)
    if (server.port !== 22) parts.push('-p', String(server.port))
    if (server.authType === 'privateKey' && server.privateKeyPath) {
      const keyPath = expandLocalPath(server.privateKeyPath)
      if (!/^[\p{L}\p{N} ._/:\\@+-]+$/u.test(keyPath) || keyPath.startsWith('-')) {
        throw new Error('私钥路径无法安全传入原生终端，请使用内置终端')
      }
      parts.push('-i', '"' + keyPath + '"')
    }
    if (server.authType === 'agent' && server.agentForward) parts.push('-A')
    const jumps: string[] = []
    const seen = new Set([server.id])
    let jumpId = server.jumpHostId
    while (jumpId) {
      const jump = await this.store.getServer(jumpId)
      if (!jump || seen.has(jumpId) || seen.size >= 5) throw new Error('跳板机配置无效或循环引用')
      jumps.unshift(nativeTarget(jump, true))
      seen.add(jumpId)
      jumpId = jump.jumpHostId
    }
    if (jumps.length) parts.push('-J', '"' + jumps.join(',') + '"')
    parts.push('--', destination)
    const command = parts.join(' ')

    try {
      let workspaceId: string | undefined
      const ctx = await this.orca.host.call('workspace.readContext')
      workspaceId = ctx?.workspaceId
      if (!workspaceId) {
        const list = await this.orca.host.call('workspace.list')
        workspaceId = list.workspaces.find((w) => !w.hostId || w.hostId === 'local')?.id ?? list.workspaces[0]?.id
      }
      if (!workspaceId) {
        return { opened: false, command, error: '当前没有活动的 Orca 工作区，已生成 SSH 命令可手动执行' }
      }
      const res = await this.orca.host.call('terminal.create', {
        workspaceId,
        title: 'SSH: ' + server.name.replace(/[\x00-\x1f\x7f]/g, ''),
        command
      })
      return { opened: true, terminalId: res.terminalId, command }
    } catch (err) {
      return { opened: false, command, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const [, p] of this.pendingAuth) {
      clearTimeout(p.timer)
      p.reject(new Error('插件正在关闭'))
    }
    this.pendingAuth.clear()
    for (const [, p] of this.pendingHostKey) {
      clearTimeout(p.timer)
      p.resolve(false)
    }
    this.pendingHostKey.clear()
    await this.disconnectAll()
    await this.portForwards.stopAll()
  }
}
