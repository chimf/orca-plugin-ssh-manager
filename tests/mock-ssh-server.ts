import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, lstatSync, unlinkSync, renameSync, chmodSync, openSync, readSync, writeSync, closeSync, symlinkSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { Server, utils } from '../dist/ssh2-runtime.mjs'

export interface MockSshServerOptions {
  hostKeyPem?: string
  users?: Record<
    string,
    {
      password?: string
      authorizedPublicKeys?: string[]
      mfaCode?: string
    }
  >
  banner?: string
  allowTcpForward?: boolean
  rootDir?: string
}

export class MockSshServer {
  readonly server: Server
  readonly rootDir: string
  private readonly ownRootDir: boolean
  readonly readOnlyPaths = new Set<string>()
  failNextWriteError: { statusCode: number; message: string } | null = null
  extraEntries: string[] = []
  get connectionCount() { return this.connections.size }
  port = 0
  private readonly connections = new Set<net.Socket>()
  private readonly openHandles = new Map<string, { fd?: number; dirEntries?: { filename: string; longname: string; attrs: unknown }[]; dirRead?: boolean; path: string }>()
  private handleSeq = 1

  constructor(private readonly opts: MockSshServerOptions = {}) {
    if (opts.rootDir) {
      this.rootDir = opts.rootDir
      this.ownRootDir = false
    } else {
      this.rootDir = mkdtempSync(path.join(os.tmpdir(), 'orca-ssh-mock-fs-'))
      this.ownRootDir = true
    }

    const hostKey =
      opts.hostKeyPem ||
      generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
      }).privateKey

    this.server = new Server({ hostKeys: [hostKey], banner: opts.banner }, (client) => {
      client.on('error', () => {})
      const sock = (client as unknown as { _sock?: net.Socket })._sock
      if (sock) {
        this.connections.add(sock)
        sock.once('close', () => this.connections.delete(sock))
      }

      client.on('authentication', (ctx) => {
        const userCfg = this.opts.users?.[ctx.username]
        if (!userCfg) {
          ctx.reject()
          return
        }

        if (ctx.method === 'password' && userCfg.password !== undefined) {
          if (ctx.password === userCfg.password) {
            ctx.accept()
          } else {
            ctx.reject(['password'])
          }
          return
        }

        if (ctx.method === 'publickey' && userCfg.authorizedPublicKeys?.length) {
          for (const rawKey of userCfg.authorizedPublicKeys) {
            const parsed = utils.parseKey(rawKey)
            if (parsed instanceof Error) continue
            const pubBuf = parsed.getPublicSSH()
            const algoMatches =
              ctx.key.algo === parsed.type ||
              (parsed.type === 'ssh-rsa' && (ctx.key.algo === 'rsa-sha2-256' || ctx.key.algo === 'rsa-sha2-512'))
            if (algoMatches && ctx.key.data.equals(pubBuf)) {
              if (!ctx.signature) {
                ctx.accept()
                return
              }
              if (ctx.blob && parsed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) {
                ctx.accept()
                return
              }
            }
          }
          ctx.reject(['publickey'])
          return
        }

        if (ctx.method === 'keyboard-interactive' && userCfg.mfaCode !== undefined) {
          ctx.prompt([{ prompt: '请输入动态验证码 (OTP): ', echo: true }], (responses) => {
            if (responses[0] === userCfg.mfaCode) {
              ctx.accept()
            } else {
              ctx.reject(['keyboard-interactive'])
            }
          })
          return
        }

        const allowed: ('password' | 'publickey' | 'keyboard-interactive')[] = []
        if (userCfg.password !== undefined) allowed.push('password')
        if (userCfg.authorizedPublicKeys?.length) allowed.push('publickey')
        if (userCfg.mfaCode !== undefined) allowed.push('keyboard-interactive')
        ctx.reject(allowed)
      })

      client.on('tcpip', (accept, reject, info) => {
        if (!this.opts.allowTcpForward) {
          reject()
          return
        }
        const upstream = net.connect(info.destPort, info.destIP)
        upstream.once('connect', () => {
          const channel = accept()
          channel.pipe(upstream)
          upstream.pipe(channel)
          const cleanup = () => {
            channel.destroy()
            upstream.destroy()
          }
          channel.once('error', cleanup)
          upstream.once('error', cleanup)
        })
        upstream.once('error', () => reject())
      })

      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('pty', (acceptPty) => acceptPty?.())
          session.on('window-change', () => {})

          session.on('shell', (acceptShell) => {
            const stream = acceptShell()
            stream.write('Welcome to MockSSH\r\n$ ')
            stream.on('data', (chunk: Buffer) => {
              const text = chunk.toString('utf8')
              if (text.includes('exit')) {
                stream.write('bye\r\n')
                stream.end()
              } else {
                stream.write(text)
              }
            })
          })

          session.on('sftp', (acceptSftp) => {
            const sftp = acceptSftp()
            this.bindSftp(sftp)
          })
        })
      })
    })
  }

  private resolveFsPath(remotePath: string): string {
    const clean = (remotePath || '/').replace(/\\/g, '/')
    if (clean === '.' || clean === './') return this.rootDir
    const rel = clean.replace(/^\/+/, '')
    const resolved = path.resolve(this.rootDir, rel)
    if (!resolved.startsWith(this.rootDir)) {
      return this.rootDir
    }
    return resolved
  }

  private normalizeRemote(remotePath: string): string {
    if (!remotePath || remotePath === '.') return '/'
    const p = remotePath.replace(/\\/g, '/')
    return p.startsWith('/') ? p.replace(/\/+$/, '') || '/' : '/' + p.replace(/\/+$/, '')
  }

  private isReadOnly(remotePath: string): boolean {
    const norm = this.normalizeRemote(remotePath)
    if (this.readOnlyPaths.has(norm)) return true
    for (const ro of this.readOnlyPaths) {
      if (norm.startsWith(ro + '/')) return true
    }
    return false
  }

  private makeAttrs(fsPath: string, useLstat = false) {
    const st = useLstat ? lstatSync(fsPath) : statSync(fsPath)
    return {
      mode: st.mode,
      uid: st.uid,
      gid: st.gid,
      size: st.size,
      atime: Math.floor(st.atimeMs / 1000),
      mtime: Math.floor(st.mtimeMs / 1000)
    }
  }

  private bindSftp(sftp: import('ssh2').SFTPWrapper) {
    const { STATUS_CODE, OPEN_MODE } = utils.sftp

    sftp.on('REALPATH', (reqid, givenPath) => {
      if (givenPath === '.' || !givenPath) {
        sftp.name(reqid, [{ filename: '/', longname: 'drwxr-xr-x 1 mock mock 0 Jan 1 00:00 /', attrs: this.makeAttrs(this.rootDir) as never }])
        return
      }
      const norm = this.normalizeRemote(givenPath)
      const fsPath = this.resolveFsPath(norm)
      const attrs = existsSync(fsPath) ? this.makeAttrs(fsPath) : this.makeAttrs(this.rootDir)
      sftp.name(reqid, [{ filename: norm, longname: norm, attrs: attrs as never }])
    })

    sftp.on('STAT', (reqid, p) => {
      try {
        sftp.attrs(reqid, this.makeAttrs(this.resolveFsPath(p), false) as never)
      } catch {
        sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
      }
    })

    sftp.on('LSTAT', (reqid, p) => {
      try {
        sftp.attrs(reqid, this.makeAttrs(this.resolveFsPath(p), true) as never)
      } catch {
        sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
      }
    })

    sftp.on('OPENDIR', (reqid, p) => {
      try {
        const fsPath = this.resolveFsPath(p)
        const names = readdirSync(fsPath)
        const entries = names.map((name) => {
          const full = path.join(fsPath, name)
          const attrs = this.makeAttrs(full, true)
          return {
            filename: name,
            longname: `-rw-r--r-- 1 mock mock ${attrs.size} Dec 26 12:00 ${name}`,
            attrs
          }
        })
        if (p === '/docs') {
          for (const filename of this.extraEntries) entries.push({ filename, longname: filename, attrs: this.makeAttrs(fsPath) })
        }
        const handle = Buffer.from(`dir_${this.handleSeq++}`)
        this.openHandles.set(handle.toString('utf8'), { dirEntries: entries, dirRead: false, path: p })
        sftp.handle(reqid, handle)
      } catch {
        sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
      }
    })

    sftp.on('READDIR', (reqid, handle) => {
      const rec = this.openHandles.get(handle.toString('utf8'))
      if (!rec || !rec.dirEntries) {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      if (rec.dirRead) {
        sftp.status(reqid, STATUS_CODE.EOF)
        return
      }
      rec.dirRead = true
      sftp.name(reqid, rec.dirEntries as never)
    })

    sftp.on('OPEN', (reqid, p, flags) => {
      const isWrite = Boolean(flags & (OPEN_MODE.WRITE | OPEN_MODE.CREAT | OPEN_MODE.TRUNC | OPEN_MODE.APPEND))
      if (isWrite && this.isReadOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      if (isWrite && this.failNextWriteError) {
        const err = this.failNextWriteError
        this.failNextWriteError = null
        sftp.status(reqid, err.statusCode, err.message)
        return
      }
      try {
        const fsPath = this.resolveFsPath(p)
        let nodeFlags = 'r'
        if (flags & OPEN_MODE.WRITE) {
          if (flags & OPEN_MODE.EXCL) nodeFlags = 'wx'
          else if (flags & OPEN_MODE.TRUNC) nodeFlags = 'w'
          else if (flags & OPEN_MODE.CREAT) nodeFlags = 'w'
          else nodeFlags = 'r+'
        }
        const fd = openSync(fsPath, nodeFlags)
        const handle = Buffer.from(`fd_${this.handleSeq++}`)
        this.openHandles.set(handle.toString('utf8'), { fd, path: p })
        sftp.handle(reqid, handle)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        sftp.status(reqid, code === 'EACCES' ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.NO_SUCH_FILE)
      }
    })

    sftp.on('READ', (reqid, handle, offset, length) => {
      const rec = this.openHandles.get(handle.toString('utf8'))
      if (!rec || rec.fd === undefined) {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      const buf = Buffer.alloc(length)
      const bytesRead = readSync(rec.fd, buf, 0, length, offset)
      if (bytesRead === 0) {
        sftp.status(reqid, STATUS_CODE.EOF)
      } else {
        sftp.data(reqid, buf.subarray(0, bytesRead))
      }
    })

    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const rec = this.openHandles.get(handle.toString('utf8'))
      if (!rec || rec.fd === undefined) {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      if (this.isReadOnly(rec.path)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        writeSync(rec.fd, data, 0, data.length, offset)
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('CLOSE', (reqid, handle) => {
      const key = handle.toString('utf8')
      const rec = this.openHandles.get(key)
      if (rec?.fd !== undefined) {
        try {
          closeSync(rec.fd)
        } catch {
          // ignore
        }
      }
      this.openHandles.delete(key)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('MKDIR', (reqid, p) => {
      if (this.isReadOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        mkdirSync(this.resolveFsPath(p))
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('RMDIR', (reqid, p) => {
      if (this.isReadOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        rmdirSync(this.resolveFsPath(p))
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('REMOVE', (reqid, p) => {
      if (this.isReadOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        unlinkSync(this.resolveFsPath(p))
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE)
      }
    })

    sftp.on('RENAME', (reqid, oldP, newP) => {
      if (this.isReadOnly(oldP) || this.isReadOnly(newP)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        renameSync(this.resolveFsPath(oldP), this.resolveFsPath(newP))
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('SETSTAT', (reqid, p, attrs) => {
      if (this.isReadOnly(p)) {
        sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED, 'Permission denied')
        return
      }
      try {
        if (attrs.mode !== undefined) {
          chmodSync(this.resolveFsPath(p), attrs.mode & 0o7777)
        }
        sftp.status(reqid, STATUS_CODE.OK)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('FSTAT', (reqid, handle) => {
      const rec = this.openHandles.get(handle.toString('utf8'))
      if (!rec) {
        sftp.status(reqid, STATUS_CODE.FAILURE)
        return
      }
      try {
        sftp.attrs(reqid, this.makeAttrs(this.resolveFsPath(rec.path)) as never)
      } catch {
        sftp.status(reqid, STATUS_CODE.FAILURE)
      }
    })

    sftp.on('FSETSTAT', (reqid) => {
      sftp.status(reqid, STATUS_CODE.OK)
    })
  }

  writeRemoteFile(relPath: string, content: string | Buffer, mode = 0o644): string {
    const clean = relPath.replace(/^\/+/, '')
    const full = path.join(this.rootDir, clean)
    mkdirSync(path.dirname(full), { recursive: true })
    const fd = openSync(full, 'w')
    try {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
      writeSync(fd, buf, 0, buf.length, 0)
    } finally {
      closeSync(fd)
    }
    chmodSync(full, mode)
    return '/' + clean
  }

  readRemoteFile(relPath: string): string {
    const clean = relPath.replace(/^\/+/, '')
    return readFileSync(path.join(this.rootDir, clean), 'utf8')
  }

  createRemoteSymlink(targetRel: string, linkRel: string): string {
    const targetFull = path.join(this.rootDir, targetRel.replace(/^\/+/, ''))
    const linkFull = path.join(this.rootDir, linkRel.replace(/^\/+/, ''))
    mkdirSync(path.dirname(linkFull), { recursive: true })
    symlinkSync(targetFull, linkFull)
    return '/' + linkRel.replace(/^\/+/, '')
  }

  forceDropClients(): void {
    for (const sock of this.connections) {
      sock.destroy()
    }
    this.connections.clear()
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        resolve()
      })
    })
    return this.port
  }

  async stop(): Promise<void> {
    this.forceDropClients()
    for (const { fd } of this.openHandles.values()) if (fd !== undefined) closeSync(fd)
    this.openHandles.clear()
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
    if (this.ownRootDir) {
      try {
        rmSync(this.rootDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
  }
}
