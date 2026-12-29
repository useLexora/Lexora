import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { ConnectionNode } from '../connectionGraph'
import { createHash } from 'node:crypto'
import { linuxWorkspaceKey } from '@buddy-shared/spaces/linuxWorkspace'
import { expect, it } from 'vitest'
import { isActionableConnectionNode, nodeTerminalTarget, planNodeNewTask } from '../connectionNodeMenu'

const ssh = { alias: 'home', identity: 'a'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }
const binding = createHash('sha256').update(linuxWorkspaceKey(ssh)).digest('hex')
const sshNode: Extract<ConnectionNode, { kind: 'ssh' }> = {
  id: 'ssh:home',
  kind: 'ssh',
  name: 'home',
  description: 'SSH',
  status: 'active',
  host: { alias: 'home', enabled: true, available: true, binding },
}

const wslNode: Extract<ConnectionNode, { kind: 'wsl' }> = {
  id: 'wsl:dist-1',
  kind: 'wsl',
  name: 'Ubuntu',
  description: 'WSL 2',
  status: 'active',
  distribution: { id: '00000000-0000-4000-8000-000000000001', name: 'Ubuntu' },
}

const localNode: Extract<ConnectionNode, { kind: 'local' }> = {
  id: 'local',
  kind: 'local',
  name: 'Workstation',
  description: 'Local',
  status: 'active',
}

const wsl = { distributionId: wslNode.distribution.id, distributionName: 'Ubuntu', uid: 1000, user: 'dev', home: '/home/dev' }
const now = '2026-01-01T00:00:00Z'

function space(id: string, extra: Partial<LocalSpace>): LocalSpace {
  return {
    id,
    name: `Space ${id}`,
    icon: 'folder',
    iconColor: 'default',
    memoryScope: 'space_only',
    createdAt: now,
    updatedAt: now,
    revokedAt: null,
    activeRunCount: 0,
    primaryDirectory: {
      id: `dir-${id}`,
      spaceId: id,
      root: '/project',
      canonicalRoot: '/project',
      revision: 1,
      accessGrantedAt: now,
      resourcesTrustedAt: now,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    },
    additionalDirectories: [],
    ...extra,
  }
}

it('only marks local, SSH, and WSL nodes as actionable and maps terminal targets', () => {
  expect(isActionableConnectionNode(localNode)).toBe(true)
  expect(isActionableConnectionNode(sshNode)).toBe(true)
  expect(isActionableConnectionNode(wslNode)).toBe(true)
  expect(isActionableConnectionNode({ id: 'runtime', kind: 'runtime', name: 'Runtime', description: '', status: 'active' })).toBe(false)
  expect(isActionableConnectionNode({
    id: 'mobile:1',
    kind: 'mobile',
    name: 'Phone',
    description: '',
    status: 'active',
    tablet: false,
    routeLabels: [],
    device: {
      deviceId: '1',
      name: 'Phone',
      state: 'active',
      grantGeneration: '1',
      createdAt: '2026-01-01T00:00:00Z',
      confirmedAt: '2026-01-01T00:00:00Z',
      lastSeenAt: null,
      expiresAt: '2026-02-01T00:00:00Z',
      absoluteExpiresAt: '2026-03-01T00:00:00Z',
      routes: [],
    },
  })).toBe(false)

  expect(nodeTerminalTarget(localNode)).toEqual({ kind: 'local' })
  expect(nodeTerminalTarget(sshNode)).toEqual({ kind: 'ssh', alias: 'home', binding })
  expect(nodeTerminalTarget(wslNode)).toEqual({ kind: 'wsl', distributionId: wslNode.distribution.id })
})

it('limits SSH choices to the imported machine and user even after a same-alias reimport', async () => {
  const sshA = space('s1', { ssh })
  const sshB = space('s2', { ssh: { ...ssh, name: 'Renamed' } })
  const others = [
    space('other', { ssh: { ...ssh, alias: 'other' } }),
    space('replaced', { ssh: { ...ssh, identity: 'b'.repeat(64) } }),
    space('user', { ssh: { ...ssh, uid: 1001 } }),
    space('deleted', { ssh, revokedAt: now }),
    space('wsl', { wsl }),
  ]
  const target = { kind: 'ssh', id: 'home', name: 'home', binding }
  expect(await planNodeNewTask(localNode, others)).toEqual({ kind: 'open', spaceId: null })
  expect(await planNodeNewTask(sshNode, others)).toEqual({ kind: 'createSpace', target })
  expect(await planNodeNewTask(sshNode, [...others, sshA])).toEqual({ kind: 'open', spaceId: 's1' })
  expect(await planNodeNewTask(sshNode, [sshA, ...others, sshB])).toEqual({ kind: 'chooseSpace', spaces: [sshA, sshB], target })
})

it.each([[sshNode, { ssh }], [wslNode, { wsl }]] as const)('excludes revoked spaces and missing or revoked primary directories for $kind', async (node, workspace) => {
  const active = space('active', workspace)
  const revoked = space('revoked', workspace)
  const invalid = [
    space('deleted', { ...workspace, revokedAt: now }),
    space('missing', { ...workspace, primaryDirectory: null }),
    { ...revoked, primaryDirectory: { ...revoked.primaryDirectory!, revokedAt: now } },
  ]
  expect(await planNodeNewTask(node, invalid)).toMatchObject({ kind: 'createSpace', target: { kind: node.kind } })
  expect(await planNodeNewTask(node, [...invalid, active])).toEqual({ kind: 'open', spaceId: active.id })
})
