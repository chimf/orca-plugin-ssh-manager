/**
 * Structured error classification and user-facing Chinese messages for SSH and SFTP operations.
 */

export const SFTP_STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8
} as const

export interface ClassifiedError {
  code: string
  isPermissionDenied: boolean
  message: string
  detail: string
}

function rawErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err)
  if (typeof err === 'string') return err
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message)
  }
  return String(err)
}

function rawErrorCode(err: unknown): string | number | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code: unknown }).code
    if (typeof code === 'string' || typeof code === 'number') return code
  }
  return undefined
}

export function isPermissionDeniedError(err: unknown): boolean {
  const code = rawErrorCode(err)
  if (
    code === SFTP_STATUS.PERMISSION_DENIED ||
    code === '3' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'PERMISSION_DENIED'
  ) {
    return true
  }
  const msg = rawErrorMessage(err)
  return /permission denied|access denied|\beacces\b|\beperm\b|not permitted/i.test(msg)
}

export function classifySftpUploadError(err: unknown, remotePath: string): ClassifiedError {
  const detail = rawErrorMessage(err)
  const code = rawErrorCode(err)

  if (isPermissionDeniedError(err)) {
    return {
      code: 'PERMISSION_DENIED',
      isPermissionDenied: true,
      message: `权限不足，无法上传回 ${remotePath}（服务器拒绝写入，请检查文件权限或登录账号权限）`,
      detail
    }
  }

  if (code === SFTP_STATUS.NO_SUCH_FILE || code === '2' || code === 'ENOENT' || /no such file/i.test(detail)) {
    return {
      code: 'NO_SUCH_FILE',
      isPermissionDenied: false,
      message: `上传失败：远程目录或路径不存在（${remotePath}）`,
      detail
    }
  }

  if (code === 'ENOSPC' || code === 'EDQUOT' || /no space left|disk full|quota exceeded/i.test(detail)) {
    return {
      code: 'NO_SPACE',
      isPermissionDenied: false,
      message: `上传失败：服务器磁盘空间不足，无法写入 ${remotePath}`,
      detail
    }
  }

  if (
    code === 'DISCONNECTED' || code === 'ECONNRESET' || code === 'EPIPE' ||
    code === SFTP_STATUS.CONNECTION_LOST ||
    code === SFTP_STATUS.NO_CONNECTION ||
    /no response from server|not connected|connection lost|session closed|channel closed|disconnected|no active session/i.test(detail)
  ) {
    return {
      code: 'DISCONNECTED',
      isPermissionDenied: false,
      message: `上传失败：SSH 连接已断开，请重连后点击「重试上传」`,
      detail
    }
  }

  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(detail)) {
    return {
      code: 'TIMEOUT',
      isPermissionDenied: false,
      message: `上传失败：传输超时，请检查网络状态后重试`,
      detail
    }
  }

  if (code === 'EROFS' || /read-only file system/i.test(detail)) {
    return {
      code: 'READ_ONLY_FS',
      isPermissionDenied: false,
      message: `上传失败：远程文件系统为只读模式，无法写入 ${remotePath}`,
      detail
    }
  }

  return {
    code: typeof code === 'number' ? `SFTP_${code}` : String(code || 'UPLOAD_FAILED'),
    isPermissionDenied: false,
    message: `上传失败：${detail || 'SFTP 传输发生未知错误'}`,
    detail
  }
}

export function classifySftpError(err: unknown, targetPath?: string): ClassifiedError {
  const detail = rawErrorMessage(err)
  const code = rawErrorCode(err)
  const pathSuffix = targetPath ? `（${targetPath}）` : ''

  if (isPermissionDeniedError(err)) {
    return {
      code: 'PERMISSION_DENIED',
      isPermissionDenied: true,
      message: `权限不足，服务器拒绝访问${pathSuffix}`,
      detail
    }
  }
  if (code === SFTP_STATUS.NO_SUCH_FILE || code === '2' || code === 'ENOENT' || /no such file/i.test(detail)) {
    return {
      code: 'NO_SUCH_FILE',
      isPermissionDenied: false,
      message: `路径不存在${pathSuffix}`,
      detail
    }
  }
  if (code === 'ENOSPC' || code === 'EDQUOT' || /no space left/i.test(detail)) {
    return {
      code: 'NO_SPACE',
      isPermissionDenied: false,
      message: `磁盘空间不足${pathSuffix}`,
      detail
    }
  }
  if (code === 'ETIMEDOUT' || /timed out|timeout/i.test(detail)) {
    return {
      code: 'TIMEOUT',
      isPermissionDenied: false,
      message: `SFTP 操作超时${pathSuffix}`,
      detail
    }
  }
  if (
    code === 'DISCONNECTED' || code === 'ECONNRESET' || code === 'EPIPE' ||
    code === SFTP_STATUS.CONNECTION_LOST ||
    code === SFTP_STATUS.NO_CONNECTION ||
    /no response from server|not connected|connection lost|session closed|disconnected/i.test(detail)
  ) {
    return {
      code: 'DISCONNECTED',
      isPermissionDenied: false,
      message: `SSH 会话已断开，请先重新连接`,
      detail
    }
  }
  return {
    code: typeof code === 'number' ? `SFTP_${code}` : String(code || 'SFTP_ERROR'),
    isPermissionDenied: false,
    message: detail || 'SFTP 操作失败',
    detail
  }
}

export function classifySshConnectError(err: unknown): { code: string; message: string } {
  const detail = rawErrorMessage(err)
  const code = String(rawErrorCode(err) ?? '')
  const level =
    err && typeof err === 'object' && 'level' in err ? String((err as { level: unknown }).level) : ''

  if (code === 'AUTH_TIMEOUT') return { code, message: '等待交互式认证超时，请重新连接并及时提交验证码' }
  if (code === 'AUTH_CANCELLED') return { code, message: '用户取消了交互式认证' }
  if (/host key verification|handshake.*rejected|hostkey|host denied|signature verification failed/i.test(detail)) {
    return { code: 'HOST_KEY_REJECTED', message: '主机密钥指纹校验未通过，请检查是否拒绝或确认超时' }
  }
  if (/cannot parse privatekey|unsupported key format|bad decrypt|passphrase|encrypted private/i.test(detail)) {
    return { code: 'BAD_PRIVATE_KEY', message: '私钥解析失败或 Passphrase 口令错误' }
  }
  if (code === 'ENOENT' && /private key|私钥|id_/i.test(detail)) {
    return { code: 'KEY_NOT_FOUND', message: `本地私钥文件不存在：${detail}` }
  }
  if (level === 'client-authentication' || /all configured authentication methods failed|authentication failed/i.test(detail)) {
    return { code: 'AUTH_FAILED', message: 'SSH 认证失败：请检查用户名、密码、私钥或 SSH Agent 配置' }
  }
  if (code === 'ECONNREFUSED' || /econnrefused/i.test(detail)) {
    return { code: 'CONN_REFUSED', message: '连接被拒绝：目标主机的 SSH 端口未开放或服务未启动' }
  }
  if (code === 'ENOTFOUND' || /enotfound|getaddrinfo/i.test(detail)) {
    return { code: 'HOST_NOT_FOUND', message: '主机名解析失败：无法解析目标域名或地址' }
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || /unreachable/i.test(detail)) {
    return { code: 'HOST_UNREACHABLE', message: '网络不可达：无法路由到目标主机' }
  }
  if (code === 'ETIMEDOUT' || level === 'client-timeout' || /timed out|timeout/i.test(detail)) {
    return { code: 'TIMEOUT', message: '连接超时：目标主机未在限定时间内响应，请检查网络、防火墙或跳板机配置' }
  }
  if (/ssh_auth_sock|agent/i.test(detail)) {
    return { code: 'AGENT_UNAVAILABLE', message: 'SSH Agent 不可用，请检查 SSH_AUTH_SOCK 和已加载的密钥' }
  }
  if (code === 'EACCES' || code === 'EPERM') return { code, message: '连接失败，请检查本地私钥文件或代理访问权限' }
  if (/^未配置有效的主机|^未配置登录密码|^未配置私钥|^私钥必须|^私钥路径|^跳板机配置|^跳板机级联|^配置的跳板机|^连接已取消/.test(detail)) {
    return { code: 'CONFIG_ERROR', message: detail }
  }
  if (/^跳板机/.test(detail)) return { code: 'JUMP_FAILED', message: '跳板机转发失败，请检查目标地址、端口和转发权限' }
  return { code: 'CONNECT_FAILED', message: 'SSH 连接失败，请检查地址、认证方式和服务端配置' }
}
