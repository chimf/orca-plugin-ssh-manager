export type SshAuthType = 'password' | 'privateKey' | 'agent' | 'keyboardInteractive'

export type EditorMode = 'orca' | 'system' | 'vscode' | 'cursor' | 'custom'

export type HostKeyPolicy = 'ask' | 'accept-new'

export interface SshPluginSettings {
  editorMode: EditorMode
  customEditorCommand: string
  editMaxFileSizeMB: number
  defaultDownloadDir: string
  defaultKeepaliveSec: number
  defaultTimeoutSec: number
  hostKeyPolicy: HostKeyPolicy
  showHiddenFiles: boolean
  notifyOnAutoUpload: boolean
}

export const DEFAULT_SETTINGS: SshPluginSettings = {
  editorMode: 'orca',
  customEditorCommand: '',
  editMaxFileSizeMB: 10,
  defaultDownloadDir: '',
  defaultKeepaliveSec: 15,
  defaultTimeoutSec: 15,
  hostKeyPolicy: 'ask',
  showHiddenFiles: false,
  notifyOnAutoUpload: true
}

export interface SshGroup {
  id: string
  name: string
  parentId: string | null
  color?: string
  collapsed?: boolean
  order: number
  createdAt: number
  updatedAt: number
}

export type PortForwardType = 'local' | 'remote' | 'dynamic'

export interface PortForwardConfig {
  id: string
  name: string
  type: PortForwardType
  bindHost: string
  bindPort: number
  targetHost?: string
  targetPort?: number
  autoStart?: boolean
}

export interface PortForwardRuntime extends PortForwardConfig {
  sessionId: string
  active: boolean
  activeConnections: number
  bytesIn: number
  bytesOut: number
  error?: string
}

/** Stored in orca.storage — NEVER contains plaintext passwords, private key contents, or passphrases. */
export interface SshServerProfile {
  id: string
  name: string
  groupId: string | null
  host: string
  port: number
  username: string
  authType: SshAuthType
  privateKeyPath?: string
  hasPassword?: boolean
  hasPrivateKeyText?: boolean
  hasPassphrase?: boolean
  agentForward?: boolean
  jumpHostId?: string | null
  tags: string[]
  favorite: boolean
  color?: string
  keepaliveIntervalSec?: number
  readyTimeoutSec?: number
  startupPath?: string
  notes?: string
  portForwards: PortForwardConfig[]
  lastConnectedAt?: number
  createdAt: number
  updatedAt: number
}

/** Input accepted when creating or updating a server profile. Secrets are routed to secrets:own only. */
export interface SshServerInput {
  id?: string
  name: string
  groupId?: string | null
  host: string
  port?: number
  username: string
  authType: SshAuthType
  privateKeyPath?: string
  /** undefined = keep existing secret; '' or null = clear secret; non-empty = write to secrets:own */
  password?: string | null
  privateKeyText?: string | null
  passphrase?: string | null
  agentForward?: boolean
  jumpHostId?: string | null
  tags?: string[]
  favorite?: boolean
  color?: string
  keepaliveIntervalSec?: number
  readyTimeoutSec?: number
  startupPath?: string
  notes?: string
  portForwards?: PortForwardConfig[]
}

export interface KnownHostEntry {
  hostPort: string
  fingerprint: string
  algorithm?: string
  firstSeenAt: number
  lastVerifiedAt: number
}

export type SshSessionStatus = 'connecting' | 'connected' | 'disconnected' | 'error'

export interface SshSessionInfo {
  sessionId: string
  serverId: string
  serverName: string
  host: string
  port: number
  username: string
  status: SshSessionStatus
  connectedAt?: number
  disconnectedAt?: number
  error?: string
  cwd: string
  homeDir: string
  fingerprint?: string
  jumpChain?: string[]
}

export interface SshTestResult {
  ok: boolean
  latencyMs: number
  serverBanner?: string
  fingerprint?: string
  error?: string
  errorCode?: string
}

export interface SshAuthPromptPayload {
  promptId: string
  sessionId?: string
  serverId: string
  serverName: string
  name: string
  instructions: string
  prompts: { prompt: string; echo: boolean }[]
}

export interface SshHostKeyPromptPayload {
  promptId: string
  serverId: string
  serverName: string
  host: string
  port: number
  status: 'unknown' | 'changed'
  fingerprint: string
  previousFingerprint?: string
  algorithm?: string
}

export interface SftpEntry {
  name: string
  path: string
  type: 'file' | 'directory' | 'symlink' | 'other'
  linkTargetType?: 'file' | 'directory' | 'other' | 'broken'
  size: number
  mode: number
  permissions: string
  octalMode: string
  uid: number
  gid: number
  owner: string
  group: string
  mtime: number
  atime: number
  isHidden: boolean
}

export interface SftpListResult {
  sessionId: string
  cwd: string
  entries: SftpEntry[]
}

export type TransferStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial_error'
  | 'failed'
  | 'cancelled'

export interface TransferFileError {
  path: string
  reason: string
  code?: string
}

export interface TransferTask {
  transferId: string
  sessionId: string
  serverId: string
  serverName: string
  direction: 'upload' | 'download'
  kind: 'file' | 'folder'
  name: string
  localPath: string
  remotePath: string
  status: TransferStatus
  totalBytes: number
  transferredBytes: number
  totalFiles: number
  completedFiles: number
  failedFiles: TransferFileError[]
  error?: string
  startedAt: number
  finishedAt?: number
}

export type EditSyncStatus =
  | 'watching'
  | 'uploading'
  | 'synced'
  | 'error'
  | 'permission_denied'
  | 'closed'

export interface EditSyncSession {
  editId: string
  sessionId: string
  serverId: string
  serverName: string
  remotePath: string
  localPath: string
  fileName: string
  size: number
  remoteMode: number
  editorUsed: string
  status: EditSyncStatus
  uploadCount: number
  openedAt: number
  lastSyncedAt?: number
  lastError?: string
  lastErrorCode?: string
  lastErrorDetail?: string
  localCopyPreserved: boolean
}

export interface EditOpenResult {
  editSession?: EditSyncSession
  requiresConfirm?: boolean
  fileSize?: number
  thresholdMB?: number
  navigatedDir?: string
  warning?: string
}

export interface SshConfigImportCandidate {
  alias: string
  host: string
  port: number
  username: string
  identityFile?: string
  proxyJump?: string
  forwardAgent?: boolean
  serverAliveInterval?: number
  localForwards?: {
    bindHost: string
    bindPort: number
    targetHost: string
    targetPort: number
  }[]
  alreadyExists: boolean
  existingServerId?: string
}

export interface BootstrapState {
  groups: SshGroup[]
  servers: SshServerProfile[]
  knownHosts: KnownHostEntry[]
  sessions: SshSessionInfo[]
  transfers: TransferTask[]
  editSessions: EditSyncSession[]
  portForwards: PortForwardRuntime[]
  settings: SshPluginSettings
  secretsProtection: 'os-keyring' | 'unavailable'
  platform: string
}
