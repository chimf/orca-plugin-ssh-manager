import { createHash, randomUUID } from 'node:crypto'
import { type FSWatcher, existsSync, watch } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { basenameRemotePath, normalizeRemotePath, toJson } from '../shared/format.ts'
import type { EditOpenResult, EditSyncSession } from '../shared/types.ts'
import { classifySftpError, classifySftpUploadError } from './errors.ts'
import {
  ensureGitInfoExclude,
  resolveActiveLocalWorkspace,
  type LocalDialogAdapter
} from './local-dialogs.ts'
import { checkName, localDirectory, readCache } from './local-files.ts'
import type { SftpManager } from './sftp-manager.ts'
import type { SshSessionManager } from './ssh-manager.ts'
import type { PluginStore } from './store.ts'

interface ActiveEditRecord {
  session: EditSyncSession
  cacheDir: string
  canonicalDir: string
  endpoint: string
  failedHash?: string
  lastUploadedHash: string
  watcher?: FSWatcher
  pollTimer?: NodeJS.Timeout
  debounceTimer?: NodeJS.Timeout
  running?: Promise<EditSyncSession>
  paused: boolean
  force: boolean
  pendingReupload: boolean
  closed: boolean
}

export interface EditSyncOptions {
  cacheRootDir?: string
  debounceMs?: number
  pollIntervalMs?: number
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function endpoint(info: { host: string; port: number; username: string; fingerprint?: string }): string {
  return JSON.stringify([info.host, info.port, info.username, info.fingerprint])
}

export class EditSyncManager {
  private readonly opening = new Map<string, Promise<EditOpenResult>>()
  private disposed = false
  private readonly records = new Map<string, ActiveEditRecord>()
  private readonly explicitCacheRootDir?: string
  private readonly fallbackCacheRootDir: string
  private readonly debounceMs: number
  private readonly pollIntervalMs: number

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly store: PluginStore,
    private readonly ssh: SshSessionManager,
    private readonly sftp: SftpManager,
    private readonly dialogs: LocalDialogAdapter,
    options: EditSyncOptions = {}
  ) {
    this.explicitCacheRootDir = options.cacheRootDir
    this.fallbackCacheRootDir = path.join(os.homedir(), '.orca-ssh-manager', 'edit-cache')
    this.debounceMs = options.debounceMs ?? 260
    this.pollIntervalMs = options.pollIntervalMs ?? 1500
  }

  listSessions(): EditSyncSession[] {
    return [...this.records.values()]
      .map((r) => ({ ...r.session }))
      .sort((a, b) => b.openedAt - a.openedAt)
  }

  getRecord(editId: string): ActiveEditRecord | undefined {
    return this.records.get(editId)
  }

  private emitUpdated(record: ActiveEditRecord): void {
    if (record.closed) return
    this.orca.panels.post('edit.session.updated', toJson({ editSession: { ...record.session } }))
  }

  private async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      // Ignore if notifications unavailable
    }
  }

  /**
   * Double-click entry handler:
   * - If target is a directory (or symlink to directory), returns `{ navigatedDir }`.
   * - If file size exceeds configurable threshold and `!force`, returns `{ requiresConfirm: true, fileSize, thresholdMB }`.
   * - Otherwise downloads to isolated local cache, opens in local editor, and watches parent dir for saves (including atomic rename saves).
   */
  async openRemoteFile(sessionId: string, remotePath: string, force = false): Promise<EditOpenResult> {
    const key = JSON.stringify([this.ssh.getSession(sessionId)?.info.serverId, normalizeRemotePath(remotePath)])
    const pending = this.opening.get(key)
    if (pending) return pending
    const result = this.openFile(sessionId, remotePath, force)
    this.opening.set(key, result)
    try {
      return await result
    } finally {
      this.opening.delete(key)
    }
  }

  private async openFile(sessionId: string, remotePath: string, force: boolean): Promise<EditOpenResult> {
    const liveSession = this.ssh.getSession(sessionId)
    if (!liveSession || liveSession.info.status !== 'connected') {
      throw new Error('SSH 会话未连接，无法打开远程文件')
    }

    const normalizedRemote = normalizeRemotePath(remotePath)

    // 1. Resolve target type (follows symlinks cleanly via stat)
    let stats
    try {
      const res = await this.sftp.statEntry(sessionId, normalizedRemote)
      stats = res.stats
    } catch (err) {
      throw new Error(classifySftpError(err, normalizedRemote).message)
    }

    if (stats.isDirectory()) {
      return { navigatedDir: normalizedRemote }
    }

    if (!stats.isFile()) throw new Error('仅支持编辑普通文件')
    if (!Number.isSafeInteger(stats.size) || stats.size < 0 || stats.size > 500 * 1024 * 1024) {
      throw new Error('文件大小未知或超过 500 MB，请改用直接下载')
    }
    const settings = await this.store.getSettings()
    const thresholdBytes = settings.editMaxFileSizeMB * 1024 * 1024
    if (!force && stats.size > thresholdBytes) {
      return {
        requiresConfirm: true,
        fileSize: stats.size,
        thresholdMB: settings.editMaxFileSizeMB
      }
    }

    // Check if already actively tracked for the same serverId + remotePath
    const existing = [...this.records.values()].find(
      (r) =>
        r.session.serverId === liveSession.info.serverId &&
        r.session.remotePath === normalizedRemote &&
        r.session.status !== 'closed'
    )
    if (existing) {
      if (existing.endpoint !== endpoint(liveSession.info)) throw new Error('服务器或指纹已变更，请先另存旧副本并停止原监听')
      await readCache(existing.session.localPath, existing.canonicalDir)
      existing.session.sessionId = sessionId
      if (existing.paused) this.startWatching(existing)
      const openRes = await this.dialogs.openInEditor({
        orca: this.orca,
        localPath: existing.session.localPath,
        editorMode: settings.editorMode,
        customEditorCommand: settings.customEditorCommand
      })
      existing.session.editorUsed = openRes.editorUsed
      this.emitUpdated(existing)
      return { editSession: { ...existing.session }, warning: openRes.warning }
    }

    // 2. Download to isolated local cache keyed by serverId + hash(remotePath).
    // When using Orca built-in editor with an open local workspace, place cache inside
    // `<workspace>/.orca-ssh-cache` (excluded in .git/info/exclude) so `editor.open`
    // accepts the workspace-relative path natively!
    const pathHash = createHash('sha256').update(normalizedRemote).digest('hex').slice(0, 16)
    const fileName = checkName(basenameRemotePath(normalizedRemote))
    let cacheBase = this.explicitCacheRootDir || this.fallbackCacheRootDir
    if (!this.explicitCacheRootDir && settings.editorMode === 'orca') {
      const ws = await resolveActiveLocalWorkspace(this.orca)
      if (ws?.workspacePath && existsSync(ws.workspacePath)) {
        if (ensureGitInfoExclude(ws.workspacePath)) cacheBase = path.join(ws.workspacePath, '.orca-ssh-cache')
      }
    }
    if (cacheBase === this.fallbackCacheRootDir) await localDirectory(os.homedir(), '.orca-ssh-manager')
    const parent = await localDirectory(cacheBase, liveSession.info.serverId)
    // A previous session may still contain the only copy of unuploaded changes.
    const cacheDir = await mkdtemp(path.join(parent, pathHash + '-'))
    const canonicalDir = await realpath(cacheDir)
    const localPath = path.join(cacheDir, fileName)
    let initialBytes: Buffer
    try {
      await this.sftp.downloadToExactPath(sessionId, normalizedRemote, localPath, stats.size)
      initialBytes = await readCache(localPath, canonicalDir)
      if (initialBytes.subarray(0, 8192).includes(0)) throw new Error('检测到二进制文件，请使用下载功能')
      if (this.disposed || this.ssh.getSession(sessionId) !== liveSession || liveSession.info.status !== 'connected') {
        throw new Error('SSH 会话已断开')
      }
    } catch (err) {
      await rm(cacheDir, { recursive: true, force: true })
      throw new Error(classifySftpError(err, normalizedRemote).message)
    }
    const initialHash = sha256(initialBytes)
    const remoteMode = stats.mode & 0o7777

    // 3. Open in configured local editor (Orca built-in default or external editor)
    const openRes = await this.dialogs.openInEditor({
      orca: this.orca,
      localPath,
      editorMode: settings.editorMode,
      customEditorCommand: settings.customEditorCommand
    })

    const editId = `edit_${randomUUID().slice(0, 8)}`
    const editSession: EditSyncSession = {
      editId,
      sessionId,
      serverId: liveSession.info.serverId,
      serverName: liveSession.info.serverName,
      remotePath: normalizedRemote,
      localPath,
      fileName,
      size: initialBytes.length,
      remoteMode,
      editorUsed: openRes.editorUsed,
      status: 'watching',
      uploadCount: 0,
      openedAt: Date.now(),
      localCopyPreserved: true
    }

    const record: ActiveEditRecord = {
      session: editSession,
      cacheDir,
      canonicalDir,
      endpoint: endpoint(liveSession.info),
      lastUploadedHash: initialHash,
      paused: false,
      force: false,
      pendingReupload: false,
      closed: false
    }

    if (this.disposed || this.ssh.getSession(sessionId) !== liveSession || liveSession.info.status !== 'connected') {
      throw new Error('连接已断开，未启动监听，本地副本保留在 ' + localPath)
    }
    this.records.set(editId, record)
    this.startWatching(record)
    this.emitUpdated(record)

    return { editSession: { ...editSession }, warning: openRes.warning }
  }

  private startWatching(record: ActiveEditRecord): void {
    record.paused = false
    // Watch the PARENT directory so atomic saves (write temp file + rename over target)
    // are always detected without losing the inode handle!
    try {
      record.watcher = watch(record.cacheDir, (_eventType, _filename) => {
        this.scheduleSyncCheck(record)
      })
      record.watcher.on('error', () => {
        this.orca.log('文件监听异常，使用轮询检测本地保存')
      })
    } catch {
      this.orca.log('无法启动文件监听，使用轮询检测本地保存')
    }

    // Light safety polling in case an OS/filesystem drops an fs.watch rename event
    if (this.pollIntervalMs > 0) {
      record.pollTimer = setInterval(() => {
        if (record.closed || record.paused || record.running || record.debounceTimer) return
        void this.checkAndSyncIfChanged(record)
      }, this.pollIntervalMs)
      record.pollTimer.unref?.()
    }
  }

  private scheduleSyncCheck(record: ActiveEditRecord): void {
    if (record.closed || record.paused) return
    if (record.debounceTimer) {
      clearTimeout(record.debounceTimer)
    }
    record.debounceTimer = setTimeout(() => {
      record.debounceTimer = undefined
      void this.checkAndSyncIfChanged(record)
    }, this.debounceMs)
  }

  checkAndSyncIfChanged(record: ActiveEditRecord, forceUpload = false): Promise<EditSyncSession> {
    if (record.closed || record.paused) return Promise.resolve({ ...record.session })
    record.force ||= forceUpload
    if (record.running) {
      record.pendingReupload = true
      return record.running
    }
    record.running = this.drainChanges(record)
    return record.running
  }

  private async drainChanges(record: ActiveEditRecord): Promise<EditSyncSession> {
    try {
      do {
        record.pendingReupload = false
        const force = record.force
        record.force = false
        let content: Buffer
        try {
          content = await readCache(record.session.localPath, record.canonicalDir)
        } catch {
          // An atomic save may briefly remove the old file.
          await new Promise(resolve => setTimeout(resolve, 90))
          try {
            content = await readCache(record.session.localPath, record.canonicalDir)
          } catch {
            if (!record.closed && !record.paused && (force || record.session.lastErrorCode !== 'LOCAL_READ')) {
              this.fail(record, Object.assign(new Error('读取本地副本失败，请检查文件和权限'), { code: 'LOCAL_READ' }))
            }
            continue
          }
        }
        if (record.closed || record.paused) break
        const hash = sha256(content)
        if (!force && (hash === record.failedHash || (!record.failedHash && hash === record.lastUploadedHash))) continue
        if (record.debounceTimer && !force) continue
        await this.uploadRecord(record, content, hash)
      } while (record.pendingReupload && !record.closed && !record.paused)
      return { ...record.session }
    } finally {
      record.running = undefined
    }
  }

  private resolveUploadSessionId(record: ActiveEditRecord): string | null {
    const direct = this.ssh.getSession(record.session.sessionId)
    if (direct && direct.info.status === 'connected' && endpoint(direct.info) === record.endpoint) return direct.info.sessionId
    // If user reconnected under a new session tab for the same server, seamlessly use it!
    const active = this.ssh.findActiveSessionByServerId(record.session.serverId)
    if (active && endpoint(active.info) === record.endpoint) {
      record.session.sessionId = active.info.sessionId
      return active.info.sessionId
    }
    return null
  }

  private async uploadRecord(record: ActiveEditRecord, content: Buffer, contentHash: string): Promise<void> {
    record.session.status = 'uploading'
    record.session.size = content.length
    record.session.lastError = undefined
    record.session.lastErrorCode = undefined
    record.session.lastErrorDetail = undefined
    this.emitUpdated(record)

    try {
      const targetSessionId = this.resolveUploadSessionId(record)
      if (!targetSessionId) {
        const err = new Error('SSH 会话已断开，无法自动回传') as Error & { code?: string }
        err.code = 'DISCONNECTED'
        throw err
      }

      await this.sftp.writeFileBuffer(targetSessionId, record.session.remotePath, content, record.session.remoteMode)

      if (record.closed || record.paused) return
      record.failedHash = undefined
      record.lastUploadedHash = contentHash
      record.session.status = 'synced'
      record.session.lastSyncedAt = Date.now()
      record.session.uploadCount++
      record.session.lastError = undefined
      record.session.lastErrorCode = undefined
      record.session.lastErrorDetail = undefined
      record.session.localCopyPreserved = true
      this.emitUpdated(record)

      const settings = await this.store.getSettings()
      if (settings.notifyOnAutoUpload) {
        await this.notify(
          'SSH 文件已自动同步回服务器',
          `${record.session.fileName} 已上传至 ${record.session.serverName}:${record.session.remotePath}`
        )
      }
    } catch (err) {
      if (record.closed || record.paused) return
      record.failedHash = contentHash
      this.fail(record, err)
    }
  }

  private fail(record: ActiveEditRecord, err: unknown): void {
    const classified = classifySftpUploadError(err, record.session.remotePath)
    const session = record.session
    session.status = classified.isPermissionDenied ? 'permission_denied' : 'error'
    session.lastError = classified.message
    session.lastErrorCode = classified.code
    session.lastErrorDetail = classified.detail
    session.localCopyPreserved = existsSync(session.localPath)
    this.emitUpdated(record)
    this.orca.panels.post('edit.upload.failed', toJson({
      editSession: { ...session }, isPermissionDenied: classified.isPermissionDenied,
      message: classified.message, detail: classified.detail
    }))
    void this.notify(classified.isPermissionDenied ? 'SSH 权限不足，自动上传失败' : 'SSH 文件同步已暂停',
      classified.message + (session.localCopyPreserved ? '（已保留本地副本，可重试上传或另存）' : '（本地文件不存在）'))
  }

  async retryUpload(editId: string): Promise<EditSyncSession> {
    const record = this.records.get(editId)
    if (!record) throw new Error('编辑同步会话不存在')
    if (record.paused) {
      if (!this.resolveUploadSessionId(record)) throw new Error('请先重新连接原服务器，并核对账号与指纹')
      this.startWatching(record)
    }
    return this.checkAndSyncIfChanged(record, true)
  }

  async reopenLocal(editId: string): Promise<{ ok: boolean; editorUsed: string; warning?: string }> {
    const record = this.records.get(editId)
    if (!record) throw new Error('编辑同步会话不存在')
    await readCache(record.session.localPath, record.canonicalDir)
    const settings = await this.store.getSettings()
    const res = await this.dialogs.openInEditor({
      orca: this.orca,
      localPath: record.session.localPath,
      editorMode: settings.editorMode,
      customEditorCommand: settings.customEditorCommand
    })
    record.session.editorUsed = res.editorUsed
    this.emitUpdated(record)
    return { ok: true, editorUsed: res.editorUsed, warning: res.warning }
  }

  async saveLocalCopyTo(editId: string, destDir: string): Promise<string> {
    const record = this.records.get(editId)
    if (!record) throw new Error('编辑同步会话不存在')
    const data = await readCache(record.session.localPath, record.canonicalDir)
    const destPath = path.join(await localDirectory(destDir), record.session.fileName)
    try {
      await writeFile(destPath, data, { flag: 'wx', mode: 0o600 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('已存在同名文件，请选择其他目录')
      throw new Error('另存本地副本失败：' + classifySftpError(err, destPath).message)
    }
    return destPath
  }

  private stopWatching(record: ActiveEditRecord): void {
    record.paused = true
    if (record.debounceTimer) clearTimeout(record.debounceTimer)
    if (record.pollTimer) clearInterval(record.pollTimer)
    record.watcher?.close()
    record.debounceTimer = record.pollTimer = record.watcher = undefined
  }

  pauseSession(sessionId: string): void {
    for (const record of this.records.values()) {
      if (record.session.sessionId !== sessionId || record.paused) continue
      this.stopWatching(record)
      this.fail(record, Object.assign(new Error('SSH 连接已断开'), { code: 'DISCONNECTED' }))
    }
  }

  async closeSession(editId: string, deleteCache = false): Promise<EditSyncSession[]> {
    const record = this.records.get(editId)
    if (!record) return this.listSessions()
    const clean = !record.running && !record.debounceTimer && !record.paused && !record.failedHash
    record.closed = true
    record.session.status = 'closed'
    this.stopWatching(record)
    this.records.delete(editId)
    if (deleteCache && clean) {
      const data = await readCache(record.session.localPath, record.canonicalDir).catch(() => null)
      if (data && sha256(data) === record.lastUploadedHash) await rm(record.session.localPath, { force: true })
    }
    return this.listSessions()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const id of this.records.keys()) await this.closeSession(id)
  }
}
