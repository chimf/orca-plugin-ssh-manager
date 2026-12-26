import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  basenameRemotePath,
  formatBytes,
  formatOctalMode,
  formatPosixPermissions,
  joinRemotePath,
  normalizeRemotePath,
  parentRemotePath
} from '../src/shared/format.ts'
import { classifySftpUploadError, classifySshConnectError, SFTP_STATUS } from '../src/worker/errors.ts'
import { registerWorkerHandlers, type WorkerRuntime } from '../src/worker/handlers.ts'
import { parseSshConfigText } from '../src/worker/ssh-config-parser.ts'
import { PluginStore } from '../src/worker/store.ts'

function createWorkerPlugin() {
  let rt: WorkerRuntime | null = null
  return {
    default(orca: OrcaWorkerApi) {
      rt = registerWorkerHandlers(orca)
    },
    async deactivate() {
      await rt?.dispose()
    }
  }
}

describe('格式化与错误分类工具', () => {
  test('POSIX 路径与权限格式化正确', () => {
    assert.equal(formatBytes(0), '0 B')
    assert.equal(formatBytes(1536), '1.50 KB')
    assert.equal(formatPosixPermissions(0o100644, 'file'), '-rw-r--r--')
    assert.equal(formatPosixPermissions(0o040755, 'directory'), 'drwxr-xr-x')
    assert.equal(formatOctalMode(0o100750), '0750')
    assert.equal(normalizeRemotePath('/var/log/../www/./html/'), '/var/www/html')
    assert.equal(joinRemotePath('/var/www', 'app/index.ts'), '/var/www/app/index.ts')
    assert.equal(parentRemotePath('/var/www/index.ts'), '/var/www')
    assert.equal(parentRemotePath('/'), '/')
    assert.equal(basenameRemotePath('/etc/nginx/nginx.conf'), 'nginx.conf')
  })

  test('精确识别 SFTP PERMISSION_DENIED 与各类上传/连接错误', () => {
    const permCode = classifySftpUploadError({ code: SFTP_STATUS.PERMISSION_DENIED, message: 'Permission denied' }, '/etc/hosts')
    assert.equal(permCode.isPermissionDenied, true)
    assert.equal(permCode.code, 'PERMISSION_DENIED')
    assert.ok(permCode.message.includes('权限不足，无法上传回 /etc/hosts'))

    const eacces = classifySftpUploadError(Object.assign(new Error('EACCES'), { code: 'EACCES' }), '/root/secret.yml')
    assert.equal(eacces.isPermissionDenied, true)

    const noSpace = classifySftpUploadError(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }), '/data/a.bin')
    assert.equal(noSpace.isPermissionDenied, false)
    assert.equal(noSpace.code, 'NO_SPACE')

    const authErr = classifySshConnectError(new Error('All configured authentication methods failed'))
    assert.equal(authErr.code, 'AUTH_FAILED')
  })
})

describe('分组、主机 CRUD 与加密凭据隔离存储', () => {
  test('全部收起和展开与新增、改名、单组折叠串行执行，空组列表与重复操作不写盘', async () => {
    const host = mockHost()
    let store!: PluginStore
    const worker = await mountWorker({ default(orca: OrcaWorkerApi) { store = new PluginStore(orca) } }, { host })
    try {
      const writes = () => host.callsOf('storage.set').length
      assert.deepEqual(await store.setAllGroupsCollapsed(true), [])
      assert.equal(writes(), 0)
      const { group } = await store.saveGroup({ name: '父组' })
      const [{ group: child }] = await Promise.all([
        store.saveGroup({ name: '子组', parentId: group.id }),
        store.setAllGroupsCollapsed(true),
        store.saveGroup({ id: group.id, name: '已改名' })
      ])
      const folded = await store.listGroups()
      assert.deepEqual(folded.map(g => [g.name, g.collapsed]), [['已改名', true], ['子组', true]])
      assert.equal(folded[1].parentId, group.id)
      const before = writes()
      await store.setAllGroupsCollapsed(true)
      await assert.rejects(() => store.setAllGroupsCollapsed(null as unknown as boolean))
      assert.equal(writes(), before)
      await Promise.all([store.setAllGroupsCollapsed(false), store.toggleGroupCollapse(child.id, true)])
      assert.deepEqual((await store.listGroups()).map(g => g.collapsed), [false, true])
      assert.equal(writes(), before + 2)
    } finally { await worker.deactivate() }
  })

  test('密码、私钥正文、Passphrase 绝不以明文进入 storage，仅存入 secrets:own', async () => {
    const host = mockHost()
    const worker = await mountWorker(createWorkerPlugin(), { host })
    try {
      // Create parent & child groups
      const g1 = await worker.request('group.save', { name: '生产集群', color: '#ef4444' })
      const g2 = await worker.request('group.save', { name: '华东节点', parentId: g1.group.id })
      assert.equal(g2.groups.length, 2)

      // Prevent circular parent assignment
      await assert.rejects(() => worker.request('group.save', { id: g1.group.id, name: '生产集群', parentId: g2.group.id }))

      // Create server with sensitive credentials
      const saved = await worker.request('server.save', {
        name: 'prod-web-01',
        groupId: g2.group.id,
        host: '10.0.1.10',
        port: 2222,
        username: 'deploy',
        authType: 'privateKey',
        password: 'SUPER_SECRET_PASSWORD_999',
        privateKeyText: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_BODY\n-----END OPENSSH PRIVATE KEY-----',
        passphrase: 'MY_KEY_PASSPHRASE_777',
        tags: ['prod', 'web'],
        favorite: true
      })

      assert.equal(saved.server.hasPassword, true)
      assert.equal(saved.server.hasPrivateKeyText, true)
      assert.equal(saved.server.hasPassphrase, true)

      // Verify ZERO plaintext secrets in storage
      const storageDump = JSON.stringify(host.data().storage)
      assert.ok(!storageDump.includes('SUPER_SECRET_PASSWORD_999'), 'storage must not contain password')
      assert.ok(!storageDump.includes('SECRET_KEY_BODY'), 'storage must not contain private key text')
      assert.ok(!storageDump.includes('MY_KEY_PASSPHRASE_777'), 'storage must not contain passphrase')

      // Verify secrets exist in secrets:own
      const secrets = host.data().secrets as Record<string, string | undefined>
      assert.equal(secrets[`ssh:pw:${saved.server.id}`], 'SUPER_SECRET_PASSWORD_999')
      assert.ok(secrets[`ssh:key:${saved.server.id}`]?.includes('SECRET_KEY_BODY'))
      assert.equal(secrets[`ssh:pass:${saved.server.id}`], 'MY_KEY_PASSPHRASE_777')

      // Move group & duplicate
      const moved = await worker.request('server.moveGroup', { serverId: saved.server.id, groupId: g1.group.id })
      assert.equal(moved.servers[0].groupId, g1.group.id)

      const dup = await worker.request('server.duplicate', { serverId: saved.server.id })
      assert.equal(dup.servers.length, 2)
      assert.equal(host.data().secrets[`ssh:pw:${dup.server.id}`], 'SUPER_SECRET_PASSWORD_999')

      // Deleting group moves its servers to parent/null without deleting servers
      const afterDelGrp = await worker.request('group.delete', { id: g1.group.id })
      assert.equal(afterDelGrp.groups.length, 1)
      assert.equal(afterDelGrp.groups[0].parentId, null)
      assert.equal(afterDelGrp.servers.length, 2)
      assert.equal(afterDelGrp.servers[0].groupId, null)

      // Deleting server wipes its secrets
      await worker.request('server.delete', { id: saved.server.id })
      assert.equal(host.data().secrets[`ssh:pw:${saved.server.id}`], undefined)
      assert.equal(host.data().secrets[`ssh:key:${saved.server.id}`], undefined)
      assert.equal(host.data().secrets[`ssh:pass:${saved.server.id}`], undefined)
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('解析与导入 ~/.ssh/config（含通配符默认值、IdentityFile、ProxyJump、LocalForward）', async () => {
    const sampleConfig = `
# Global defaults
Host *
  ServerAliveInterval 30
  ForwardAgent yes

Host bastion
  HostName 203.0.113.10
  Port 2200
  User ops
  IdentityFile ~/.ssh/id_ed25519

Host app-prod
  HostName 10.20.0.5
  User deploy
  ProxyJump bastion
  LocalForward 127.0.0.1:15432 10.20.0.99:5432
`
    const candidates = parseSshConfigText(sampleConfig)
    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].alias, 'bastion')
    assert.equal(candidates[0].host, '203.0.113.10')
    assert.equal(candidates[0].port, 2200)
    assert.equal(candidates[0].username, 'ops')
    assert.equal(candidates[0].identityFile, '~/.ssh/id_ed25519')
    assert.equal(candidates[0].serverAliveInterval, 30)
    assert.equal(candidates[0].forwardAgent, true)

    assert.equal(candidates[1].alias, 'app-prod')
    assert.equal(candidates[1].proxyJump, 'bastion')
    assert.equal(candidates[1].localForwards?.length, 1)
    assert.equal(candidates[1].localForwards?.[0].bindPort, 15432)
    assert.equal(candidates[1].localForwards?.[0].targetPort, 5432)

    // Test worker scan + import with ProxyJump auto-linking
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'orca-ssh-cfg-'))
    const cfgFile = path.join(tmpDir, 'config')
    writeFileSync(cfgFile, sampleConfig, 'utf8')

    const host = mockHost()
    const worker = await mountWorker(createWorkerPlugin(), { host })
    try {
      const scan = await worker.request('sshConfig.scan', { configPath: cfgFile })
      assert.equal(scan.exists, true)
      assert.equal(scan.candidates.length, 2)

      const imported = await worker.request('sshConfig.import', { candidates: scan.candidates })
      assert.equal(imported.importedCount, 2)
      const bastion = imported.servers.find((s) => s.name === 'bastion')
      const appProd = imported.servers.find((s) => s.name === 'app-prod')
      assert.ok(bastion)
      assert.ok(appProd)
      assert.equal(appProd.jumpHostId, bastion.id)
      assert.equal(appProd.portForwards.length, 1)

      // Commands & settings round-trip
      const updatedSettings = await worker.request('settings.update', {
        editorMode: 'vscode',
        editMaxFileSizeMB: 25,
        showHiddenFiles: true
      })
      assert.equal(updatedSettings.editorMode, 'vscode')
      assert.equal(updatedSettings.editMaxFileSizeMB, 25)
      assert.equal(updatedSettings.showHiddenFiles, true)

      const statusMsg = await worker.command('ssh-manager.status')
      assert.ok(typeof statusMsg === 'string' && statusMsg.includes('SSH 管理状态'))
      const discMsg = await worker.command('ssh-manager.disconnectAll')
      assert.ok(typeof discMsg === 'string')

      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
