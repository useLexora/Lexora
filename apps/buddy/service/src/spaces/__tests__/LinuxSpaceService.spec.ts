import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { CreateSpaceInput } from '../SpaceService'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { spaceSchema, spacesRequestSchemas, spacesRpc } from '../../../../shared/spaces/spaceApi'
import { openBuddyDatabase, openBuddySqliteDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { SpaceDirectoryError, SpaceService } from '../SpaceService'

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({
  inspectLinuxDirectory: async (workspace: LinuxWorkspace, path: string) => ({ workspace, path: path === '/alias' ? '/other' : path }),
}))

const ssh = { alias: 'worker', identity: 'b'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }
const wsl = { distributionId: '4b15bbcb-76fe-4c80-883e-82d39658b854', distributionName: 'Example', uid: 1000, user: 'dev', home: '/home/dev' }
const selection = { name: 'Project', memoryScope: 'space_only' as const, primaryDirectory: { id: null, root: ssh.home } }
const input: CreateSpaceInput = { ...selection, primaryDirectorySelectionVerified: true, ssh }

function fixture() {
  const database = openBuddySqliteDatabase({ databasePath: ':memory:' })
  onTestFinished(() => database.close())
  const spaces = createSpaceRepository(database)
  const runtime = {
    enabled: true,
    duringSearch: async () => {},
    async authorize() {
      if (!this.enabled)
        throw new Error('SSH_DISABLED')
    },
    async search(workspace: LinuxWorkspace, root: string, start: string) {
      await this.duringSearch()
      const target = 'alias' in workspace ? workspace.alias : workspace.distributionName
      return [posix.join(start, `${target}.txt`), `${root}/../outside`, '/outside', `${ssh.home}/.ssh/config`]
        .map(path => ({ path, name: posix.basename(path), kind: 'file' as const }))
    },
  }
  return { database, spaces, service: new SpaceService(spaces, undefined, runtime), runtime }
}

describe('workspace isolation on Linux targets', () => {
  it('validates exclusive targets through both request layers and permits a restored space without active grants', async () => {
    const { service } = fixture()
    const created = await service.create(input)
    const spaceId = created.id
    expect(spacesRequestSchemas.spaceCreate.parse({ ...selection, ssh }).ssh).toEqual(ssh)
    expect(spacesRpc.update.input.parse({ ...input, spaceId }).ssh).toEqual(ssh)
    expect(spacesRequestSchemas.spaceUpdate.safeParse({ ...selection, spaceId, wsl, ssh }).success).toBe(false)
    expect(spacesRpc.create.input.safeParse({ ...input, wsl }).success).toBe(false)
    expect(spacesRpc.update.input.safeParse({ ...input, spaceId, primaryDirectory: null }).success).toBe(false)
    expect(spaceSchema.safeParse({ ...created, wsl }).success).toBe(false)
    expect(spaceSchema.parse({ ...created, primaryDirectory: null }).ssh).toEqual(ssh)
    await expect(service.create({ ...input, wsl })).rejects.toBeInstanceOf(SpaceDirectoryError)
    await expect(service.create({ ...input, primaryDirectory: null })).rejects.toBeInstanceOf(SpaceDirectoryError)
    expect(service.list()).toEqual([created])
  })

  it('keeps bindings on one target and refuses a changed alias, identity, account, HOME, kind or missing target', async () => {
    const { service, spaces, database } = fixture()
    const created = await service.create(input)
    const update = { ...input, name: 'Renamed', spaceId: created.id, primaryDirectory: created.primaryDirectory!, primaryDirectorySelectionVerified: false }
    for (const change of [{ alias: 'other' }, { identity: 'c'.repeat(64) }, { uid: 1001 }, { home: '/other' }, { user: 'other' }])
      await expect(service.update({ ...update, ssh: { ...ssh, ...change } })).rejects.toBeInstanceOf(SpaceDirectoryError)
    await expect(service.update({ ...update, ssh: undefined })).rejects.toBeInstanceOf(SpaceDirectoryError)
    await expect(service.update({ ...update, ssh: undefined, wsl })).rejects.toBeInstanceOf(SpaceDirectoryError)
    await expect(service.update({ ...update, primaryDirectory: { id: created.primaryDirectory!.id, root: '/other' } })).rejects.toBeInstanceOf(SpaceDirectoryError)
    const event = { id: randomUUID(), createdAt: created.createdAt, eventType: 'space.config.updated' as const, spaceId: created.id, payload: {} }
    expect(() => spaces.update({ ...created, ssh: undefined, event })).toThrow('workspace identity changed')
    expect(() => database.prepare('UPDATE spaces SET ssh_workspace = NULL WHERE id = ?').run(created.id)).toThrow('SPACE_WORKSPACE_IMMUTABLE')
    expect(spaces.findById(created.id)).toEqual(created)
    await expect(service.update(update)).resolves.toMatchObject({ name: 'Renamed', ssh, primaryDirectory: created.primaryDirectory })
  })

  it('uses only verified remote grants and suppresses private, stale or out-of-tree search results', async () => {
    const { service, runtime } = fixture()
    const created = await service.create(input)
    const other = await service.create({ ...input, ssh: { ...ssh, alias: 'other', identity: 'c'.repeat(64) } })
    const update = { ...input, spaceId: created.id, primaryDirectory: created.primaryDirectory!, additionalDirectoryChanges: { add: ['/extra'], remove: [] } }
    await expect(service.update(update)).rejects.toBeInstanceOf(SpaceDirectoryError)
    const extra = await service.update({ ...update, additionalDirectorySelectionsVerified: true })
    const id = extra.additionalDirectories[0]!.id
    await expect(service.searchFiles(created.id, '')).resolves.toEqual([expect.objectContaining({ directoryId: created.primaryDirectory!.id, path: '/home/dev/worker.txt' })])
    await expect(service.searchFiles(other.id, '')).resolves.toEqual([expect.objectContaining({ directoryId: other.primaryDirectory!.id, path: '/home/dev/other.txt' })])
    await expect(service.searchFiles(created.id, '/extra/')).resolves.toEqual([expect.objectContaining({ directoryId: id, path: '/extra/worker.txt' })])
    await expect(service.searchFiles(other.id, '/extra/')).resolves.toEqual([])
    await expect(service.searchFiles(created.id, '.ssh/')).resolves.toEqual([])
    await expect(service.update({ ...update, additionalDirectorySelectionsVerified: true, additionalDirectoryChanges: { add: ['/alias'], remove: [] } })).rejects.toThrow()
    runtime.duringSearch = async () => {
      await service.update({ ...update, additionalDirectoryChanges: { add: [], remove: [id] } })
    }
    await expect(service.searchFiles(created.id, '/extra/')).rejects.toBeInstanceOf(SpaceDirectoryError)
    await expect(service.searchFiles(created.id, '/extra/')).resolves.toEqual([])
  })

  it('stops before host directory access when disabled or missing the SSH runtime', async () => {
    const { service, spaces, runtime } = fixture()
    const created = await service.create(input)
    const root = join(tmpdir(), `lexora-no-local-grant-${randomUUID()}`)
    runtime.duringSearch = async () => {
      runtime.enabled = false
    }
    await expect(service.searchFiles(created.id, '')).rejects.toThrow('SSH_DISABLED')
    for (const unavailable of [service, new SpaceService(spaces)]) {
      await expect(unavailable.create(input)).rejects.toThrow()
      await expect(unavailable.update({ ...input, primaryDirectory: created.primaryDirectory!, spaceId: created.id, name: 'Changed' })).rejects.toThrow()
      await expect(unavailable.searchFiles(created.id, '')).rejects.toThrow()
      await expect(unavailable.grantAdditionalDirectory({ spaceId: created.id, root })).rejects.toBeInstanceOf(SpaceDirectoryError)
      expect(unavailable.list()).toEqual([created])
    }
    expect(existsSync(root)).toBe(false)
  })

  it('does not silently store a remote target as local in a legacy database', async () => {
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    onTestFinished(() => database.close())
    const { runtime } = fixture()
    const service = new SpaceService(createSpaceRepository(database), undefined, runtime)
    await expect(service.create(input)).rejects.toThrow()
    expect(service.list()).toEqual([])
    await expect(service.create({ ...input, ssh: undefined, primaryDirectory: null })).resolves.toMatchObject({ name: input.name })
  })
})
