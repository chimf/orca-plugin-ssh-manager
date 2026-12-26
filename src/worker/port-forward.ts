import net from 'node:net'
import type { Client, ClientChannel, TcpConnectionDetails } from 'ssh2'
import type { PortForwardConfig, PortForwardRuntime } from '../shared/types.ts'

interface ActiveTunnel {
  runtime: PortForwardRuntime
  server?: net.Server
  sockets: Set<net.Socket>
  client: Client
  remoteListener?: (info: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void) => void
  remoteBind?: { host: string; port: number }
}

function parseSocks5Target(buf: Buffer): { host: string; port: number } | null {
  if (buf.length < 7) return null
  if (buf[0] !== 0x05 || buf[1] !== 0x01) return null // only CONNECT supported
  const atyp = buf[3]
  if (atyp === 0x01) {
    // IPv4
    if (buf.length < 10) return null
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
    const port = buf.readUInt16BE(8)
    return { host, port }
  }
  if (atyp === 0x03) {
    // Domain name
    const len = buf[4]
    if (buf.length < 7 + len) return null
    const host = buf.subarray(5, 5 + len).toString('utf8')
    const port = buf.readUInt16BE(5 + len)
    return { host, port }
  }
  if (atyp === 0x04) {
    // IPv6
    if (buf.length < 22) return null
    const groups: string[] = []
    for (let i = 0; i < 16; i += 2) {
      groups.push(buf.readUInt16BE(4 + i).toString(16))
    }
    const host = groups.join(':')
    const port = buf.readUInt16BE(20)
    return { host, port }
  }
  return null
}

export class PortForwardManager {
  private readonly tunnels = new Map<string, ActiveTunnel>() // key: `${sessionId}:${forwardId}`

  constructor(private readonly onChange: (forwards: PortForwardRuntime[]) => void) {}

  private key(sessionId: string, forwardId: string): string {
    return `${sessionId}:${forwardId}`
  }

  list(sessionId?: string): PortForwardRuntime[] {
    const out: PortForwardRuntime[] = []
    for (const tunnel of this.tunnels.values()) {
      if (!sessionId || tunnel.runtime.sessionId === sessionId) {
        out.push({ ...tunnel.runtime })
      }
    }
    return out
  }

  private emit(): void {
    this.onChange(this.list())
  }

  async start(sessionId: string, client: Client, config: PortForwardConfig): Promise<PortForwardRuntime> {
    const k = this.key(sessionId, config.id)
    if (this.tunnels.has(k)) throw new Error('该转发已启动或正在启动')
    const { type, bindPort, targetHost, targetPort } = config
    if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) throw new Error('监听端口无效')
    if (type !== 'dynamic' && (!targetHost || !targetPort || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535)) {
      throw new Error('必须填写有效的目标地址和端口')
    }

    const bindHost = config.bindHost || '127.0.0.1'
    const runtime: PortForwardRuntime = {
      id: config.id, name: config.name, type, bindHost, bindPort, targetHost, targetPort,
      autoStart: config.autoStart, sessionId, active: false, activeConnections: 0, bytesIn: 0, bytesOut: 0
    }
    const tunnel: ActiveTunnel = { runtime, client, sockets: new Set() }
    this.tunnels.set(k, tunnel)

    const track = (socket: net.Socket) => {
      socket.on('error', () => socket.destroy())
      tunnel.sockets.add(socket)
      runtime.activeConnections++
      socket.once('close', () => {
        tunnel.sockets.delete(socket)
        runtime.activeConnections--
        this.emit()
      })
      this.emit()
    }

    const bridge = (socket: net.Socket, stream: ClientChannel) => {
      stream.on('error', () => socket.destroy())
      if (socket.destroyed || !runtime.active) return stream.destroy()
      socket.once('close', () => stream.destroy())
      stream.once('close', () => socket.destroy())
      socket.on('data', d => { runtime.bytesOut += d.length })
      stream.on('data', (d: Buffer) => { runtime.bytesIn += d.length })
      socket.pipe(stream)
      stream.pipe(socket)
    }

    const onLocal = (socket: net.Socket) => {
      if (!runtime.active) return socket.destroy()
      track(socket)
      const connect = (host: string, port: number) => {
        socket.pause()
        try {
          client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, host, port, (err, stream) => {
            if (err) {
              if (type === 'dynamic') socket.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]))
              else socket.destroy()
              return
            }
            if (type === 'dynamic' && !socket.destroyed) {
              socket.setTimeout(0)
              socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
            }
            bridge(socket, stream)
          })
        } catch {
          socket.destroy()
        }
      }
      if (type === 'local') return connect(targetHost!, targetPort!)

      // TCP may split either SOCKS frame, or deliver both together with payload.
      socket.setTimeout(15000, () => socket.destroy())
      let greeting = true
      let pending: Buffer = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk])
        if (greeting) {
          if (pending.length < 2) return
          const end = 2 + pending[1]
          if (pending.length < end) return
          if (pending[0] !== 5 || !pending.subarray(2, end).includes(0)) {
            socket.off('data', onData)
            return socket.end(Buffer.from([5, 255]))
          }
          socket.write(Buffer.from([5, 0]))
          pending = pending.subarray(end)
          greeting = false
        }
        if (pending.length < 5) return
        const size = pending[3] === 1 ? 10 : pending[3] === 4 ? 22 : pending[3] === 3 ? 7 + pending[4] : 0
        if (pending.length < size) return
        socket.off('data', onData)
        const target = parseSocks5Target(pending)
        if (!target?.host || !target.port || pending[2] !== 0) {
          return socket.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]))
        }
        socket.pause()
        if (pending.length > size) socket.unshift(pending.subarray(size))
        connect(target.host, target.port)
      }
      socket.on('data', onData)
    }

    try {
      if (type === 'remote') {
        runtime.bindPort = await new Promise<number>((resolve, reject) => {
          client.forwardIn(bindHost, bindPort, (err, port) => err ? reject(err) : resolve(port || bindPort))
        })
        if (this.tunnels.get(k) !== tunnel) {
          client.unforwardIn(bindHost, runtime.bindPort, () => {})
          throw new Error('转发已取消')
        }
        tunnel.remoteListener = (info, accept, reject) => {
          if (info.destPort !== runtime.bindPort || info.destIP !== bindHost) return
          const socket = net.connect(targetPort!, targetHost!)
          track(socket)
          let accepted = false
          socket.once('close', () => { if (!accepted) reject() })
          socket.once('connect', () => {
            if (!runtime.active) return socket.destroy()
            accepted = true
            bridge(socket, accept())
          })
        }
        client.on('tcp connection', tunnel.remoteListener)
        tunnel.remoteBind = { host: bindHost, port: runtime.bindPort }
      } else {
        const server = net.createServer(onLocal)
        tunnel.server = server
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(bindPort, bindHost, () => {
            server.off('error', reject)
            resolve()
          })
        })
        if (this.tunnels.get(k) !== tunnel) {
          server.close()
          throw new Error('转发已取消')
        }
        const addr = server.address()
        if (addr && typeof addr === 'object') runtime.bindPort = addr.port
        server.on('error', err => {
          runtime.error = err.message
          this.emit()
        })
      }
      runtime.active = true
      this.emit()
      return { ...runtime }
    } catch (err) {
      if (this.tunnels.get(k) === tunnel) this.tunnels.delete(k)
      throw err
    }
  }

  async stop(sessionId: string, forwardId: string, client?: Client): Promise<void> {
    const k = this.key(sessionId, forwardId)
    const tunnel = this.tunnels.get(k)
    if (!tunnel || (client && client !== tunnel.client)) return
    this.tunnels.delete(k)
    tunnel.runtime.active = false
    for (const sock of tunnel.sockets) sock.destroy()
    if (tunnel.server?.listening) {
      await new Promise<void>(resolve => tunnel.server!.close(() => resolve()))
    }
    if (tunnel.remoteListener) tunnel.client.off('tcp connection', tunnel.remoteListener)
    const bind = tunnel.remoteBind
    if (bind) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000)
        const done = () => { clearTimeout(timer); resolve() }
        try {
          tunnel.client.unforwardIn(bind.host, bind.port, done)
        } catch {
          done()
        }
      })
    }
    this.emit()
  }

  async stopAllForSession(sessionId: string, client?: Client): Promise<void> {
    await Promise.all(this.list(sessionId).map(t => this.stop(sessionId, t.id, client)))
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.list().map(t => this.stop(t.sessionId, t.id)))
  }
}
