import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test, mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Client } from 'ssh2'
import { escapeHtml } from '../src/shared/format.ts'
import { classifySftpUploadError } from '../src/worker/errors.ts'
import { registerWorkerHandlers, type WorkerRuntime } from '../src/worker/handlers.ts'
import { editorArgs, ensureGitInfoExclude, expandLocalPath } from '../src/worker/local-dialogs.ts'
import { checkName } from '../src/worker/local-files.ts'
import { PortForwardManager } from '../src/worker/port-forward.ts'
import { parseSshConfigText } from '../src/worker/ssh-config-parser.ts'
import { MockSshServer } from './mock-ssh-server.ts'

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const temp = () => mkdtempSync(path.join(os.tmpdir(), 'ssh-regression-'))

async function fixture() {
  const dir = temp()
  const server = new MockSshServer({ users: { test: { password: 'pw' }, mfa: { mfaCode: '123' } }, allowTcpForward: true })
  const port = await server.start()
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  let rt!: WorkerRuntime
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      rt = registerWorkerHandlers(orca, {
        sshOptions: { autoAcceptHostKeyInTests: true },
        editSyncOptions: { cacheRootDir: path.join(dir, 'cache'), debounceMs: 15, pollIntervalMs: 40 },
        dialogs: {
          async pickFiles() { return { cancelled: true, paths: [] } },
          async pickFolder() { return { cancelled: false, path: dir } },
          async openInEditor() { return { editorUsed: 'mock' } }
        }
      })
    },
    async deactivate() { await rt.dispose() }
  }, { host })
  const profile = { name: 'test', host: '127.0.0.1', username: 'test', authType: 'password' as const, port, password: 'pw' }
  const { server: saved } = await rt.store.saveServer(profile)
  const { sessionId: id } = await rt.ssh.connect(saved.id)
  async function close() {
    await worker.deactivate()
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { worker, host, rt, dir, id, saved, profile, server, close }
}

test('文件名、编辑器参数、HTML 文本与 Git 排除文件的边界', () => {
  for (const name of ['', '../a', '/a', '..', '.', 'x\\y', 'C:foo', 'x\0y']) assert.throws(() => checkName(name))
  const name = "中文 '$& ;<b>&"
  assert.equal(checkName(name), name)
  assert.equal(escapeHtml(name), '中文 &#39;$&amp; ;&lt;b&gt;&amp;')
  assert.deepEqual(editorArgs('"/path with space/code" --wait "{path}"', name), ['/path with space/code', '--wait', name])
  for (const t of ['{path}', 'sh -c {path}', 'code "unclosed', 'code --cmd={path}']) assert.throws(() => editorArgs(t, name))
  const root = temp()
  try {
    mkdirSync(path.join(root, '.git/info'), { recursive: true })
    const outside = path.join(root, 'outside')
    writeFileSync(outside, 'unchanged')
    symlinkSync(outside, path.join(root, '.git/info/exclude'))
    assert.equal(ensureGitInfoExclude(root), false)
    assert.equal(readFileSync(outside, 'utf8'), 'unchanged')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('全局配置、大小写、否定模式、Match 隔离、多主机与带引号私钥路径', () => {
  const items = parseSshConfigText([
    'User = ops', 'Host WEB* !web2', 'Port 2222', 'Host web1 web2 WEB1',
    'IdentityFile "~/.ssh/key # 1" # comment', 'Match all', 'Port 4444',
    'Host other', 'IdentityFile none', 'Host *', 'Port 2022'
  ].join('\n'))
  assert.deepEqual(items.map(x => [x.alias, x.username, x.port]), [
    ['web1', 'ops', 2222], ['web2', 'ops', 2022], ['other', 'ops', 2022]
  ])
  assert.equal(expandLocalPath(items[0].identityFile!), path.join(os.homedir(), '.ssh/key # 1'))
  assert.equal(items[2].identityFile, undefined)
})

test('上传错误码覆盖本地权限、断线、超时、配额和磁盘满', () => {
  for (const [code, expected] of [[3, 'PERMISSION_DENIED'], ['EPERM', 'PERMISSION_DENIED'], ['EACCES', 'PERMISSION_DENIED'],
    [7, 'DISCONNECTED'], ['DISCONNECTED', 'DISCONNECTED'], ['ETIMEDOUT', 'TIMEOUT'], ['EDQUOT', 'NO_SPACE'], ['ENOSPC', 'NO_SPACE']]) {
    assert.equal(classifySftpUploadError({ code }, '/x').code, expected)
  }
})

test('并发写入不丢配置，拒绝跳板循环、原生终端参数注入与过期指纹覆盖', async () => {
  const { rt, profile, host, saved, close } = await fixture()
  try {
    const [a, b] = await Promise.all(['-oBad', 'x\nother'].map(username => rt.store.saveServer({ ...profile, username })))
    assert.equal((await rt.store.listServers()).length, 3)
    for (const { server } of [a, b]) await assert.rejects(rt.ssh.openInOrcaTerminal(server.id), /原生终端/)
    assert.equal(host.callsOf('terminal.create').length, 0)
    await rt.store.saveServer({ ...profile, id: a.server.id, jumpHostId: saved.id })
    await assert.rejects(rt.store.saveServer({ ...profile, id: saved.id, jumpHostId: a.server.id }), /循环/)
    await assert.rejects(rt.store.saveServer({ ...profile, privateKeyPath: '-----BEGIN OPENSSH PRIVATE KEY-----' }))
    const [known] = await rt.store.listKnownHosts()
    await assert.rejects(rt.store.saveKnownHost({ ...known, fingerprint: 'different' }), /指纹/)
    assert.deepEqual(await rt.store.listKnownHosts(), [known])
  } finally { await close() }
})

test('递归下载隔离本地目录链接和恶意条目，单项失败继续，保留二进制和空目录', async () => {
  const { server, rt, dir, id, close } = await fixture()
  try {
    const bytes = Buffer.from([0, 1, 255, 20])
    server.writeRemoteFile('docs/子目录/中文 &.bin', bytes)
    server.writeRemoteFile('docs/bad/link.txt', 'unsafe')
    server.createRemoteSymlink('docs', 'docs/loop')
    mkdirSync(path.join(server.rootDir, 'docs/empty'))
    mkdirSync(path.join(dir, 'docs'))
    mkdirSync(path.join(dir, 'outside'))
    symlinkSync(path.join(dir, 'outside'), path.join(dir, 'docs/bad'))
    server.extraEntries = ['../escape', '/abs', 'C:\\test']
    const result = await rt.sftp.downloadToLocal(id, '/docs', true, dir)
    assert.equal(result.status, 'partial_error')
    assert.ok(result.failedFiles.length >= 4)
    assert.equal(existsSync(path.join(dir, 'outside/link.txt')), false)
    assert.equal(existsSync(path.join(dir, 'escape')), false)
    assert.ok(existsSync(path.join(dir, 'docs/empty')))
    assert.deepEqual(readFileSync(path.join(dir, 'docs/子目录/中文 &.bin')), bytes)
    await assert.rejects(rt.editSync.openRemoteFile(id, '/docs/子目录/中文 &.bin'), /二进制/)
    await assert.rejects(rt.sftp.uploadInlineFiles(id, '/docs', [{ relativePath: '../bad', contentBase64: '' }]))
  } finally { await close() }
})

test('批量上传跳过缺失文件和链接并继续，创建文件拒绝截断已有内容', async () => {
  const { server, rt, dir, id, close } = await fixture()
  try {
    const file = path.join(dir, '中文 name')
    writeFileSync(file, 'preserved')
    symlinkSync(file, file + '.link')
    const tasks = await rt.sftp.uploadLocalPaths(id, '/', [file + '.missing', file + '.link', file])
    assert.deepEqual(tasks.map(t => t.status), ['failed', 'failed', 'completed'])
    await assert.rejects(rt.sftp.createFile(id, '/中文 name'))
    assert.equal(server.readRemoteFile('中文 name'), 'preserved')
    server.readOnlyPaths.add('/中文 name')
    await assert.rejects(rt.sftp.chmod(id, '/中文 name', 0o600), /权限不足/)
    await assert.rejects(rt.sftp.delete(id, '/中文 name', false), /权限不足/)
    await assert.rejects(rt.sftp.rename(id, '/中文 name', '/new'), /权限不足/)
  } finally { await close() }
})

test('连续快速原子保存只串行回传最新版，关闭清理监听且不删除未上传副本', async () => {
  const { server, rt, id, close } = await fixture()
  try {
    server.writeRemoteFile('file', 'A')
    const [one, two] = await Promise.all([rt.editSync.openRemoteFile(id, '/file'), rt.editSync.openRemoteFile(id, '/file')])
    const edit = one.editSession!
    assert.equal(edit.editId, two.editSession?.editId)
    const record = rt.editSync.getRecord(edit.editId)!
    const writes: string[] = []
    let running = 0
    let max = 0
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    rt.sftp.writeFileBuffer = async (_id, _path, data) => {
      max = Math.max(max, ++running)
      writes.push(data.toString())
      if (writes.length === 1) await blocked
      running--
    }
    writeFileSync(edit.localPath, 'B')
    const first = rt.editSync.retryUpload(edit.editId)
    for (let i = 0; i < 50 && !writes.length; i++) await delay(10)
    for (const text of ['C', 'D', 'E']) {
      writeFileSync(edit.localPath + '.tmp', text)
      renameSync(edit.localPath + '.tmp', edit.localPath)
    }
    await delay(80)
    release()
    await first
    await delay(80)
    assert.deepEqual(writes, ['B', 'E'])
    assert.equal(max, 1)
    writeFileSync(edit.localPath, 'unsynced')
    await rt.editSync.closeSession(edit.editId, true)
    assert.equal(record.watcher || record.pollTimer || record.debounceTimer, undefined)
    assert.equal(readFileSync(edit.localPath, 'utf8'), 'unsynced')
    const next = await rt.editSync.openRemoteFile(id, '/file')
    assert.notEqual(next.editSession?.localPath, edit.localPath)
    assert.equal(readFileSync(edit.localPath, 'utf8'), 'unsynced')
  } finally { await close() }
})

test('磁盘满不会反复重试，另存防覆盖，缓存替换成链接时拒绝读取和回传', async () => {
  const { server, rt, worker, id, dir, close } = await fixture()
  try {
    server.writeRemoteFile('file', 'A', 0o640)
    const edit = (await rt.editSync.openRemoteFile(id, '/file')).editSession!
    server.failNextWriteError = { statusCode: 4, message: 'No space left on device' }
    writeFileSync(edit.localPath, 'changed')
    const failed = await rt.editSync.retryUpload(edit.editId)
    assert.equal(failed.lastErrorCode, 'NO_SPACE')
    await delay(150)
    assert.equal(server.readRemoteFile('file'), 'A')
    const copy = await worker.request('edit.saveLocalCopyTo', { editId: edit.editId, pickFolder: true })
    assert.equal(readFileSync(copy.savedPath!, 'utf8'), 'changed')
    await assert.rejects(rt.editSync.saveLocalCopyTo(edit.editId, dir), /同名/)
    assert.equal((await rt.editSync.retryUpload(edit.editId)).status, 'synced')
    const { stats } = await rt.sftp.statEntry(id, '/file')
    assert.equal(stats.mode & 0o777, 0o640)
    unlinkSync(edit.localPath)
    symlinkSync(copy.savedPath!, edit.localPath)
    const unsafe = await rt.editSync.retryUpload(edit.editId)
    assert.equal(unsafe.lastErrorCode, 'LOCAL_READ')
    await assert.rejects(rt.editSync.saveLocalCopyTo(edit.editId, dir))
    const record = rt.editSync.getRecord(edit.editId)!
    await rt.ssh.disconnect(id)
    assert.equal(record.watcher || record.pollTimer || record.debounceTimer, undefined)
    await assert.rejects(rt.editSync.retryUpload(edit.editId), /重新连接/)
  } finally { await close() }
})

test('关闭远程转发移除监听并释放端口', async () => {
  const manager = new PortForwardManager(() => {})
  let stopped = 0
  const client = Object.assign(new EventEmitter(), {
    forwardIn(_host: string, _port: number, cb: Function) { cb(null, 5678) },
    unforwardIn(_host: string, port: number, cb: Function) { stopped = port; cb() }
  }) as unknown as Client
  await manager.start('s', client, { id: 'r', name: 'r', type: 'remote', bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: 1234 })
  assert.equal(client.listenerCount('tcp connection'), 1)
  await manager.stopAll()
  assert.equal(client.listenerCount('tcp connection'), 0)
  assert.equal(stopped, 5678)
})

test('拒绝跳板后的目标指纹，内层配置失败和 MFA 取消均释放额外连接', async () => {
  const { rt, profile, saved, server, worker, close } = await fixture()
  const target = new MockSshServer({ users: { test: { password: 'pw' } } })
  const port = await target.start()
  try {
    const config = { ...profile, port, jumpHostId: saved.id }
    const missing = await rt.ssh.testConnection({ config: { ...config, authType: 'privateKey', privateKeyPath: '/nonexistent/ssh-key' } })
    assert.equal(missing.errorCode, 'KEY_NOT_FOUND')
    const hostPort = '127.0.0.1:' + port
    await rt.store.saveKnownHost({ hostPort, fingerprint: 'pinned', firstSeenAt: 0, lastVerifiedAt: 0 })
    const pending = rt.ssh.testConnection({ config })
    const waitPost = async (event: string) => {
      for (let i = 0; i < 200; i++) {
        const post = worker.posts.find(p => p.event === event)
        if (post) return post.payload as { promptId: string; status: string }
        await delay(10)
      }
      throw new Error('未收到提示 ' + event)
    }
    const hostKey = await waitPost('ssh.hostkey.prompt')
    assert.equal(hostKey.status, 'changed')
    assert.equal(rt.ssh.respondHostKeyPrompt(hostKey.promptId, false), true)
    assert.equal((await pending).errorCode, 'HOST_KEY_REJECTED')
    assert.equal((await rt.store.getKnownHost(hostPort))?.fingerprint, 'pinned')
    const mfa = rt.ssh.testConnection({ config: { ...profile, username: 'mfa', authType: 'keyboardInteractive' } })
    const { promptId } = await waitPost('ssh.auth.prompt')
    assert.equal(rt.ssh.respondAuthPrompt(promptId, [], true), true)
    assert.equal((await mfa).errorCode, 'AUTH_CANCELLED')
    assert.equal(rt.ssh.respondAuthPrompt(promptId, ['late']), false)
    for (let i = 0; i < 100 && server.connectionCount !== 1; i++) await delay(10)
    assert.equal(server.connectionCount, 1)
  } finally {
    await close()
    await target.stop()
  }
})

test('分片 SOCKS5 握手与请求携带首段数据，停止后连接关闭', async () => {
  const { rt, id, close } = await fixture()
  const echo = net.createServer(sock => sock.pipe(sock))
  await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
  const port = (echo.address() as net.AddressInfo).port
  const socket = new net.Socket()
  try {
    const tunnel = await rt.ssh.startPortForward(id, { id: 'd', type: 'dynamic', name: 'socks', bindHost: '127.0.0.1', bindPort: 0 })
    const reply = new Promise<Buffer>((resolve, reject) => {
      let data: Buffer = Buffer.alloc(0)
      socket.on('error', reject)
      socket.setTimeout(2500, () => reject(new Error('等待 SOCKS 数据超时')))
      socket.on('data', chunk => {
        data = Buffer.concat([data, chunk])
        if (data.length >= 16) resolve(data)
      })
    })
    socket.connect(tunnel.bindPort, '127.0.0.1')
    socket.write(Buffer.from([5]))
    await delay(20)
    socket.write(Buffer.from([1, 0, 5, 1, 0, 1, 127]))
    await delay(20)
    socket.write(Buffer.from([0, 0, 1, port >> 8, port & 255, 112, 105, 110, 103]))
    const data = await reply
    assert.deepEqual([...data.subarray(0, 4)], [5, 0, 5, 0])
    assert.equal(data.subarray(12).toString(), 'ping')
    await rt.ssh.stopPortForward(id, 'd')
    assert.equal(rt.ssh.portForwards.list().length, 0)
  } finally {
    socket.destroy()
    await close()
    await new Promise<void>(resolve => echo.close(() => resolve()))
  }
})

test('取消下载保留原文件，重试后覆盖，终端分片按 UTF-8 回放并隔离多会话', async () => {
  const { rt, dir, id, server, saved, close } = await fixture()
  try {
    server.writeRemoteFile('big', Buffer.alloc(1024 * 1024, 7))
    const out = path.join(dir, 'big')
    writeFileSync(out, 'original')
    const downloading = rt.sftp.downloadToLocal(id, '/big', false, dir)
    for (let i = 0; i < 100 && !rt.sftp.listTransfers().length; i++) await delay(1)
    const [{ transferId }] = rt.sftp.listTransfers()
    assert.equal(rt.sftp.cancelTransfer(transferId), true)
    assert.equal((await downloading).status, 'cancelled')
    assert.equal(readFileSync(out, 'utf8'), 'original')
    assert.equal((await rt.sftp.retryTransfer(transferId)).status, 'completed')
    assert.equal(readFileSync(out).length, 1024 * 1024)
    const second = await rt.ssh.connect(saved.id)
    const data = Buffer.from('分片')
    const stream = rt.ssh.getSession(id)!.shell!
    stream.emit('data', data.subarray(0, 1))
    stream.emit('data', data.subarray(1))
    await delay(100)
    const snapshot = rt.ssh.attach(id)
    assert.ok(snapshot.scrollback.includes('分片'))
    assert.ok(snapshot.seq > 0)
    assert.ok(!rt.ssh.attach(second.sessionId).scrollback.includes('分片'))
    assert.equal(rt.ssh.resizeTerminal(second.sessionId, 85, 31), true)
    await rt.ssh.disconnect(id)
    assert.equal(rt.ssh.writeTerminal(id, 'x'), false)
    assert.equal(rt.ssh.writeTerminal(second.sessionId, 'x'), true)
  } finally { await close() }
})

test('导入中无法解析的跳板或循环引用不能降级为直连', async () => {
  const { rt, worker, close } = await fixture()
  try {
    for (const config of [
      'Host private\nProxyJump missing',
      'Host a\nProxyJump b\nHost b\nProxyJump a',
      'Host a\nProxyJump b,c\nHost b\nHost c'
    ]) {
      await assert.rejects(worker.request('sshConfig.import', { candidates: parseSshConfigText(config) }))
    }
    assert.equal((await rt.store.listServers()).length, 1)
  } finally { await close() }
})

test('关闭请求取消待确认指纹，过期确认不能写入信任记录', async () => {
  const { rt, profile, worker, close } = await fixture()
  try {
    const [known] = await rt.store.listKnownHosts()
    await rt.store.saveKnownHost({ ...known, fingerprint: 'pin' }, known.fingerprint)
    const controller = new AbortController()
    const pending = rt.ssh.testConnection({ config: profile }, controller.signal)
    for (let i = 0; i < 100 && !worker.posts.some(p => p.event === 'ssh.hostkey.prompt'); i++) await delay(10)
    const { promptId } = worker.posts.find(p => p.event === 'ssh.hostkey.prompt')!.payload as { promptId: string }
    controller.abort()
    assert.equal((await pending).ok, false)
    assert.equal(rt.ssh.respondHostKeyPrompt(promptId, true), false)
    assert.equal((await rt.store.getKnownHost(known.hostPort))?.fingerprint, 'pin')
    assert.ok(worker.posts.some(p => p.event === 'ssh.prompt.closed'))
  } finally { await close() }
})
