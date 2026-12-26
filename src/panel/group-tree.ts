import type { SshGroup, SshServerProfile } from '../shared/types.ts'

interface GroupNode {
  group: SshGroup
  children: GroupNode[]
  servers: SshServerProfile[]
  count: number
}

export function buildGroupTree(groups: SshGroup[], servers: SshServerProfile[], filtering: boolean) {
  const nodes = new Map<string, GroupNode>()
  const roots: GroupNode[] = []
  const ungrouped: SshServerProfile[] = []
  for (const group of groups) {
    nodes.set(group.id, { group, children: [], servers: [], count: 0 })
  }
  for (const node of nodes.values()) {
    const parent = nodes.get(node.group.parentId ?? '')
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  for (const server of servers) {
    const parent = nodes.get(server.groupId ?? '')
    if (parent) parent.servers.push(server)
    else ungrouped.push(server)
  }

  function include(node: GroupNode): boolean {
    node.children = node.children.filter(include)
    node.count = node.children.reduce((total, child) => total + child.count, node.servers.length)
    return !filtering || node.count > 0
  }
  return { roots: roots.filter(include), ungrouped }
}

export function quickConnectGroups(groups: SshGroup[], servers: SshServerProfile[]) {
  const { roots, ungrouped } = buildGroupTree(groups, servers, true)
  const options: { id: string; name: string; servers: SshServerProfile[] }[] = []
  function visit(node: GroupNode, prefix: string) {
    const name = prefix + node.group.name
    if (node.servers.length) options.push({ id: node.group.id, name, servers: node.servers })
    for (const child of node.children) visit(child, name + ' / ')
  }
  for (const root of roots) visit(root, '')
  if (ungrouped.length) options.push({ id: '', name: '未分组', servers: ungrouped })
  for (const option of options) {
    option.servers.sort((a, b) =>
      (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0) || Number(b.favorite) - Number(a.favorite)
    )
  }
  return options
}
