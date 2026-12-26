import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { EditSyncSession } from '../src/shared/types.ts'
import { registerWorkerHandlers, type RegisterWorkerDeps, type WorkerRuntime } from '../src/worker/handlers.ts'
import type { LocalDialogAdapter } from '../src/worker/local-dialogs.ts'
import { MockSshServer } from './mock-ssh-server.ts'

function createPlugin(deps: RegisterWorkerDeps) {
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
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error('Timed out waiting for async condition')
}

describe('SFTP 文件与整文件夹递归直传直下 + 双击编辑自动回传', () => {
  test('SFTP 目录浏览、CRUD、整文件夹递归上传与下载、权限不足明细汇报', async () => {
    const sshServer = new MockSshServer({ users: { dev: { password: 'devpw' } } })
    const port = await sshServer.start()
    sshServer.writeRemoteFile('docs/readme.md', '# Hello Remote')
    sshServer.writeRemoteFile('docs/sub/nested.txt', 'nested-data-123')
    sshServer.writeRemoteFile('.env', 'SECRET=1')
    sshServer.createRemoteSymlink('docs/readme.md', 'readme-link.md')

    const localWorkDir = mkdtempSync(path.join(os.tmpdir(), 'orca-sftp-local-'))
    const uploadFolder = path.join(localWorkDir, 'my-bundle')
    mkdirSync(path.join(uploadFolder, 'assets/icons'), { recursive: true })
    writeFileSync(path.join(uploadFolder, 'index.html'), '<h1>Uploaded</h1>')
    writeFileSync(path.join(uploadFolder, 'assets/app.js'), 'console.log("ok")')
    writeFileSync(path.join(uploadFolder, 'assets/icons/logo.svg'), '<svg/>')

    const downloadDest = path.join(localWorkDir, 'downloads')
    mkdirSync(downloadDest, { recursive: true })

    const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
    const worker = await mountWorker(
      createPlugin({ sshOptions: { autoAcceptHostKeyInTests: true } }),
      { host }
    )

    try {
      const { server } = await worker.request('server.save', {
        name: 'sftp-srv',
        host: '127.0.0.1',
        port,
        username: 'dev',
        authType: 'password',
        password: 'devpw'
      })
      const { session } = await worker.request('session.connect', { serverId: server.id })

      // List without hidden vs with hidden
      const listNoHidden = await worker.request('sftp.list', { sessionId: session.sessionId, path: '/', showHidden: false })
      assert.ok(!listNoHidden.entries.some((e) => e.name === '.env'))
      const symlinkEntry = listNoHidden.entries.find((e) => e.name === 'readme-link.md')
      assert.equal(symlinkEntry?.type, 'symlink')
      assert.equal(symlinkEntry?.linkTargetType, 'file')

      const listWithHidden = await worker.request('sftp.list', { sessionId: session.sessionId, path: '/', showHidden: true })
      assert.ok(listWithHidden.entries.some((e) => e.name === '.env'))

      // Basic remote operations: mkdir, createFile, rename, chmod, delete
      await worker.request('sftp.mkdir', { sessionId: session.sessionId, path: '/scratch' })
      await worker.request('sftp.createFile', { sessionId: session.sessionId, path: '/scratch/a.txt', content: 'alpha' })
      await worker.request('sftp.rename', { sessionId: session.sessionId, oldPath: '/scratch/a.txt', newPath: '/scratch/b.txt' })
      await worker.request('sftp.chmod', { sessionId: session.sessionId, path: '/scratch/b.txt', mode: 0o600 })
      assert.equal(sshServer.readRemoteFile('scratch/b.txt'), 'alpha')
      await worker.request('sftp.delete', { sessionId: session.sessionId, path: '/scratch', isDirectory: true })

      // Upload whole local folder recursively
      const uploadRes = await worker.request('sftp.uploadLocalPaths', {
        sessionId: session.sessionId,
        remoteDir: '/',
        localPaths: [uploadFolder]
      })
      assert.equal(uploadRes.tasks.length, 1)
      assert.equal(uploadRes.tasks[0].status, 'completed', JSON.stringify(uploadRes.tasks[0].failedFiles))
      assert.equal(uploadRes.tasks[0].kind, 'folder')
      assert.equal(uploadRes.tasks[0].completedFiles, 3)
      assert.equal(sshServer.readRemoteFile('my-bundle/index.html'), '<h1>Uploaded</h1>')
      assert.equal(sshServer.readRemoteFile('my-bundle/assets/app.js'), 'console.log("ok")')
      assert.equal(sshServer.readRemoteFile('my-bundle/assets/icons/logo.svg'), '<svg/>')

      // Download whole remote folder recursively
      const dlRes = await worker.request('sftp.downloadToLocal', {
        sessionId: session.sessionId,
        remotePath: '/docs',
        isDirectory: true,
        localDestDir: downloadDest
      })
      assert.equal(dlRes.task?.status, 'completed')
      assert.equal(dlRes.task?.completedFiles, 2)
      assert.equal(readFileSync(path.join(downloadDest, 'docs/readme.md'), 'utf8'), '# Hello Remote')
      assert.equal(readFileSync(path.join(downloadDest, 'docs/sub/nested.txt'), 'utf8'), 'nested-data-123')

      // Upload folder with PERMISSION_DENIED on one target file reports exact failed file & reason
      sshServer.readOnlyPaths.add('/my-bundle/assets/app.js')
      const partialRes = await worker.request('sftp.uploadLocalPaths', {
        sessionId: session.sessionId,
        remoteDir: '/',
        localPaths: [uploadFolder]
      })
      assert.equal(partialRes.tasks[0].status, 'partial_error')
      assert.equal(partialRes.tasks[0].failedFiles.length, 1)
      assert.equal(partialRes.tasks[0].failedFiles[0].code, 'PERMISSION_DENIED')
      assert.ok(partialRes.tasks[0].failedFiles[0].reason.includes('权限不足'))
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await sshServer.stop()
      rmSync(localWorkDir, { recursive: true, force: true })
    }
  })

  test('双击远程文件 → 本地编辑（含直接保存与原子 rename 保存）→ 自动上传回服务器，以及权限不足与断线失败完整兜底', async () => {
    const sshServer = new MockSshServer({ users: { dev: { password: 'devpw' } } })
    const port = await sshServer.start()
    sshServer.writeRemoteFile('etc/app.conf', 'port=8080\n', 0o644)
    sshServer.writeRemoteFile('etc/big.bin', Buffer.alloc(2 * 1024 * 1024, 0x41)) // 2 MB

    const workspaceDir = mkdtempSync(path.join(os.tmpdir(), 'orca-edit-ws-'))
    const cacheRoot = path.join(workspaceDir, '.orca-ssh-cache')
    const openedPaths: string[] = []

    const testDialogs: LocalDialogAdapter = {
      async pickFiles() {
        return { cancelled: true, paths: [] }
      },
      async pickFolder() {
        return { cancelled: true }
      },
      async openInEditor({ orca, localPath, editorMode }) {
        openedPaths.push(localPath)
        if (editorMode === 'orca') {
          const relPath = path.relative(workspaceDir, localPath).split(path.sep).join('/')
          await orca.host.call('editor.open', { workspaceId: 'ws-1', path: relPath })
          return { editorUsed: 'Orca 内置编辑器' }
        }
        return { editorUsed: `MockEditor(${editorMode})` }
      }
    }

    const host = mockHost({
      settings: { editMaxFileSizeMB: 1, editorMode: 'orca', notifyOnAutoUpload: true },
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'ws', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-1', kind: 'folder', name: 'ws', path: workspaceDir, branch: null, hostId: 'local' }],
          truncated: false
        },
        'editor.open': { opened: true },
        'notifications.show': { delivered: true },
        'statusBar.update': { ok: true }
      }
    })

    const worker = await mountWorker(
      createPlugin({
        dialogs: testDialogs,
        sshOptions: { autoAcceptHostKeyInTests: true },
        editSyncOptions: { cacheRootDir: cacheRoot, debounceMs: 40, pollIntervalMs: 120 }
      }),
      { host }
    )

    try {
      const { server } = await worker.request('server.save', {
        name: 'edit-sync-srv',
        host: '127.0.0.1',
        port,
        username: 'dev',
        authType: 'password',
        password: 'devpw'
      })
      const { session } = await worker.request('session.connect', { serverId: server.id })

      // 1. Double-clicking a directory navigates instead of editing
      const dirRes = await worker.request('edit.openRemote', { sessionId: session.sessionId, remotePath: '/etc' })
      assert.equal(dirRes.navigatedDir, '/etc')

      // 2. Oversized file (> 1 MB threshold) prompts for confirmation
      const bigRes = await worker.request('edit.openRemote', { sessionId: session.sessionId, remotePath: '/etc/big.bin' })
      assert.equal(bigRes.requiresConfirm, true)
      assert.equal(bigRes.thresholdMB, 1)

      // 3. Double-click /etc/app.conf -> downloads to isolated cache & opens in Orca editor
      const openRes = await worker.request('edit.openRemote', { sessionId: session.sessionId, remotePath: '/etc/app.conf' })
      assert.ok(openRes.editSession)
      const edit = openRes.editSession
      assert.equal(edit.status, 'watching')
      assert.equal(readFileSync(edit.localPath, 'utf8'), 'port=8080\n')
      assert.equal(openedPaths[0], edit.localPath)
      assert.equal(host.callsOf('editor.open').length, 1)

      // 4. Direct local save -> auto-uploads to server
      writeFileSync(edit.localPath, 'port=9090\nmode=direct\n', 'utf8')
      await waitFor(() => (sshServer.readRemoteFile('etc/app.conf') === 'port=9090\nmode=direct\n' ? true : undefined))

      const syncedEvent = await waitFor(() =>
        worker.posts.find(
          (p) =>
            p.event === 'edit.session.updated' &&
            (p.payload as { editSession: EditSyncSession }).editSession.uploadCount >= 1 &&
            (p.payload as { editSession: EditSyncSession }).editSession.status === 'synced'
        )
      )
      assert.ok(syncedEvent)

      // 5. Atomic save (write temporary sibling file then rename over target) -> auto-uploads to server!
      const atomicTmp = path.join(path.dirname(edit.localPath), '.app.conf.tmp.atomic')
      writeFileSync(atomicTmp, 'port=9999\nmode=atomic-rename\n', 'utf8')
      renameSync(atomicTmp, edit.localPath)
      await waitFor(() => (sshServer.readRemoteFile('etc/app.conf') === 'port=9999\nmode=atomic-rename\n' ? true : undefined))

      // 6. Simulate PERMISSION_DENIED on remote path -> explicit Chinese alert + notification + local copy preserved!
      sshServer.readOnlyPaths.add('/etc/app.conf')
      const postCountBeforePerm = worker.posts.length
      const notifCountBeforePerm = host.callsOf('notifications.show').length

      writeFileSync(edit.localPath, 'port=7777\nunsynced-important-change\n', 'utf8')

      const permFailedPost = await waitFor(() =>
        worker.posts
          .slice(postCountBeforePerm)
          .find((p) => p.event === 'edit.upload.failed')
      )
      const permPayload = permFailedPost.payload as {
        editSession: EditSyncSession
        isPermissionDenied: boolean
        message: string
      }
      assert.equal(permPayload.isPermissionDenied, true)
      assert.equal(permPayload.editSession.status, 'permission_denied')
      assert.equal(permPayload.editSession.lastErrorCode, 'PERMISSION_DENIED')
      assert.ok(permPayload.message.includes('权限不足，无法上传回 /etc/app.conf'))

      // Verify Orca desktop notification fired
      const lastNotif = await waitFor(() => {
        const list = host.callsOf('notifications.show').slice(notifCountBeforePerm) as {
          title?: string
          body?: string
        }[]
        return list.find((n) => n.title?.includes('权限不足'))
      })
      assert.ok(lastNotif.title?.includes('权限不足'))
      assert.ok(lastNotif.body?.includes('权限不足，无法上传回 /etc/app.conf'))

      // CRITICAL SAFETY CHECK: local copy MUST remain intact with user's edits!
      assert.equal(existsSync(edit.localPath), true)
      assert.equal(readFileSync(edit.localPath, 'utf8'), 'port=7777\nunsynced-important-change\n')

      // Save local copy backup works
      const backupDir = path.join(cacheRoot, 'user-backup')
      const backupRes = await worker.request('edit.saveLocalCopyTo', { editId: edit.editId, destDir: backupDir })
      assert.equal(backupRes.cancelled, false)
      assert.equal(readFileSync(backupRes.savedPath!, 'utf8'), 'port=7777\nunsynced-important-change\n')

      // 7. Restore remote write permission & retry upload -> succeeds!
      sshServer.readOnlyPaths.delete('/etc/app.conf')
      const retried = await worker.request('edit.retryUpload', { editId: edit.editId })
      assert.equal(retried.editSession.status, 'synced')
      assert.equal(sshServer.readRemoteFile('etc/app.conf'), 'port=7777\nunsynced-important-change\n')

      // 8. Simulate network disconnect -> immediate pause alert + later saves stay local + reconnect & retry succeeds!
      const postCountBeforeDrop = worker.posts.length
      sshServer.forceDropClients()
      await waitFor(() =>
        worker.posts
          .slice(postCountBeforeDrop)
          .find((p) => p.event === 'session.updated' && (p.payload as { session: { status: string } }).session.status !== 'connected')
      )

      writeFileSync(edit.localPath, 'port=6666\nafter-disconnect\n', 'utf8')
      const dropFailPost = await waitFor(() =>
        worker.posts.slice(postCountBeforeDrop).find((p) => p.event === 'edit.upload.failed')
      )
      const dropPayload = dropFailPost.payload as { editSession: EditSyncSession; isPermissionDenied: boolean; message: string }
      assert.equal(dropPayload.isPermissionDenied, false)
      assert.equal(dropPayload.editSession.status, 'error')
      assert.ok(dropPayload.message.includes('断开'))
      assert.equal(readFileSync(edit.localPath, 'utf8'), 'port=6666\nafter-disconnect\n')

      assert.equal(dropPayload.editSession.lastErrorCode, 'DISCONNECTED')
      assert.equal(sshServer.readRemoteFile('etc/app.conf'), 'port=7777\nunsynced-important-change\n')
      // Reconnect session & retry upload
      await worker.request('session.reconnect', { sessionId: session.sessionId })
      const retriedAfterReconnect = await worker.request('edit.retryUpload', { editId: edit.editId })
      assert.equal(retriedAfterReconnect.editSession.status, 'synced')
      assert.equal(sshServer.readRemoteFile('etc/app.conf'), 'port=6666\nafter-disconnect\n')

      // Close edit session
      const closed = await worker.request('edit.close', { editId: edit.editId, deleteCache: true })
      assert.equal(closed.editSessions.length, 0)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      await sshServer.stop()
      rmSync(workspaceDir, { recursive: true, force: true })
    }
  })
})
