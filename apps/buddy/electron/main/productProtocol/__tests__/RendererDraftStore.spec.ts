import type { DraftRecoveryRecord } from '../../../../shared/conversation/draftRecovery'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as storageFiles from '../../../../platform/storage/storageFiles'
import { createBuddyUserContent } from '../../../../shared/conversation/buddyUserContent'
import { RendererDraftStore } from '../RendererDraftStore'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'renderer-drafts-'))
  roots.push(root)
  return root
}
function record(targetKey = 'global'): DraftRecoveryRecord {
  return {
    owner: { serviceId: 'service', profileId: 'profile', dataGeneration: 'generation', deviceId: 'desktop' },
    sequence: 1,
    snapshot: {
      targetKey,
      draftId: randomUUID(),
      editorSessionId: randomUUID(),
      editVersion: 1,
      revision: 2,
      confirmedSnapshot: null,
      content: createBuddyUserContent('unsent input'),
      approvalPolicy: 'policy',
      executionProfile: 'workspace_write',
      modelSelection: null,
    },
  }
}

async function seedLegacy(root: string, value: DraftRecoveryRecord, removedAt?: number) {
  const { owner, snapshot: { editorSessionId } } = value
  const hash = createHash('sha256').update(JSON.stringify([owner.serviceId, owner.profileId, owner.dataGeneration, owner.deviceId, editorSessionId])).digest('hex')
  const path = join(root, `${hash}.json`)
  await writeFile(path, JSON.stringify({ owner, editorSessionId, sequence: removedAt ?? value.sequence, record: removedAt === undefined ? value : null }))
  return path
}

describe('rendererDraftStore', () => {
  it('durably restores independent scopes and generations in a fresh store', async () => {
    const root = await directory()
    const store = new RendererDraftStore(root)
    const first = record()
    const second = record()
    second.snapshot.targetKey = 'space:space-1'
    second.owner.dataGeneration = 'previous-generation'
    await Promise.all([store.write(first), store.write(second)])
    expect(await new RendererDraftStore(root).load()).toEqual(expect.arrayContaining([first, second]))
  })

  it('rejects stale writes and preserves the deletion watermark across restarts', async () => {
    const root = await directory()
    const store = new RendererDraftStore(root)
    const first = record()
    const newer = { ...first, sequence: 2, snapshot: { ...first.snapshot, editVersion: 2, content: createBuddyUserContent('newer input') } }
    await store.write(newer)
    await expect(store.write(first)).rejects.toThrow('DRAFT_RECOVERY_STALE_WRITE')
    await store.write(newer)
    await store.remove(first.owner, first.snapshot.editorSessionId, 3)
    const restarted = new RendererDraftStore(root)
    await expect(restarted.write(newer)).rejects.toThrow('DRAFT_RECOVERY_STALE_WRITE')
    expect(await restarted.load()).toEqual([])
  })

  it('indexes legacy entries once per application store and opens only live files for the exact workspace, across owners', async () => {
    const root = await directory()
    const branch = record('conversation:C:B')
    const edit = record('message-edit:C:B:u1')
    const followup = record('message-followup:C:B:a1')
    const oldGeneration = { ...branch, owner: { ...branch.owner, dataGeneration: 'older' } }
    const matches = [branch, edit, followup, oldGeneration]
    const unrelated = [record('message-edit:C:B2:u1'), record('message-followup:C2:B:a1'), record('draft:independent'), record('space:s')]
    const removed = record('message-edit:C:B:u2')
    const paths = await Promise.all(matches.map(value => seedLegacy(root, value)))
    const others = await Promise.all(unrelated.map(value => seedLegacy(root, value)))
    const tombstone = await seedLegacy(root, removed, 5)
    const store = new RendererDraftStore(root)
    const read = vi.spyOn(storageFiles, 'readStorageJson')
    expect(new Set(await store.load('conversation:C:B'))).toEqual(new Set(matches))
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual([...paths, ...others, tombstone].sort())

    read.mockClear()
    expect(new Set(await store.load(edit.snapshot.targetKey))).toEqual(new Set(matches))
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual([...paths].sort())
    read.mockClear()
    expect(await store.load('space:missing')).toEqual([])
    expect(read.mock.calls).toHaveLength(0)
    await expect(store.write(removed)).rejects.toThrow('DRAFT_RECOVERY_STALE_WRITE')
    expect(new Set(await store.load())).toEqual(new Set([...matches, ...unrelated]))
    read.mockClear()
    const restarted = new RendererDraftStore(root)
    expect(new Set(await restarted.load(followup.snapshot.targetKey))).toEqual(new Set(matches))
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual([...paths, ...others, tombstone].sort())
    await writeFile(others[0]!, '{')
    expect(new Set(await restarted.load(followup.snapshot.targetKey))).toEqual(new Set(matches))
    await expect(store.load()).rejects.toThrow()
  })

  it('keeps directory order and publishes no partial workspace index after a late invalid entry', async () => {
    const root = await directory()
    const store = new RendererDraftStore(root)
    const target = 'conversation:C:B'
    const entries = new Map<string, DraftRecoveryRecord>()
    for (let i = 0; i < 11; i++) {
      const value = record(`message-edit:C:B:u${i}`)
      entries.set(await seedLegacy(root, value), value)
    }
    const paths = (await readdir(root)).map(name => join(root, name))
    const last = paths.at(-1)!
    const original = await readFile(last, 'utf8')
    await writeFile(last, '{')
    await expect(store.load(target)).rejects.toThrow()
    await writeFile(last, original)
    const expected = paths.map(path => entries.get(path))
    expect(await store.load(target)).toEqual(expected)
    expect(await store.load('message-followup:C:B:next')).toEqual(expected)
  })

  it('serializes concurrent windows when the same session moves, is removed, and is reused', async () => {
    const root = await directory()
    const store = new RendererDraftStore(root)
    const old = record('draft:task')
    const sibling = record('draft:task')
    const moved = { ...old, sequence: 2, snapshot: { ...old.snapshot, targetKey: 'message-followup:C:B:a1' } }
    expect(await store.load('draft:task')).toEqual([])
    await Promise.all([store.write(old), store.write(sibling)])
    await Promise.all([
      store.write(moved),
      expect(store.write(old)).rejects.toThrow('DRAFT_RECOVERY_STALE_WRITE'),
      expect(store.load('draft:task')).resolves.toEqual([sibling]),
      expect(store.load('conversation:C:B')).resolves.toEqual([moved]),
    ])
    const revived = { ...old, sequence: 4 }
    await Promise.all([
      store.remove(old.owner, old.snapshot.editorSessionId, 3),
      expect(store.load('message-edit:C:B:u1')).resolves.toEqual([]),
      expect(store.write(moved)).rejects.toThrow('DRAFT_RECOVERY_STALE_WRITE'),
      store.write(revived),
    ])
    const read = vi.spyOn(storageFiles, 'readStorageJson')
    expect(await store.load('conversation:C:B')).toEqual([])
    expect(read.mock.calls).toHaveLength(0)
    expect(new Set(await store.load('draft:task'))).toEqual(new Set([sibling, revived]))
    expect(read.mock.calls).toHaveLength(2)
  })

  it('retries after a failed cold scan and rebuilds after an uncertain disk commit', async () => {
    const root = await directory()
    const value = record('space:s')
    const path = await seedLegacy(root, value)
    const original = await readFile(path, 'utf8')
    await writeFile(path, '{')
    const store = new RendererDraftStore(root)
    await expect(store.load('global')).rejects.toThrow()
    await writeFile(path, original)
    expect(await store.load('space:s')).toEqual([value])
    const moved = { ...value, sequence: 2, snapshot: { ...value.snapshot, targetKey: 'global' } }
    const write = storageFiles.writeStorageJson
    vi.spyOn(storageFiles, 'writeStorageJson').mockImplementationOnce(async (...args) => {
      await write(...args)
      throw new Error('directory sync failed')
    })
    await expect(store.write(moved)).rejects.toThrow('directory sync failed')
    expect(await store.load('global')).toEqual([moved])
    await store.write(moved)
    expect(await store.load('space:s')).toEqual([])
  })

  it('leaves malformed or future content intact instead of overwriting the recovery copy', async () => {
    const root = await directory()
    const store = new RendererDraftStore(root)
    const first = record()
    await store.write(first)
    const path = join(root, (await readdir(root))[0]!)
    const original = await readFile(path, 'utf8')
    const future = original.replace('"version":1', '"version":2')
    await writeFile(path, future)
    await expect(store.load()).rejects.toThrow()
    await expect(store.write({ ...first, sequence: 2 })).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(future)
  })
})
