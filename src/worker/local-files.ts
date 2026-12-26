import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import path from 'node:path'

export function checkName(name: string): string {
  if (!name || name === '.' || name === '..' || /[/\\\0\r\n]/.test(name) ||
      /^[a-z]:/i.test(name) || (process.platform === 'win32' &&
        /[:*?"<>|]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name))) {
    throw new Error('拒绝不安全的文件名或路径')
  }
  return name
}

// Only the chosen root is trusted. Never create descendants through a link.
export async function localDirectory(root: string, ...segments: string[]): Promise<string> {
  let dir = path.resolve(root)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('目标目录不能是符号链接')
  for (const segment of segments) {
    dir = path.join(dir, checkName(segment))
    try {
      await mkdir(dir, { mode: 0o700 })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      if (!(await lstat(dir)).isDirectory()) throw new Error('目标路径包含符号链接或非目录')
    }
  }
  return dir
}

export async function readCache(file: string, canonicalDir: string): Promise<Buffer> {
  if (await realpath(path.dirname(file)) !== canonicalDir || !(await lstat(file)).isFile()) {
    throw new Error('缓存路径已更换或包含符号链接，已停止读取')
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1) throw new Error('缓存文件不是独立的普通文件')
    const bytes = await handle.readFile()
    const after = await handle.stat()
    if (st.size !== bytes.length || st.mtimeMs !== after.mtimeMs) throw new Error('文件仍在保存，请稍后重试')
    return bytes
  } finally {
    await handle.close()
  }
}
