import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, appendFileSync, lstatSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { EditorMode } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export function expandLocalPath(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (!trimmed) return trimmed
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function defaultDownloadDirectory(configuredDir?: string): string {
  if (configuredDir && configuredDir.trim()) {
    return expandLocalPath(configuredDir)
  }
  return path.join(os.homedir(), 'Downloads', 'ssh-manager')
}

export interface LocalDialogAdapter {
  pickFiles(options?: { multiple?: boolean; title?: string; defaultDir?: string }): Promise<{
    cancelled: boolean
    paths: string[]
    error?: string
  }>
  pickFolder(options?: { title?: string }): Promise<{
    cancelled: boolean
    path?: string
    error?: string
  }>
  openInEditor(options: {
    orca: OrcaWorkerApi
    localPath: string
    editorMode: EditorMode
    customEditorCommand?: string
  }): Promise<{ editorUsed: string; warning?: string }>
}

/** Splits a command template string into argv tokens respecting quotes. */
export function splitCommandLine(cmd: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (quote) throw new Error('自定义编辑器命令中的引号未闭合')
  if (current) args.push(current)
  return args
}

function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore'
      })
      let settled = false
      child.once('error', (err) => {
        if (!settled) {
          settled = true
          reject(err)
        }
      })
      child.once('spawn', () => {
        if (!settled) {
          settled = true
          child.unref()
          resolve()
        }
      })
    } catch (err) {
      reject(err)
    }
  })
}

async function openWithSystemDefault(localPath: string): Promise<string> {
  if (process.platform === 'darwin') {
    await spawnDetached('/usr/bin/open', ['-t', localPath])
    return '系统默认文本编辑器'
  }
  if (process.platform === 'win32') {
    await spawnDetached('notepad.exe', [localPath])
    return '记事本'
  }
  // A remote filename must never select an executable file association.
  for (const editor of ['gnome-text-editor', 'gedit', 'kate', 'mousepad']) {
    try {
      await spawnDetached(editor, [localPath])
      return editor
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  throw new Error('没有找到可用的文本编辑器，请在设置中指定编辑器')
}

export function editorArgs(template: string, localPath: string): string[] {
  const [cmd, ...args] = splitCommandLine(template.trim())
  if (!cmd || cmd.includes('{path}') || /^(?:(?:ba|da|z|k|c|tc)?sh|fish|cmd|powershell|pwsh|wscript|cscript)(?:\.exe)?$/i.test(path.basename(cmd))) {
    throw new Error('请直接填写编辑器程序，不能使用命令解释器或将文件作为程序运行')
  }
  if (args.some(arg => arg.includes('{path}') && arg !== '{path}')) throw new Error('{path} 必须是独立参数')
  return [cmd, ...(args.includes('{path}') ? args.map(arg => arg === '{path}' ? localPath : arg) : [...args, localPath])]
}

async function openWithCustomCommand(template: string, localPath: string): Promise<string> {
  const [cmd, ...args] = editorArgs(template, localPath)
  await spawnDetached(cmd, args)
  return '自定义编辑器 (' + cmd + ')'
}

export async function resolveActiveLocalWorkspace(
  orca: OrcaWorkerApi
): Promise<{ workspaceId: string; workspacePath: string } | null> {
  try {
    let focusedId: string | undefined
    try {
      const ctx = await orca.host.call('workspace.readContext')
      focusedId = ctx?.workspaceId
    } catch {
      // ignore
    }
    const listed = await orca.host.call('workspace.list')
    const localWorkspaces = listed.workspaces.filter((w) => !w.hostId || w.hostId === 'local')
    const chosen = localWorkspaces.find(w => w.id === focusedId)
    if (!chosen || !chosen.path) return null
    return { workspaceId: chosen.id, workspacePath: chosen.path }
  } catch {
    return null
  }
}

/** Ensures `.orca-ssh-cache/` is excluded in `.git/info/exclude` without touching tracked `.gitignore`. */
export function ensureGitInfoExclude(workspacePath: string): boolean {
  try {
    const gitPath = path.join(workspacePath, '.git')
    if (!existsSync(gitPath)) return true
    let gitDir = gitPath
    if (lstatSync(gitPath).isFile()) {
      const match = readFileSync(gitPath, 'utf8').trim().match(/^gitdir:\s*(.+)$/i)
      if (!match) return false
      const worktree = path.resolve(workspacePath, match[1].trim())
      const backlink = readFileSync(path.join(worktree, 'gitdir'), 'utf8').trim()
      if (realpathSync(path.resolve(worktree, backlink)) !== realpathSync(gitPath)) return false
      gitDir = path.resolve(worktree, readFileSync(path.join(worktree, 'commondir'), 'utf8').trim())
      if (path.dirname(worktree) !== path.join(gitDir, 'worktrees')) return false
    }
    if (!lstatSync(gitDir).isDirectory() || !lstatSync(path.join(gitDir, 'info')).isDirectory()) return false
    const file = path.join(gitDir, 'info', 'exclude')
    const entry = '.orca-ssh-cache/'
    if (existsSync(file)) {
      const st = lstatSync(file)
      if (!st.isFile() || st.nlink !== 1) return false
      if (readFileSync(file, 'utf8').split(/\r?\n/).some(line => line.trim() === entry)) return true
    }
    appendFileSync(file, '\n' + entry + '\n', { flag: existsSync(file) ? 'a' : 'ax' })
    return true
  } catch {
    return false
  }
}

async function tryOpenInOrcaEditor(orca: OrcaWorkerApi, localPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const ws = await resolveActiveLocalWorkspace(orca)
    if (!ws) {
      return { ok: false, error: '当前没有打开的本地 Orca 工作区' }
    }
    const resolvedWs = path.resolve(ws.workspacePath)
    const resolvedFile = path.resolve(localPath)
    const rel = path.relative(resolvedWs, resolvedFile)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, error: '缓存文件位于工作区外部' }
    }
    const posixRel = rel.split(path.sep).join('/')
    await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: posixRel })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export const defaultLocalDialogAdapter: LocalDialogAdapter = {
  async pickFiles(options = {}) {
    const multiple = options.multiple ?? true
    const title = options.title ?? (multiple ? '选择要上传的文件' : '选择文件')
    try {
      if (process.platform === 'darwin') {
        const defaultLoc = options.defaultDir ? ' default location (POSIX file (item 2 of argv))' : ''
        const multiClause = multiple ? ' with multiple selections allowed' : ''
        const script = [
          'on run argv',
          'set chosen to choose file with prompt (item 1 of argv)' + defaultLoc + multiClause,
          multiple
            ? 'set outList to {}\nrepeat with f in chosen\nset end of outList to POSIX path of f\nend repeat\nset AppleScript\'s text item delimiters to linefeed\nreturn outList as text'
            : 'return POSIX path of chosen',
          'end run'
        ].join('\n')
        const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script, '--', title, options.defaultDir || ''])
        const paths = stdout
          .split(/\r?\n/)
          .filter(Boolean)
        return { cancelled: paths.length === 0, paths }
      }

      if (process.platform === 'linux') {
        const args = ['--file-selection', `--title=${title}`, '--separator=\n']
        if (multiple) args.push('--multiple')
        if (options.defaultDir) args.push(`--filename=${options.defaultDir}/`)
        const { stdout } = await execFileAsync('zenity', args)
        const paths = stdout
          .split(/\r?\n/)
          .filter(Boolean)
        return { cancelled: paths.length === 0, paths }
      }

      if (process.platform === 'win32') {
        const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = $env:ORCA_PICK_TITLE
$dlg.Multiselect = ${multiple ? '$true' : '$false'}
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.FileNames -join "\`n"
}
`
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { env: { ...process.env, ORCA_PICK_TITLE: title } })
        const paths = stdout
          .split(/\r?\n/)
          .filter(Boolean)
        return { cancelled: paths.length === 0, paths }
      }

      return { cancelled: true, paths: [], error: '当前系统不支持原生文件选择框' }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/user canceled|cancelled|-128/i.test(msg)) {
        return { cancelled: true, paths: [] }
      }
      return { cancelled: true, paths: [], error: msg }
    }
  },

  async pickFolder(options = {}) {
    const title = options.title ?? '选择文件夹'
    try {
      if (process.platform === 'darwin') {
        const script = 'on run argv\nreturn POSIX path of (choose folder with prompt (item 1 of argv))\nend run'
        const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script, '--', title])
        const folder = stdout.replace(/\r?\n$/, '').replace(/(.+)\/$/, '$1')
        return { cancelled: !folder, path: folder || undefined }
      }

      if (process.platform === 'linux') {
        const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', `--title=${title}`])
        const folder = stdout.replace(/\r?\n$/, '')
        return { cancelled: !folder, path: folder || undefined }
      }

      if (process.platform === 'win32') {
        const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = $env:ORCA_PICK_TITLE
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.SelectedPath
}
`
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { env: { ...process.env, ORCA_PICK_TITLE: title } })
        const folder = stdout.replace(/\r?\n$/, '')
        return { cancelled: !folder, path: folder || undefined }
      }

      return { cancelled: true, error: '当前系统不支持原生文件夹选择框' }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/user canceled|cancelled|-128/i.test(msg)) {
        return { cancelled: true }
      }
      return { cancelled: true, error: msg }
    }
  },

  async openInEditor({ orca, localPath, editorMode, customEditorCommand }) {
    if (editorMode === 'orca') {
      const orcaRes = await tryOpenInOrcaEditor(orca, localPath)
      if (orcaRes.ok) {
        return { editorUsed: 'Orca 内置编辑器' }
      }
      // Graceful fallback to custom or system editor when Orca cannot open an external cache path
      try {
        const used = await openWithSystemDefault(localPath)
        return {
          editorUsed: used,
          warning: `Orca 内置编辑器无法直接打开缓存文件（${orcaRes.error || '未知原因'}），已自动改用${used}打开，保存后仍会自动上传回服务器`
        }
      } catch (fallbackErr) {
        throw new Error(
          `无法打开本地编辑器（Orca: ${orcaRes.error}; 回退失败: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}）`
        )
      }
    }

    if (editorMode === 'vscode') {
      await spawnDetached('code', [localPath])
      return { editorUsed: 'VS Code (code)' }
    }
    if (editorMode === 'cursor') {
      await spawnDetached('cursor', [localPath])
      return { editorUsed: 'Cursor (cursor)' }
    }
    if (editorMode === 'custom') {
      if (!customEditorCommand?.trim()) {
        const used = await openWithSystemDefault(localPath)
        return { editorUsed: used, warning: '未配置自定义编辑器命令，已使用系统默认编辑器打开' }
      }
      const editorUsed = await openWithCustomCommand(customEditorCommand, localPath)
      return { editorUsed }
    }
    const editorUsed = await openWithSystemDefault(localPath)
    return { editorUsed }
  }
}
