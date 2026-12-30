import type { SpaceFilesChange } from '@buddy-shared/spaces/spaceFileApi'
import type { TextDocument, WorkingCopyProvider } from '@/workbench/services/WorkingCopyService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, shallowRef } from 'vue'
import { fileResourceId } from '@/workbench/common/workbench'
import { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import { watchWorkingCopyFileChanges } from '../workingCopyFileChanges'

const cleanups: Array<() => Promise<void>> = []
beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
})

function file(path: string, revision = 1) {
  const data = { spaceId: 'space', directoryId: 'dir', revision, path }
  return { scheme: 'file', id: fileResourceId(data), data }
}
const base = { text: 'base', etag: 'v1' }
const disk = { text: 'external', etag: 'v2' }
async function fixture() {
  const read = vi.fn<WorkingCopyProvider['read']>().mockResolvedValue(base)
  const save = vi.fn<WorkingCopyProvider['save']>()
  const copies = new WorkingCopyService({ read, save })
  const visible = new Set<string>()
  const source = file('src/note.txt')
  const background = file('src/pending.txt')
  const sibling = file('src-extra/note.txt')
  const other = file('src/note.txt', 2)
  for (const resource of [source, background, sibling, other]) {
    await copies.open(resource)
    if (resource !== background)
      visible.add(resource.id)
  }
  read.mockClear().mockResolvedValue(disk)
  const listeners = new Set<(event: SpaceFilesChange) => void>()
  const ready = shallowRef(true)
  const gate = shallowRef(true)
  const changes = watchWorkingCopyFileChanges({
    copies,
    ready,
    canReconcile: resource => resource.data.revision !== 2 || gate.value,
    visibleFileIds: () => visible,
    spaces: { onFilesChanged: (listen) => {
      listeners.add(listen)
      return () => listeners.delete(listen)
    } },
    onError: (error) => { throw error },
  })
  const emit = (event: Partial<SpaceFilesChange>) => {
    for (const listener of listeners)
      listener({ kind: 'changed', spaceId: 'space', directoryId: 'dir', directoryRevision: 1, revision: 1, operationId: '', ...event })
  }
  cleanups.push(async () => {
    changes.dispose()
    await copies.dispose()
  })
  return { source, background, sibling, other, read, save, copies, changes, emit, listeners, visible, gate, ready }
}

describe('working copy file changes', () => {
  it('coalesces path sets, filters other bindings, and refreshes a clean background copy only on activation', async () => {
    const { source, background, sibling, read, copies, changes, emit } = await fixture()
    emit({ paths: ['src/note.txt'] })
    emit({ paths: ['src/pending.txt'] })
    emit({ paths: ['src-extra/note.txt'], spaceId: 'different' })
    emit({ kind: 'saved', operationId: 'saved' })
    emit({ kind: 'conflict', operationId: 'conflict' })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledExactlyOnceWith(source)
    expect(copies.get(background)?.text).toBe('base')
    expect(copies.get(sibling)?.text).toBe('base')
    const openedInAnotherTab = file(background.data.path)
    changes.activate(openedInAnotherTab)
    const opening = copies.open(openedInAnotherTab)
    changes.activate(background)
    expect((await opening).text).toBe('external')
    expect(copies.get(background)?.text).toBe('external')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('recognizes a removed or renamed ancestor without matching a similarly named sibling, protecting unsaved text', async () => {
    const { source, background, read, copies, emit } = await fixture()
    copies.edit(background, 'local draft')
    emit({ paths: ['src', 'archive'], directories: [''] })
    await vi.advanceTimersByTimeAsync(250)
    expect(read.mock.calls.map(([resource]) => resource.id)).toEqual([source.id, background.id])
    expect(copies.get(background)).toMatchObject({ dirty: true, text: 'local draft', baseText: 'base', conflict: disk })
  })

  it('conservatively refreshes structural-only or unknown changes and does not lose an unknown scope in a burst', async () => {
    const { source, sibling, emit, read } = await fixture()
    emit({ directories: ['src'] })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledExactlyOnceWith(source)
    read.mockClear()
    emit({})
    emit({ paths: ['src/note.txt'] })
    await vi.advanceTimersByTimeAsync(250)
    expect(read.mock.calls.map(([resource]) => resource.id)).toEqual([source.id, sibling.id])
  })

  it('rechecks a change observed during a read or guard but leaves an edit made while loading intact', async () => {
    const { source, read, copies, emit } = await fixture()
    const pending = Promise.withResolvers<TextDocument>()
    read.mockReturnValueOnce(pending.promise)
    const loading = copies.refresh(source)
    copies.edit(source, 'local')
    emit({ paths: ['src/note.txt'] })
    await vi.advanceTimersByTimeAsync(250)
    const unlock = copies.guard(resource => resource.id === source.id)
    pending.resolve(base)
    await loading
    expect(read).toHaveBeenCalledTimes(1)
    unlock()
    await copies.whenIdle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(copies.get(source)).toMatchObject({ text: 'local', dirty: true, conflict: disk })
  })

  it('recovers missed changes after reconnect using the existing access gate and checks background files lazily', async () => {
    const { source, background, sibling, other, read, copies, changes, emit, visible, gate, ready } = await fixture()
    visible.delete(sibling.id)
    copies.edit(sibling, 'local edit')
    emit({ paths: ['src/note.txt'] })
    ready.value = false
    gate.value = false
    await vi.advanceTimersByTimeAsync(250)
    expect(read).not.toHaveBeenCalled()
    ready.value = true
    emit({ paths: ['unrelated'] })
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    expect(read.mock.calls.map(([resource]) => resource.id)).toEqual([source.id, sibling.id])
    expect(copies.get(source)?.text).toBe('external')
    expect(copies.get(sibling)).toMatchObject({ dirty: true, text: 'local edit', conflict: disk })
    expect(copies.get(background)?.text).toBe('base')
    expect(copies.get(other)?.text).toBe('base')
    gate.value = true
    await nextTick()
    await copies.whenIdle()
    expect(copies.get(other)?.text).toBe('external')
    changes.activate(background)
    await copies.whenIdle()
    expect(copies.get(background)?.text).toBe('external')
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('rechecks after saving exactly once and releases pending work on disposal', async () => {
    const { source, read, save, copies, changes, emit, listeners } = await fixture()
    const pending = Promise.withResolvers<{ status: 'saved', document: TextDocument }>()
    save.mockReturnValueOnce(pending.promise)
    copies.edit(source, 'local')
    const saving = copies.save(source)
    emit({ paths: ['src/note.txt'] })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).not.toHaveBeenCalled()
    pending.resolve({ status: 'saved', document: { text: 'local', etag: 'saved' } })
    await saving
    await copies.whenIdle()
    expect(read).toHaveBeenCalledExactlyOnceWith(source)
    expect(copies.get(source)?.text).toBe('external')
    emit({})
    changes.dispose()
    await vi.advanceTimersByTimeAsync(250)
    expect(listeners.size).toBe(0)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
