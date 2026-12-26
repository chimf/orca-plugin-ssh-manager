import assert from 'node:assert/strict'
import type { PluginRequestInput, PluginRequests } from 'orca'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildGroupTree, quickConnectGroups } from '../src/panel/group-tree.ts'
import { rpc } from '../src/panel/rpc.ts'
import { DEFAULT_SETTINGS } from '../src/shared/types.ts'
import { registerWorkerHandlers, type WorkerRuntime } from '../src/worker/handlers.ts'
import { MockSshServer } from './mock-ssh-server.ts'

// Direct worker.request bypasses the HTML frame's strict JSON check. A structured
// clone retains undefined properties, so compare BEFORE the mock can drop them.
function checkJson(value: unknown) {
  assert.deepEqual(structuredClone(value), JSON.parse(JSON.stringify(value)))
}

async function mountPanel(host = mockHost()) {
  let runtime: WorkerRuntime
  const worker = await mountWorker({
    default(orca: OrcaWorkerApi) {
      runtime = registerWorkerHandlers(orca, { sshOptions: { autoAcceptHostKeyInTests: true } })
    },
    async deactivate() { await runtime.dispose() }
  }, { host })
  const calls: string[] = []
  const plugin = {
    async request<K extends keyof PluginRequests>(name: K, input?: PluginRequestInput<K>) {
      if (input !== undefined) checkJson(input)
      calls.push(name)
      const result = await worker.request(name, input)
      checkJson(result)
      return result
    }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { orca: { plugin } } })
  return {
    host, calls,
    async close() {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else Reflect.deleteProperty(globalThis, 'window')
      await worker.deactivate()
    }
  }
}

test('HTML 面板严格 JSON 请求：分组新建、改名、折叠、删除与设置回读', async () => {
  const { host, close } = await mountPanel()
  try {
    const input = { id: undefined, name: '生产', parentId: null, color: '#3b82f6' }
    assert.throws(() => checkJson(input))
    const { group } = await rpc('group.save', input)
    assert.equal(group.parentId, null)
    const child = await rpc('group.save', { ...input, parentId: group.id, name: '子组' })
    const renamed = await rpc('group.save', { id: child.group.id, name: '新名称', parentId: null })
    assert.equal(renamed.group.parentId, null)
    await rpc('group.toggleCollapse', { id: group.id, collapsed: true })
    assert.equal((await rpc('app.bootstrap')).groups[0].collapsed, true)
    const remaining = await rpc('group.delete', { id: group.id, moveServersToGroupId: undefined })
    assert.deepEqual(remaining.groups.map(g => g.name), ['新名称'])
    const settings = { ...DEFAULT_SETTINGS, defaultKeepaliveSec: 0, showHiddenFiles: true }
    await rpc('settings.update', settings)
    assert.deepEqual((await rpc('app.bootstrap')).settings, settings)
    assert.deepEqual(host.refusals, [])
  } finally { await close() }
})

test('严格 JSON 批量折叠 RPC：多级和空分组一次写入，重新打开面板可回读', async () => {
  const host = mockHost()
  let panel = await mountPanel(host)
  try {
    const { group: root } = await rpc('group.save', { name: '生产' })
    const { group: site } = await rpc('group.save', { name: '杭州', parentId: root.id, collapsed: true })
    await rpc('group.save', { name: '数据库', parentId: site.id })
    const { groups } = await rpc('group.save', { name: '空分组' })
    for (const collapsed of [true, false]) {
      const before = host.callsOf('storage.set').length
      panel.calls.length = 0
      const result = await rpc('group.setAllCollapsed', { collapsed })
      assert.deepEqual(panel.calls, ['group.setAllCollapsed'])
      assert.equal(host.callsOf('storage.set').length, before + 1)
      assert.deepEqual(result.groups, groups.map(group => ({ ...group, collapsed })))
      await panel.close()
      panel = await mountPanel(host)
      assert.deepEqual((await rpc('app.bootstrap')).groups, result.groups)
    }
    assert.deepEqual(host.refusals, [])
  } finally { await panel.close() }
})

test('主机树按父级嵌套、逐层计数，筛选保留祖先路径和已保存的折叠状态', async () => {
  const { close } = await mountPanel()
  try {
    const { group: root } = await rpc('group.save', { name: '生产', collapsed: true })
    const { group: site } = await rpc('group.save', { name: '杭州', parentId: root.id })
    const { group: db } = await rpc('group.save', { name: '数据库', parentId: site.id })
    const { group: empty } = await rpc('group.save', { name: '上海', parentId: root.id })
    const groups = [site, empty, db, root]
    const config = { host: 'localhost', username: 'ops', authType: 'agent' as const }
    const { server: leaf } = await rpc('server.save', { ...config, name: '数据库主机', groupId: db.id })
    const { server: direct } = await rpc('server.save', { ...config, name: '堡垒机', groupId: root.id })
    const { server: loose, servers } = await rpc('server.save', { ...config, name: '未分组' })
    const tree = buildGroupTree(groups, servers, false)
    assert.deepEqual(tree.ungrouped, [loose])
    assert.equal(tree.roots[0].count, 2)
    assert.deepEqual(tree.roots[0].servers, [direct])
    assert.deepEqual(tree.roots[0].children.map(n => n.count), [1, 0])
    const result = buildGroupTree(groups, [leaf], true).roots[0]
    assert.equal(result.count, 1)
    assert.equal(result.group.collapsed, true)
    assert.deepEqual(result.children.map(n => n.group.id), [site.id])
    assert.deepEqual(result.children[0].children[0].servers, [leaf])
    assert.deepEqual(buildGroupTree(groups, [], true).roots, [])
  } finally { await close() }
})

test('快速连接按完整分组路径列出直属主机，保留未分组及超过六台的主机', async () => {
  const { close } = await mountPanel()
  try {
    const { group: root } = await rpc('group.save', { name: '生产' })
    const { group: child } = await rpc('group.save', { name: '数据库', parentId: root.id })
    const { groups } = await rpc('group.save', { name: '空组' })
    const { server } = await rpc('server.save', { name: '测试', host: 'localhost', username: 'ops', authType: 'agent' })
    const members = Array.from({ length: 8 }, (_, i) => ({
      ...server, id: String(i), groupId: child.id, favorite: i === 2, lastConnectedAt: i === 7 ? 100 : 0
    }))
    const options = quickConnectGroups(groups, [server, { ...server, id: 'jump', groupId: root.id }, ...members])
    assert.deepEqual(options.map(g => [g.name, g.servers.length]), [
      ['生产', 1], ['生产 / 数据库', 8], ['未分组', 1]
    ])
    assert.deepEqual(options[1].servers.map(s => s.id), ['7', '2', '0', '1', '3', '4', '5', '6'])
    assert.deepEqual(quickConnectGroups(groups, []), [])
  } finally { await close() }
})

test('无需测试即可保存，SSH 认证失败后仍可保存和编辑，留空保留密码、null 清除密码', async () => {
  const { host, calls, close } = await mountPanel()
  const ssh = new MockSshServer({ users: { ops: { password: 'expected' } } })
  try {
    const config = {
      id: undefined, name: '离线配置', groupId: null, host: '127.0.0.1', port: await ssh.start(),
      username: 'ops', authType: 'password' as const, password: undefined, privateKeyPath: undefined,
      privateKeyText: undefined, passphrase: undefined, jumpHostId: null, startupPath: undefined,
      keepaliveIntervalSec: undefined, readyTimeoutSec: undefined
    }
    const first = await rpc('server.save', config)
    assert.equal(first.server.hasPassword, false)
    assert.deepEqual(calls, ['server.save'])
    const failed = { ...config, name: '测试失败', password: 'wrong-password' }
    const testResult = await rpc('server.test', { config: failed }, 120_000)
    assert.equal(testResult.ok, false)
    assert.equal(testResult.errorCode, 'AUTH_FAILED')
    const { server, servers } = await rpc('server.save', failed)
    assert.equal(servers.length, 2)
    assert.deepEqual(calls, ['server.save', 'server.test', 'server.save'])
    const key = 'ssh:pw:' + server.id
    const edited = { ...config, id: server.id, name: '已改名', portForwards: [{
      id: 'p1', type: 'dynamic' as const, name: 'SOCKS', bindHost: '127.0.0.1', bindPort: 1080, targetHost: undefined
    }] }
    await assert.rejects(rpc('server.save', { ...edited, port: 65536 }), /端口/)
    await rpc('server.save', edited)
    assert.equal(host.data().secrets[key], failed.password)
    const boot = await rpc('app.bootstrap')
    assert.equal(boot.servers[1].name, edited.name)
    assert.equal(boot.servers[1].portForwards[0].type, 'dynamic')
    assert.ok(!JSON.stringify([host.data().storage, boot, servers]).includes(failed.password))
    await rpc('server.save', { ...edited, password: null })
    assert.equal(host.data().secrets[key], undefined)
    assert.equal((await rpc('server.delete', { id: server.id })).servers.length, 1)
    assert.deepEqual(host.refusals, [])
  } finally {
    await close()
    await ssh.stop()
  }
})
