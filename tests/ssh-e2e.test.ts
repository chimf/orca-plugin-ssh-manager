import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { utils as ssh2Utils } from '../dist/ssh2-runtime.mjs'
import type { SshAuthPromptPayload, SshHostKeyPromptPayload } from '../src/shared/types.ts'
import { registerWorkerHandlers, type RegisterWorkerDeps, type WorkerRuntime } from '../src/worker/handlers.ts'
import { MockSshServer } from './mock-ssh-server.ts'

function createTestPlugin(deps: RegisterWorkerDeps = {}) {
  let rt: WorkerRuntime | null = null
  return {
    default(orca: OrcaWorkerApi) {
      rt = registerWorkerHandlers(orca, deps)
    },
    async deactivate() {
      await rt?.dispose()
    }
  }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val !== undefined) return val
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('SSH 认证方式、跳板机、指纹校验与端口转发 E2E', () => {
  test('新建配置测试：指纹确认与 MFA 等待不消耗网络超时，静默端口仍会超时', async () => {
    const server = new MockSshServer({ users: { ops: { mfaCode: '123456' } } })
    const port = await server.start()
    const silent = net.createServer(socket => {
      socket.resume()
      socket.setTimeout(5000, () => socket.destroy())
    })
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    const silentPort = (silent.address() as net.AddressInfo).port
    const worker = await mountWorker(createTestPlugin(), { host: mockHost({ settings: { hostKeyPolicy: 'ask' } }) })
    try {
      const config = {
        name: '', host: '127.0.0.1', port, username: 'ops', authType: 'keyboardInteractive' as const, readyTimeoutSec: 3
      }
      const unresponsive = worker.request('server.test', { config: { ...config, port: silentPort } })
      const pending = worker.request('server.test', { config })
      const waitPrompt = async (event: string) => {
        const post = await waitFor(() => worker.posts.find(p => p.event === event))
        await new Promise(resolve => setTimeout(resolve, 3200))
        return (post.payload as { promptId: string }).promptId
      }
      const key = await waitPrompt('ssh.hostkey.prompt')
      assert.equal((await unresponsive).errorCode, 'TIMEOUT')
      assert.equal((await worker.request('ssh.hostkey.respond', { promptId: key, accepted: true })).ok, true)
      const auth = await waitPrompt('ssh.auth.prompt')
      assert.equal((await worker.request('ssh.auth.respond', { promptId: auth, answers: ['123456'] })).ok, true)
      assert.equal((await pending).ok, true)
      assert.deepEqual((await worker.request('app.bootstrap')).servers, [])
    } finally {
      await worker.deactivate()
      await server.stop()
      await new Promise<void>(resolve => silent.close(() => resolve()))
    }
  })

  test('账号密码认证 + 交互式终端输入输出 + 断线重连 + Orca 原生终端打开', async () => {
    const sshServer = new MockSshServer({
      banner: 'Mock Banner v1',
      users: { admin: { password: 'secret-pass' } }
    })
    const port = await sshServer.start()

    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-local-1', branch: 'main', displayName: 'demo', terminals: [] },
        'terminal.create': { terminalId: 'term-orca-1' },
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(
      createTestPlugin({ sshOptions: { autoAcceptHostKeyInTests: true } }),
      { host }
    )
    try {
      const { server } = await worker.request('server.save', {
        name: 'pw-server',
        host: '127.0.0.1',
        port,
        username: 'admin',
        authType: 'password',
        password: 'secret-pass'
      })

      // Test connection
      const testRes = await worker.request('server.test', { serverId: server.id })
      assert.equal(testRes.ok, true)
      assert.ok(testRes.fingerprint?.startsWith('SHA256:'))

      // Connect interactive session
      const { session } = await worker.request('session.connect', { serverId: server.id, cols: 80, rows: 24 })
      assert.equal(session.status, 'connected')

      await worker.request('terminal.write', { sessionId: session.sessionId, data: 'hello-orca\n' })
      await worker.request('terminal.resize', { sessionId: session.sessionId, cols: 120, rows: 36 })

      const received = await waitFor(() =>
        worker.posts.find(
          (p) =>
            p.event === 'terminal.data' &&
            typeof (p.payload as { data?: string })?.data === 'string' &&
            (p.payload as { data: string }).data.includes('hello-orca')
        )
      )
      assert.ok(received)

      // Open in Orca native terminal
      const orcaTerm = await worker.request('server.openInOrcaTerminal', { serverId: server.id })
      assert.equal(orcaTerm.opened, true)
      assert.equal(orcaTerm.terminalId, 'term-orca-1')
      assert.ok(orcaTerm.command.includes(`-p ${port}`))
      assert.ok(!orcaTerm.command.includes('secret-pass'))

      // Reconnect & disconnect
      const reconn = await worker.request('session.reconnect', { sessionId: session.sessionId })
      assert.equal(reconn.session.status, 'connected')
      await worker.request('session.disconnect', { sessionId: session.sessionId })
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await sshServer.stop()
    }
  })

  test('私钥证书认证（含 Passphrase 加密私钥与错误口令诊断）', async () => {
    const keyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'key-passphrase-123' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
    })
    const parsedPriv = ssh2Utils.parseKey(keyPair.privateKey, 'key-passphrase-123')
    assert.ok(!(parsedPriv instanceof Error))
    const authorizedPubKey = `${parsedPriv.type} ${parsedPriv.getPublicSSH().toString('base64')}`

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-ssh-key-'))
    const keyPath = path.join(tmpDir, 'id_test_rsa')
    writeFileSync(keyPath, keyPair.privateKey, { mode: 0o600 })

    const sshServer = new MockSshServer({
      users: { keyuser: { authorizedPublicKeys: [authorizedPubKey] } }
    })
    const port = await sshServer.start()

    const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
    const worker = await mountWorker(
      createTestPlugin({ sshOptions: { autoAcceptHostKeyInTests: true } }),
      { host }
    )
    try {
      // Wrong passphrase fails with BAD_PRIVATE_KEY
      const badRes = await worker.request('server.test', {
        config: {
          name: 'bad-key',
          host: '127.0.0.1',
          port,
          username: 'keyuser',
          authType: 'privateKey',
          privateKeyPath: keyPath,
          passphrase: 'wrong-passphrase'
        }
      })
      assert.equal(badRes.ok, false)
      assert.equal(badRes.errorCode, 'BAD_PRIVATE_KEY')

      // Correct passphrase via file path succeeds
      const goodFile = await worker.request('server.test', {
        config: {
          name: 'good-key-file',
          host: '127.0.0.1',
          port,
          username: 'keyuser',
          authType: 'privateKey',
          privateKeyPath: keyPath,
          passphrase: 'key-passphrase-123'
        }
      })
      assert.equal(goodFile.ok, true)

      // Correct passphrase via pasted PEM text stored in secrets:own succeeds
      const { server } = await worker.request('server.save', {
        name: 'good-key-text',
        host: '127.0.0.1',
        port,
        username: 'keyuser',
        authType: 'privateKey',
        privateKeyText: keyPair.privateKey,
        passphrase: 'key-passphrase-123'
      })
      const goodText = await worker.request('server.test', { serverId: server.id })
      assert.equal(goodText.ok, true)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await sshServer.stop()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('Keyboard-Interactive / MFA (2FA) 交互式验证码认证', async () => {
    const sshServer = new MockSshServer({
      users: { mfauser: { mfaCode: '654321' } }
    })
    const port = await sshServer.start()

    let capturedPrompt: SshAuthPromptPayload | undefined
    const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
    const worker = await mountWorker(
      createTestPlugin({
        sshOptions: {
          autoAcceptHostKeyInTests: true,
          onAuthPrompt: (payload) => {
            capturedPrompt = payload
            void worker.request('ssh.auth.respond', { promptId: payload.promptId, answers: ['654321'] })
          }
        }
      }),
      { host }
    )
    try {
      const { server } = await worker.request('server.save', {
        name: 'mfa-host',
        host: '127.0.0.1',
        port,
        username: 'mfauser',
        authType: 'keyboardInteractive'
      })
      const testRes = await worker.request('server.test', { serverId: server.id })
      assert.equal(testRes.ok, true)
      assert.ok(capturedPrompt)
      assert.equal(capturedPrompt.prompts.length, 1)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await sshServer.stop()
    }
  })

  test('跳板机（Jump Host）级联连接与本地端口转发 (-L)', async () => {
    const bastion = new MockSshServer({
      allowTcpForward: true,
      users: { ops: { password: 'bastion-pw' } }
    })
    const target = new MockSshServer({
      allowTcpForward: true,
      users: { app: { password: 'target-pw' } }
    })
    const bastionPort = await bastion.start()
    const targetPort = await target.start()
    target.writeRemoteFile('hello.txt', 'via-jump-host')

    // Start a local echo server that we will reach through SSH local port forwarding
    const echoServer = net.createServer((sock) => {
      sock.on('data', (d) => sock.write(Buffer.from(`ECHO:${d.toString('utf8')}`)))
    })
    const echoPort = await new Promise<number>((resolve) => {
      echoServer.listen(0, '127.0.0.1', () => {
        const a = echoServer.address()
        resolve(typeof a === 'object' && a ? a.port : 0)
      })
    })

    const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
    const worker = await mountWorker(
      createTestPlugin({ sshOptions: { autoAcceptHostKeyInTests: true } }),
      { host }
    )
    try {
      const { server: bastionSrv } = await worker.request('server.save', {
        name: 'bastion',
        host: '127.0.0.1',
        port: bastionPort,
        username: 'ops',
        authType: 'password',
        password: 'bastion-pw'
      })
      const { server: targetSrv } = await worker.request('server.save', {
        name: 'target-behind-bastion',
        host: '127.0.0.1',
        port: targetPort,
        username: 'app',
        authType: 'password',
        password: 'target-pw',
        jumpHostId: bastionSrv.id
      })

      const { session } = await worker.request('session.connect', { serverId: targetSrv.id })
      assert.equal(session.status, 'connected')
      assert.deepEqual(session.jumpChain, ['bastion'])

      // Verify SFTP works over the jump host
      const listed = await worker.request('sftp.list', { sessionId: session.sessionId, path: '/' })
      assert.ok(listed.entries.some((e) => e.name === 'hello.txt'))

      // Verify Local Port Forwarding (-L) works end-to-end
      const pf = await worker.request('forward.start', {
        sessionId: session.sessionId,
        config: {
          id: 'pf-echo',
          name: 'Echo Tunnel',
          type: 'local',
          bindHost: '127.0.0.1',
          bindPort: 0,
          targetHost: '127.0.0.1',
          targetPort: echoPort
        }
      })
      assert.equal(pf.forward.active, true)
      assert.ok(pf.forward.bindPort > 0)

      const echoReply = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(pf.forward.bindPort, '127.0.0.1', () => {
          sock.write('ping')
        })
        sock.once('data', (chunk) => {
          sock.end()
          resolve(chunk.toString('utf8'))
        })
        sock.once('error', reject)
      })
      assert.equal(echoReply, 'ECHO:ping')

      await worker.request('forward.stop', { sessionId: session.sessionId, forwardId: pf.forward.id })
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await new Promise<void>((r) => echoServer.close(() => r()))
      await target.stop()
      await bastion.stop()
    }
  })

  test('主机密钥指纹首次确认与指纹变更告警校验', async () => {
    const serverA = new MockSshServer({ users: { root: { password: 'pw' } } })
    const portA = await serverA.start()

    const prompts: SshHostKeyPromptPayload[] = []
    let nextDecision = true

    const host = mockHost({
      settings: { hostKeyPolicy: 'ask' },
      results: { 'statusBar.update': { ok: true } }
    })
    const worker = await mountWorker(
      createTestPlugin({
        sshOptions: {
          onHostKeyPrompt: (payload) => {
            prompts.push(payload)
            void worker.request('ssh.hostkey.respond', { promptId: payload.promptId, accepted: nextDecision })
          }
        }
      }),
      { host }
    )

    try {
      const { server } = await worker.request('server.save', {
        name: 'hk-host',
        host: '127.0.0.1',
        port: portA,
        username: 'root',
        authType: 'password',
        password: 'pw'
      })

      // 1. First connect prompts with status=unknown -> accept
      const first = await worker.request('server.test', { serverId: server.id })
      assert.equal(first.ok, true)
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0].status, 'unknown')

      // 2. Second connect matches stored knownHost -> zero prompt
      const second = await worker.request('server.test', { serverId: server.id })
      assert.equal(second.ok, true)
      assert.equal(prompts.length, 1)

      // 3. Replace server on same port with a brand-new host key -> triggers status=changed!
      await serverA.stop()
      const serverB = new MockSshServer({ users: { root: { password: 'pw' } } })
      await new Promise<void>((resolve) => serverB.server.listen(portA, '127.0.0.1', () => resolve()))
      try {
        nextDecision = false // Reject changed fingerprint
        const rejected = await worker.request('server.test', { serverId: server.id })
        assert.equal(rejected.ok, false)
        assert.equal(prompts.length, 2)
        assert.equal(prompts[1].status, 'changed')
        assert.ok(prompts[1].previousFingerprint)
        assert.notEqual(prompts[1].fingerprint, prompts[1].previousFingerprint)

        nextDecision = true // Accept updated fingerprint
        const accepted = await worker.request('server.test', { serverId: server.id })
        assert.equal(accepted.ok, true)
      } finally {
        await serverB.stop()
      }
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await serverA.stop()
    }
  })
})

if (existsSync('/usr/bin/ssh-agent') && existsSync('/usr/bin/ssh-add')) {
  test('独立 SSH Agent 认证，使用内存临时密钥，不访问用户代理', async () => {
    const key = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
    })
    const parsed = ssh2Utils.parseKey(key.privateKey)
    assert.ok(!(parsed instanceof Error))
    const server = new MockSshServer({ users: { agent: { authorizedPublicKeys: [parsed.type + ' ' + parsed.getPublicSSH().toString('base64')] } } })
    const port = await server.start()
    const worker = await mountWorker(createTestPlugin({ sshOptions: { autoAcceptHostKeyInTests: true } }), { host: mockHost() })
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ssh-a-'))
    const socket = path.join(dir, 'a')
    const original = process.env.SSH_AUTH_SOCK
    const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' })
    try {
      await waitFor(() => existsSync(socket) ? true : undefined)
      process.env.SSH_AUTH_SOCK = socket
      execFileSync('/usr/bin/ssh-add', ['-'], { input: key.privateKey, stdio: 'pipe', timeout: 3000 })
      const result = await worker.request('server.test', {
        config: { name: 'agent', host: '127.0.0.1', port, username: 'agent', authType: 'agent' }
      })
      assert.equal(result.ok, true, result.error)
    } finally {
      if (original === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = original
      agent.kill()
      await worker.deactivate()
      await server.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
