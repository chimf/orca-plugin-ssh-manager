import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { toJson } from '../shared/format.ts'
import {
  DEFAULT_SETTINGS,
  type KnownHostEntry,
  type PortForwardConfig,
  type SshGroup,
  type SshPluginSettings,
  type SshServerInput,
  type SshServerProfile
} from '../shared/types.ts'

const KEY_GROUPS = 'ssh.groups.v1'
const KEY_SERVERS = 'ssh.servers.v1'
const KEY_KNOWN_HOSTS = 'ssh.knownHosts.v1'

export function secretKeyPassword(serverId: string): string {
  return `ssh:pw:${serverId}`
}

export function secretKeyPrivateKey(serverId: string): string {
  return `ssh:key:${serverId}`
}

export function secretKeyPassphrase(serverId: string): string {
  return `ssh:pass:${serverId}`
}

export interface ResolvedServerSecrets {
  password?: string
  privateKeyText?: string
  passphrase?: string
}

function publicProfile(profile: SshServerProfile): SshServerProfile {
  const { password, privateKeyText, passphrase, ...safe } = profile as SshServerProfile & ResolvedServerSecrets
  if (safe.privateKeyPath && /[\r\n]|-----BEGIN .*PRIVATE KEY/.test(safe.privateKeyPath)) delete safe.privateKeyPath
  safe.portForwards = (safe.portForwards || []).map(({ id, name, type, bindHost, bindPort, targetHost, targetPort, autoStart }) =>
    ({ id, name, type, bindHost, bindPort, targetHost, targetPort, autoStart }))
  return safe
}

export class PluginStore {
  private writes = Promise.resolve()

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work)
    this.writes = next.then(() => {}, () => {})
    return next
  }

  constructor(private readonly orca: OrcaWorkerApi) {}

  async getSettings(): Promise<SshPluginSettings> {
    try {
      const raw = await this.orca.settings.get()
      return {
        editorMode:
          raw.editorMode === 'orca' ||
          raw.editorMode === 'system' ||
          raw.editorMode === 'vscode' ||
          raw.editorMode === 'cursor' ||
          raw.editorMode === 'custom'
            ? raw.editorMode
            : DEFAULT_SETTINGS.editorMode,
        customEditorCommand:
          typeof raw.customEditorCommand === 'string'
            ? raw.customEditorCommand
            : DEFAULT_SETTINGS.customEditorCommand,
        editMaxFileSizeMB:
          typeof raw.editMaxFileSizeMB === 'number' && raw.editMaxFileSizeMB >= 1
            ? Math.min(500, Math.floor(raw.editMaxFileSizeMB))
            : DEFAULT_SETTINGS.editMaxFileSizeMB,
        defaultDownloadDir:
          typeof raw.defaultDownloadDir === 'string'
            ? raw.defaultDownloadDir
            : DEFAULT_SETTINGS.defaultDownloadDir,
        defaultKeepaliveSec:
          typeof raw.defaultKeepaliveSec === 'number' && raw.defaultKeepaliveSec >= 0
            ? Math.min(600, Math.floor(raw.defaultKeepaliveSec))
            : DEFAULT_SETTINGS.defaultKeepaliveSec,
        defaultTimeoutSec:
          typeof raw.defaultTimeoutSec === 'number' && raw.defaultTimeoutSec >= 3
            ? Math.min(120, Math.floor(raw.defaultTimeoutSec))
            : DEFAULT_SETTINGS.defaultTimeoutSec,
        hostKeyPolicy:
          raw.hostKeyPolicy === 'ask' || raw.hostKeyPolicy === 'accept-new'
            ? raw.hostKeyPolicy
            : DEFAULT_SETTINGS.hostKeyPolicy,
        showHiddenFiles:
          typeof raw.showHiddenFiles === 'boolean' ? raw.showHiddenFiles : DEFAULT_SETTINGS.showHiddenFiles,
        notifyOnAutoUpload:
          typeof raw.notifyOnAutoUpload === 'boolean'
            ? raw.notifyOnAutoUpload
            : DEFAULT_SETTINGS.notifyOnAutoUpload
      }
    } catch {
      return { ...DEFAULT_SETTINGS }
    }
  }

  async updateSettings(patch: Partial<SshPluginSettings>): Promise<SshPluginSettings> {
    const entries = Object.entries(patch) as [keyof SshPluginSettings, unknown][]
    for (const [key, value] of entries) {
      if (value !== undefined) {
        await this.orca.settings.set(key, value as string | number | boolean)
      }
    }
    return this.getSettings()
  }

  async getSecretsProtection(): Promise<'os-keyring' | 'unavailable'> {
    try {
      const res = await this.orca.host.call('secrets.protection')
      return res.status
    } catch {
      return 'unavailable'
    }
  }

  // ---- Groups ----

  async listGroups(): Promise<SshGroup[]> {
    const raw = await this.orca.storage.get(KEY_GROUPS)
    if (!Array.isArray(raw)) return []
    return (raw as unknown as SshGroup[]).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
  }

  private async writeGroups(groups: SshGroup[]): Promise<void> {
    await this.orca.storage.set(KEY_GROUPS, toJson(groups) as unknown as never)
  }

  async saveGroup(input: {
    id?: string
    name: string
    parentId?: string | null
    color?: string
    collapsed?: boolean
  }): Promise<{ group: SshGroup; groups: SshGroup[] }> {
    return this.serialize(async () => {
      const name = input.name.trim()
      if (!name) throw new Error('分组名称不能为空')

      const groups = await this.listGroups()
      const now = Date.now()
      const parentId = input.parentId ?? null

      if (parentId) {
        const parentExists = groups.some((g) => g.id === parentId)
        if (!parentExists) throw new Error('指定的父分组不存在')
      }

      if (input.id) {
        const existing = groups.find((g) => g.id === input.id)
        if (!existing) throw new Error('要更新的分组不存在')

        // Prevent circular parent chains
        if (parentId) {
          let cursor: string | null = parentId
          while (cursor) {
            if (cursor === input.id) throw new Error('不能将分组移动到自身或其子分组下')
            cursor = groups.find((g) => g.id === cursor)?.parentId ?? null
          }
        }

        const updated: SshGroup = {
          ...existing,
          name,
          parentId: input.parentId === undefined ? existing.parentId : parentId,
          color: input.color === undefined ? existing.color : input.color,
          collapsed: input.collapsed === undefined ? existing.collapsed : input.collapsed,
          updatedAt: now
        }
        const next = groups.map((g) => (g.id === updated.id ? updated : g))
        await this.writeGroups(next)
        return { group: updated, groups: next }
      }

      const created: SshGroup = {
        id: `grp_${randomUUID().slice(0, 8)}`,
        name,
        parentId,
        color: input.color || '#3b82f6',
        collapsed: input.collapsed ?? false,
        order: groups.length,
        createdAt: now,
        updatedAt: now
      }
      const next = [...groups, created]
      await this.writeGroups(next)
      return { group: created, groups: next }
    })
  }

  async toggleGroupCollapse(id: string, collapsed: boolean): Promise<SshGroup[]> {
    return this.serialize(async () => {
      const groups = await this.listGroups()
      const next = groups.map((g) => (g.id === id ? { ...g, collapsed } : g))
      await this.writeGroups(next)
      return next
    })
  }

  async setAllGroupsCollapsed(collapsed: boolean): Promise<SshGroup[]> {
    if (typeof collapsed !== 'boolean') throw new Error('分组折叠状态必须为布尔值')
    return this.serialize(async () => {
      const groups = await this.listGroups()
      if (groups.every(g => g.collapsed === collapsed)) return groups
      const next = groups.map(g => ({ ...g, collapsed }))
      await this.writeGroups(next)
      return next
    })
  }

  async deleteGroup(
    id: string,
    moveServersToGroupId?: string | null
  ): Promise<{ groups: SshGroup[]; servers: SshServerProfile[] }> {
    return this.serialize(async () => {
      const groups = await this.listGroups()
      const target = groups.find((g) => g.id === id)
      if (!target) {
        return { groups, servers: await this.listServers() }
      }

      const fallbackParentId = target.parentId ?? null
      const nextGroups = groups
        .filter((g) => g.id !== id)
        .map((g) => (g.parentId === id ? { ...g, parentId: fallbackParentId, updatedAt: Date.now() } : g))

      const servers = await this.listServers()
      const destGroupId =
        moveServersToGroupId !== undefined
          ? moveServersToGroupId === id
            ? null
            : moveServersToGroupId
          : fallbackParentId

      const nextServers = servers.map((s) =>
        s.groupId === id ? { ...s, groupId: destGroupId, updatedAt: Date.now() } : s
      )

      await this.writeGroups(nextGroups)
      await this.writeServers(nextServers)
      return { groups: nextGroups, servers: nextServers }
    })
  }

  // ---- Servers (metadata in storage, credentials STRICTLY in secrets:own) ----

  async listServers(): Promise<SshServerProfile[]> {
    const raw = await this.orca.storage.get(KEY_SERVERS)
    if (!Array.isArray(raw)) return []
    return (raw as unknown as SshServerProfile[]).map(publicProfile)
  }

  async getServer(id: string): Promise<SshServerProfile | undefined> {
    const servers = await this.listServers()
    return servers.find((s) => s.id === id)
  }

  private async writeServers(servers: SshServerProfile[]): Promise<void> {
    const sanitized = servers.map(publicProfile)
    await this.orca.storage.set(KEY_SERVERS, toJson(sanitized) as unknown as never)
  }

  async saveServer(input: SshServerInput): Promise<{ server: SshServerProfile; servers: SshServerProfile[] }> {
    return this.serialize(async () => {
      const name = input.name.trim()
      const host = input.host.trim()
      const username = input.username.trim()
      const port = Number(input.port ?? 22)

      if (!name) throw new Error('服务器名称不能为空')
      if (!host || /[\s\0]/.test(host)) throw new Error('主机地址为空或格式无效')
      if (input.privateKeyPath && /[\r\n]|-----BEGIN .*PRIVATE KEY/.test(input.privateKeyPath)) {
        throw new Error('私钥路径只能填写文件路径，请将密钥内容粘贴到私钥正文栏')
      }
      if (!username) throw new Error('用户名不能为空')
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('端口号必须为 1–65535 之间的整数')
      }

      const servers = await this.listServers()
      const now = Date.now()
      const existing = input.id ? servers.find((s) => s.id === input.id) : undefined
      const id = existing?.id ?? 'srv_' + randomUUID()

      if (input.jumpHostId) {
        if (!servers.some(s => s.id === input.jumpHostId)) throw new Error('指定的跳板机不存在')
        if (input.jumpHostId === id) throw new Error('不能将服务器自身设为跳板机')
        // Detect cycle
        let cursor: string | null | undefined = input.jumpHostId
        const visited = new Set<string>([id])
        while (cursor) {
          if (visited.has(cursor)) throw new Error('跳板机配置存在循环引用')
          if (visited.size >= 5) throw new Error('跳板机级联层级不能超过 5 层')
          visited.add(cursor)
          cursor = servers.find((s) => s.id === cursor)?.jumpHostId
        }
      }

      // Store / delete secrets exclusively in secrets:own
      let hasPassword = existing?.hasPassword ?? false
      if (input.password !== undefined) {
        if (input.password === null || input.password === '') {
          await this.orca.secrets.delete(secretKeyPassword(id))
          hasPassword = false
        } else {
          await this.orca.secrets.set(secretKeyPassword(id), input.password)
          hasPassword = true
        }
      }

      let hasPrivateKeyText = existing?.hasPrivateKeyText ?? false
      if (input.privateKeyText !== undefined) {
        if (input.privateKeyText === null || input.privateKeyText.trim() === '') {
          await this.orca.secrets.delete(secretKeyPrivateKey(id))
          hasPrivateKeyText = false
        } else {
          await this.orca.secrets.set(secretKeyPrivateKey(id), input.privateKeyText)
          hasPrivateKeyText = true
        }
      }

      let hasPassphrase = existing?.hasPassphrase ?? false
      if (input.passphrase !== undefined) {
        if (input.passphrase === null || input.passphrase === '') {
          await this.orca.secrets.delete(secretKeyPassphrase(id))
          hasPassphrase = false
        } else {
          await this.orca.secrets.set(secretKeyPassphrase(id), input.passphrase)
          hasPassphrase = true
        }
      }

      const tags = Array.from(
        new Set((input.tags ?? existing?.tags ?? []).map((t) => t.trim()).filter(Boolean))
      )

      const profile: SshServerProfile = {
        id,
        name,
        groupId: input.groupId !== undefined ? input.groupId : (existing?.groupId ?? null),
        host,
        port,
        username,
        authType: input.authType,
        privateKeyPath: input.privateKeyPath?.trim() || undefined,
        hasPassword,
        hasPrivateKeyText,
        hasPassphrase,
        agentForward: input.agentForward ?? existing?.agentForward ?? false,
        jumpHostId: input.jumpHostId !== undefined ? input.jumpHostId : (existing?.jumpHostId ?? null),
        tags,
        favorite: input.favorite ?? existing?.favorite ?? false,
        color: input.color ?? existing?.color,
        keepaliveIntervalSec:
          input.keepaliveIntervalSec !== undefined ? input.keepaliveIntervalSec : existing?.keepaliveIntervalSec,
        readyTimeoutSec: input.readyTimeoutSec !== undefined ? input.readyTimeoutSec : existing?.readyTimeoutSec,
        startupPath: input.startupPath?.trim() || undefined,
        notes: input.notes !== undefined ? input.notes : existing?.notes,
        portForwards: input.portForwards ?? existing?.portForwards ?? [],
        lastConnectedAt: existing?.lastConnectedAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      }

      const next = existing
        ? servers.map((s) => (s.id === id ? profile : s))
        : [...servers, profile]

      await this.writeServers(next)
      return { server: publicProfile(profile), servers: next.map(publicProfile) }
    })
  }

  async deleteServer(id: string): Promise<SshServerProfile[]> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      if (servers.some(s => s.jumpHostId === id)) throw new Error('仍有主机使用此跳板机，请先修改相应跳板配置')
      const next = servers.filter(s => s.id !== id)

      await this.orca.secrets.delete(secretKeyPassword(id))
      await this.orca.secrets.delete(secretKeyPrivateKey(id))
      await this.orca.secrets.delete(secretKeyPassphrase(id))
      await this.writeServers(next)
      return next
    })
  }

  async moveServerToGroup(serverId: string, groupId: string | null): Promise<SshServerProfile[]> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      const next = servers.map((s) => (s.id === serverId ? { ...s, groupId, updatedAt: Date.now() } : s))
      await this.writeServers(next)
      return next
    })
  }

  async toggleServerFavorite(serverId: string, favorite: boolean): Promise<SshServerProfile[]> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      const next = servers.map((s) => (s.id === serverId ? { ...s, favorite, updatedAt: Date.now() } : s))
      await this.writeServers(next)
      return next
    })
  }

  async duplicateServer(serverId: string): Promise<{ server: SshServerProfile; servers: SshServerProfile[] }> {
    const original = await this.getServer(serverId)
    if (!original) throw new Error('原服务器配置不存在')
    const secrets = await this.getServerSecrets(serverId)
    return this.saveServer({
      name: `${original.name} (副本)`,
      groupId: original.groupId,
      host: original.host,
      port: original.port,
      username: original.username,
      authType: original.authType,
      privateKeyPath: original.privateKeyPath,
      password: secrets.password,
      privateKeyText: secrets.privateKeyText,
      passphrase: secrets.passphrase,
      agentForward: original.agentForward,
      jumpHostId: original.jumpHostId,
      tags: [...original.tags],
      favorite: false,
      color: original.color,
      keepaliveIntervalSec: original.keepaliveIntervalSec,
      readyTimeoutSec: original.readyTimeoutSec,
      startupPath: original.startupPath,
      notes: original.notes,
      portForwards: original.portForwards.map((f) => ({ ...f, id: `pf_${randomUUID().slice(0, 8)}` }))
    })
  }

  async touchServerLastConnected(serverId: string): Promise<void> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      const now = Date.now()
      const next = servers.map((s) => (s.id === serverId ? { ...s, lastConnectedAt: now } : s))
      await this.writeServers(next)
    })
  }

  async upsertPortForwardConfig(serverId: string, config: PortForwardConfig): Promise<SshServerProfile[]> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      const next = servers.map((s) => {
        if (s.id !== serverId) return s
        const exists = s.portForwards.some((f) => f.id === config.id)
        const portForwards = exists
          ? s.portForwards.map((f) => (f.id === config.id ? config : f))
          : [...s.portForwards, config]
        return { ...s, portForwards, updatedAt: Date.now() }
      })
      await this.writeServers(next)
      return next
    })
  }

  async removePortForwardConfig(serverId: string, forwardId: string): Promise<SshServerProfile[]> {
    return this.serialize(async () => {
      const servers = await this.listServers()
      const next = servers.map((s) => {
        if (s.id !== serverId) return s
        return {
          ...s,
          portForwards: s.portForwards.filter((f) => f.id !== forwardId),
          updatedAt: Date.now()
        }
      })
      await this.writeServers(next)
      return next
    })
  }

  async getServerSecrets(serverId: string): Promise<ResolvedServerSecrets> {
    const [password, privateKeyText, passphrase] = await Promise.all([
      this.orca.secrets.get(secretKeyPassword(serverId)),
      this.orca.secrets.get(secretKeyPrivateKey(serverId)),
      this.orca.secrets.get(secretKeyPassphrase(serverId))
    ])
    return {
      password: password ?? undefined,
      privateKeyText: privateKeyText ?? undefined,
      passphrase: passphrase ?? undefined
    }
  }

  // ---- Known Hosts ----

  async listKnownHosts(): Promise<KnownHostEntry[]> {
    const raw = await this.orca.storage.get(KEY_KNOWN_HOSTS)
    if (!Array.isArray(raw)) return []
    return raw as unknown as KnownHostEntry[]
  }

  async getKnownHost(hostPort: string): Promise<KnownHostEntry | undefined> {
    const list = await this.listKnownHosts()
    return list.find((item) => item.hostPort.toLowerCase() === hostPort.toLowerCase())
  }

  async saveKnownHost(entry: KnownHostEntry, previous?: string): Promise<KnownHostEntry[]> {
    return this.serialize(async () => {
      const list = await this.listKnownHosts()
      const current = list.find(item => item.hostPort.toLowerCase() === entry.hostPort.toLowerCase())
      if (current?.fingerprint !== previous && current?.fingerprint !== entry.fingerprint) {
        throw new Error('主机指纹记录已变化，请重新核对')
      }
      const exists = Boolean(current)
      const next = exists
        ? list.map((item) => (item.hostPort.toLowerCase() === entry.hostPort.toLowerCase() ? entry : item))
        : [...list, entry]
      await this.orca.storage.set(KEY_KNOWN_HOSTS, toJson(next) as unknown as never)
      this.orca.panels.post('knownHosts.updated', toJson({ knownHosts: next }))
      return next
    })
  }

  async removeKnownHost(hostPort: string): Promise<KnownHostEntry[]> {
    return this.serialize(async () => {
      const list = await this.listKnownHosts()
      const next = list.filter((item) => item.hostPort !== hostPort)
      await this.orca.storage.set(KEY_KNOWN_HOSTS, toJson(next) as unknown as never)
      this.orca.panels.post('knownHosts.updated', toJson({ knownHosts: next }))
      return next
    })
  }
}
