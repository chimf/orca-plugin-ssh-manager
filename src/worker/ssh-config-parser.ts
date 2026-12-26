import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SshConfigImportCandidate, SshServerProfile } from '../shared/types.ts'

interface RawBlock {
  patterns: string[]
  options: Record<string, string[]>
}

function expandHome(filePath: string): string {
  if (filePath === '~') return os.homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2))
  }
  return filePath
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

function matchesHostPatterns(alias: string, patterns: string[]): boolean {
  let matched = false
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      if (wildcardToRegex(pat.slice(1)).test(alias)) {
        return false
      }
    } else if (wildcardToRegex(pat).test(alias)) {
      matched = true
    }
  }
  return matched
}

function splitTokens(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ' ' || ch === '\t') {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else if (ch === '#') {
      break
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return tokens
}

function parseKeyValue(line: string): [string, string] | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  // Handle "Key=Value" or "Key Value"
  const eqIdx = trimmed.indexOf('=')
  const wsMatch = trimmed.match(/[\s\t]/)
  const wsIdx = wsMatch?.index ?? -1

  let key: string
  let rawVal: string
  if (eqIdx !== -1 && (wsIdx === -1 || eqIdx < wsIdx)) {
    key = trimmed.slice(0, eqIdx).trim()
    rawVal = trimmed.slice(eqIdx + 1).trim()
  } else if (wsIdx !== -1) {
    key = trimmed.slice(0, wsIdx).trim()
    rawVal = trimmed.slice(wsIdx + 1).trim().replace(/^=\s*/, '')
  } else {
    return null
  }
  // Strip trailing comments outside quotes
  let val = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < rawVal.length; i++) {
    const ch = rawVal[i]
    if (ch === '\\' && /[\s"'#\\]/.test(rawVal[i + 1] || '')) {
      val += rawVal[++i]
    } else if (quote) {
      if (ch === quote) quote = null
      else val += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      break
    } else {
      val += ch
    }
  }
  return [key.toLowerCase(), val.trim()]
}

function parseLocalForward(spec: string): {
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
} | null {
  const parts = splitTokens(spec)
  if (parts.length < 2) return null
  const bindPart = parts[0]
  const targetPart = parts[1]

  let bindHost = '127.0.0.1'
  let bindPort: number
  if (bindPart.includes(':')) {
    const idx = bindPart.lastIndexOf(':')
    bindHost = bindPart.slice(0, idx).replace(/^\[|\]$/g, '') || '127.0.0.1'
    bindPort = Number(bindPart.slice(idx + 1))
  } else {
    bindPort = Number(bindPart)
  }

  const targetIdx = targetPart.lastIndexOf(':')
  if (targetIdx === -1) return null
  const targetHost = targetPart.slice(0, targetIdx).replace(/^\[|\]$/g, '')
  const targetPort = Number(targetPart.slice(targetIdx + 1))
  if (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535) return null
  if (!targetHost || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) return null
  return { bindHost, bindPort, targetHost, targetPort }
}

/**
 * Parses OpenSSH client config text into concrete import candidates.
 * Applies matching wildcard Host blocks (such as `Host *`) as defaults per OpenSSH precedence (first match wins).
 */
export function parseSshConfigText(
  content: string,
  existingServers: SshServerProfile[] = [],
  defaultUsername = os.userInfo().username || 'root'
): SshConfigImportCandidate[] {
  let current: RawBlock | null = { patterns: ['*'], options: Object.create(null) }
  const blocks: RawBlock[] = [current]

  for (const rawLine of content.split(/\r?\n/)) {
    const kv = parseKeyValue(rawLine)
    if (!kv) continue
    const [key, value] = kv
    if (!value) continue

    if (key === 'host') {
      const patterns = splitTokens(value)
      if (patterns.length > 0) {
        current = { patterns, options: Object.create(null) }
        blocks.push(current)
      }
      continue
    }

    if (key === 'match') {
      // Stop applying subsequent options to the previous Host block
      current = null
      continue
    }

    if (!current) continue
    if (!current.options[key]) current.options[key] = []
    current.options[key].push(value)
  }

  // Collect unique concrete host aliases (no wildcards or negations)
  const concreteAliases: string[] = []
  const seenAliases = new Set<string>()
  for (const block of blocks) {
    for (const pat of block.patterns) {
      if (pat.startsWith('!') || pat.includes('*') || pat.includes('?')) continue
      if (!seenAliases.has(pat.toLowerCase()) && matchesHostPatterns(pat, block.patterns)) {
        seenAliases.add(pat.toLowerCase())
        concreteAliases.push(pat)
      }
    }
  }

  const candidates: SshConfigImportCandidate[] = []

  for (const alias of concreteAliases) {
    const merged: Record<string, string[]> = Object.create(null)
    for (const block of blocks) {
      if (!matchesHostPatterns(alias, block.patterns)) continue
      for (const [k, vals] of Object.entries(block.options)) {
        if (!merged[k]) {
          merged[k] = [...vals]
        } else if (k === 'localforward' || k === 'identityfile') {
          merged[k].push(...vals)
        }
      }
    }

    const rawHostName = merged.hostname?.[0] || alias
    const host = rawHostName.replace(/%h/g, alias)
    const portNum = Number(merged.port?.[0] ?? 22)
    const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 22
    const username = merged.user?.[0] || defaultUsername
    const rawIdentity = merged.identityfile?.[0]
    const identityFile = rawIdentity && rawIdentity.toLowerCase() !== 'none'
      ? rawIdentity.replace(/%r/g, username).replace(/%h/g, host).replace(/%p/g, String(port))
      : undefined
    const proxyJump = merged.proxyjump?.[0] && merged.proxyjump[0].toLowerCase() !== 'none' ? merged.proxyjump[0] : undefined
    const forwardAgent = merged.forwardagent?.[0]?.toLowerCase() === 'yes'
    const keepaliveNum = merged.serveraliveinterval?.[0] ? Number(merged.serveraliveinterval[0]) : undefined
    const serverAliveInterval =
      keepaliveNum !== undefined && Number.isFinite(keepaliveNum) && keepaliveNum >= 0 ? Math.floor(keepaliveNum) : undefined

    const localForwards = (merged.localforward ?? [])
      .map(parseLocalForward)
      .filter((f): f is NonNullable<typeof f> => f !== null)

    const existing = existingServers.find(
      (s) =>
        (s.name.toLowerCase() === alias.toLowerCase() && s.host.toLowerCase() === host.toLowerCase()) ||
        (s.host.toLowerCase() === host.toLowerCase() && s.port === port && s.username === username)
    )

    candidates.push({
      alias,
      host,
      port,
      username,
      identityFile,
      proxyJump,
      forwardAgent: forwardAgent || undefined,
      serverAliveInterval,
      localForwards: localForwards.length > 0 ? localForwards : undefined,
      alreadyExists: Boolean(existing),
      existingServerId: existing?.id
    })
  }

  return candidates
}

export function scanLocalSshConfig(
  customPath?: string,
  existingServers: SshServerProfile[] = []
): { configPath: string; exists: boolean; candidates: SshConfigImportCandidate[] } {
  const configPath = customPath ? expandHome(customPath) : path.join(os.homedir(), '.ssh', 'config')
  if (!existsSync(configPath)) {
    return { configPath, exists: false, candidates: [] }
  }
  const content = readFileSync(configPath, 'utf8')
  return {
    configPath,
    exists: true,
    candidates: parseSshConfigText(content, existingServers)
  }
}
