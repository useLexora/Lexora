import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { LocalSpaceDirectoryPage, SpaceFilesChange } from '../../../../shared/spaces/spaceFileApi'
import type { NativeFileEngine } from '../../files/NativeFileEngine'
import type { SpaceRecord } from '../../storage/spaceRepository'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { inspectLinuxDirectory } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { spaceFilesChanged, spaceFilesRpc } from '../../../../shared/spaces/spaceFileApi'
import { registerSpaceFileRpc } from '../registerSpaceFileRpc'
import { createSpaceExecutionContext } from '../spaceExecutionContext'
import { SpaceFileService } from '../SpaceFileService'

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({
  inspectLinuxDirectory: vi.fn(() => { throw new Error('Unexpected Linux shell probe') }),
}))

const workspace = { uid: 1000, alias: 'build', identity: 'a'.repeat(64), user: 'dev', home: '/home/dev' }
const target = { spaceId: 'space', directoryId: 'primary', revision: 1, path: '' }
const page = { entries: [{ path: 'note', name: 'note', kind: 'file' as const, unavailable: false }], nextCursor: null, version: 'opaque' }
type Change = Extract<Parameters<Parameters<NativeFileEngine['onDidChange']>[0]>[0], { event: 'changed' }>

function helper() {
  const listeners = new Set<(event: Change) => Promise<void>>()
  const registrations = new Map<string, { path: string, watch: boolean, generation: symbol }>()
  const resourceSession = { id: Symbol('generation'), native: true, directoryVersions: true }
  const register = async (key: string, path: string, watch = false, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    registrations.set(key, { path, watch, generation: resourceSession.id })
    return { path, identity: 'same-inode' }
  }
  const active = {
    resourceSession,
    onDidChange: (listener: (event: Change) => Promise<void>) => {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
    hasRegisteredRoot(key: string, path: string, watch = true) {
      const current = registrations.get(key)
      return current?.path === path && current.generation === resourceSession.id && (!watch || current.watch)
    },
    register: vi.fn(register),
    revoke: vi.fn(async (key: string) => registrations.delete(key)),
    list: vi.fn(async (): Promise<LocalSpaceDirectoryPage> => page),
    checkDirectories: vi.fn(async (_key: string, entries: { version: string }[]) => entries.map(({ version }) => version === 'opaque')),
  }
  return {
    ...active,
    engine: active as unknown as NativeFileEngine,
    listeners,
    registrations,
    registerRoot: register,
    change: (event: Omit<Change, 'event'>) => Promise.all([...listeners].map(listener => listener({ event: 'changed', ...event }))),
  }
}

function fixture() {
  const primary = {
    root: workspace.home,
    canonicalRoot: workspace.home,
    id: target.directoryId,
    spaceId: target.spaceId,
    revision: 1,
    accessGrantedAt: '',
    resourcesTrustedAt: 'trusted',
    createdAt: '',
    updatedAt: '',
    revokedAt: null,
  }
  const space: SpaceRecord = {
    id: target.spaceId,
    ssh: workspace,
    primaryDirectory: primary,
    additionalDirectories: [],
    name: 'Test',
    memoryScope: 'space_only',
    icon: 'folder',
    iconColor: 'default',
    activeRunCount: 0,
    revokedAt: null,
    createdAt: '',
    updatedAt: '',
  }
  const other = { ...target, spaceId: 'other', directoryId: 'another-grant' }
  const second = { ...space, id: other.spaceId, primaryDirectory: { ...primary, id: other.directoryId, spaceId: other.spaceId } }
  const native = helper()
  const runtime = {
    authorize: vi.fn(async () => {}),
    files: vi.fn(async () => native.engine),
    dispose: async () => {},
    prepare: async (): Promise<never> => { throw new Error('Unexpected project preparation') },
    searchFiles: async (): Promise<never> => { throw new Error('Unexpected search') },
  }
  const files = new SpaceFileService({ findById: id => id === target.spaceId ? space : id === other.spaceId ? second : null }, helper().engine, runtime)
  const events: SpaceFilesChange[] = []
  files.onDidChange(event => events.push(spaceFilesChanged.params.parse(event)))
  const checked = { ...target, expected: { workspace, root: workspace.home, binding: createSpaceExecutionContext(space) } }
  onTestFinished(() => files.dispose())
  return { files, native, runtime, events, primary, checked, space, other }
}

function programFixture() {
  const f = fixture()
  const root = `${workspace.home}/project`
  Object.assign(f.primary, { root, canonicalRoot: root })
  vi.mocked(inspectLinuxDirectory).mockResolvedValueOnce({ workspace, path: root, directories: [], nextOffset: null })
  const sent = Promise.withResolvers<AbortSignal | undefined>()
  const reply = Promise.withResolvers<void>()
  f.native.register.mockImplementationOnce(async (...args) => {
    const registered = await f.native.registerRoot(...args)
    sent.resolve(args[3])
    await reply.promise
    return registered
  })
  const start = (signal: AbortSignal) => f.files.workspaceProgram({
    target: { ...target, path: '' },
    remoteAllowed: true,
    operation: { kind: 'stat', paths: ['note'] },
  }, signal)
  return { ...f, start, sent, reply }
}

describe('space directory binding lifetime', () => {
  it.each(['cancel', 'timeout', 'revoke', 'dispose'] as const)('interrupts a stalled initial remote program registration on %s without waiting for a reply', async (mode) => {
    const { files, runtime, native, start, sent, reply } = programFixture()
    const shutdown = vi.spyOn(runtime, 'dispose')
    const caller = new AbortController()
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const rejected = expect(start(caller.signal)).rejects.toThrow()
    expect(timeout).toHaveBeenCalledWith(25_000)
    timeout.mockRestore()
    const shared = await sent.promise
    try {
      if (mode === 'cancel' || mode === 'timeout') {
        const controller = mode === 'cancel' ? caller : deadline
        controller.abort()
        await rejected
        expect(shared?.reason).toBe(controller.signal.reason)
        expect(await files.list(target)).toEqual(page)
        expect(native.register).toHaveBeenCalledTimes(2)
      }
      else {
        const browser = expect(files.list(target)).rejects.toThrow()
        await setImmediate()
        if (mode === 'revoke') {
          files.revoke([target.directoryId])
          await Promise.all([rejected, browser])
          expect(native.registrations.size).toBe(0)
        }
        else {
          await Promise.all([rejected, browser, files.dispose()])
          expect(shutdown).toHaveBeenCalledTimes(1)
        }
      }
      expect(shared?.aborted).toBe(true)
    }
    finally {
      reply.resolve()
    }
    await setImmediate()
    expect(native.listeners.size).toBe(mode === 'cancel' || mode === 'timeout' ? 1 : 0)
  })

  it('keeps the pending native registration alive for a browser when the initiating program is cancelled', async () => {
    const { files, native, start, sent, reply } = programFixture()
    const controller = new AbortController()
    const rejected = expect(start(controller.signal)).rejects.toThrow()
    const shared = await sent.promise
    const browser = files.list(target)
    await setImmediate()
    controller.abort()
    await rejected
    expect(shared?.aborted).toBe(false)
    reply.resolve()
    expect(await browser).toEqual(page)
    expect(native.register).toHaveBeenCalledTimes(1)
    expect(native.listeners.size).toBe(1)
  })

  it('upgrades a dispatched check exactly once for concurrent browser consumers and keeps ordinary refreshes separate from grants', async () => {
    const { files, native, checked, events } = fixture()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    native.register.mockImplementationOnce(async (...args) => {
      started.resolve()
      await finish.promise
      return native.registerRoot(...args)
    })
    const checking = files.checkLinuxDirectory(checked)
    await started.promise
    expect(native.listeners.size).toBe(0)
    const browsers = [files.list(target), files.list(target)]
    finish.resolve()
    const { key } = await checking
    expect(await Promise.all(browsers)).toEqual([page, page])
    expect(native.register.mock.calls.map(call => call[2])).toEqual([false, true])
    expect(native.registrations.get(key)?.watch).toBe(true)
    expect(events).toEqual([])
    expect(native.listeners.size).toBe(1)
    expect(await files.list(target)).toEqual(page)
    expect(native.register).toHaveBeenCalledTimes(2)
    const before = await files.linuxProjectResources(checked)
    await native.change({ roots: [key], details: [{ root: key, changes: [{ path: 'unrelated', kind: 'content' }] }] })
    expect(await files.linuxProjectResources(checked)).toBe(before)
    expect(native.registrations.get(key)?.watch).toBe(true)
    files.revoke([target.directoryId])
    expect(native.listeners.size).toBe(0)
    await expect(before.index('.agents/skills')).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('does not turn an Agent check into a browser subscription or revoke the grant when the execution scope changes', async () => {
    const { checked, files, native, space } = fixture()
    await files.checkLinuxDirectory(checked)
    await files.list(checked)
    expect(native.listeners.size).toBe(0)
    expect([...native.registrations.values()].map(root => root.watch)).toEqual([false])
    space.additionalDirectories = [{ ...space.primaryDirectory!, id: 'extra', root: '/extra', canonicalRoot: '/extra' }]
    await expect(files.list(checked)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(await files.list(target)).toEqual(page)
    expect(native.listeners.size).toBe(1)
    expect(native.revoke).not.toHaveBeenCalled()
  })

  it('shares cold engine acquisition, honors watch demand before dispatch and does not keep a directory snapshot in Core', async () => {
    const { files, runtime, native, checked } = fixture()
    const opening = Promise.withResolvers<NativeFileEngine>()
    runtime.files.mockReturnValueOnce(opening.promise)
    const checking = files.checkLinuxDirectory(checked)
    const browsing = files.list(target)
    opening.resolve(native.engine)
    const { key } = await checking
    expect(await browsing).toEqual(page)
    expect(native.registrations.get(key)?.watch).toBe(true)
    expect(runtime.files).toHaveBeenCalledTimes(1)
    expect(native.register).toHaveBeenCalledTimes(1)
    native.list.mockResolvedValueOnce({ ...page, entries: [], version: 'new-version' })
    expect(await files.list(target)).toMatchObject({ entries: [], version: 'new-version' })
    expect(native.register).toHaveBeenCalledTimes(1)
  })

  it('routes individual roots at the same physical path, filtering private entries before inferring parents and falling back on unknown scope', async () => {
    const { files, native, events, other, primary } = fixture()
    await files.list(target)
    await files.list(other)
    const [first, second] = [...native.registrations.keys()] as [string, string]
    expect(first).not.toEqual(second)
    expect(native.listeners.size).toBe(1)
    await native.change({ roots: [first, second], details: [
      { root: first, changes: [{ path: '.ssh/secret', kind: 'structure' }, { path: 'src/file', kind: 'content' }] },
      { root: second, changes: [{ path: 'old', kind: 'structure' }, { path: 'src/new', kind: 'structure' }] },
    ] })
    expect(events).toMatchObject([
      { spaceId: target.spaceId, directoryId: target.directoryId, directoryRevision: 1, revision: 1, paths: ['src/file'] },
      { spaceId: other.spaceId, directoryId: other.directoryId, directoryRevision: 1, revision: 2, paths: ['old', 'src/new'], directories: ['', 'src'] },
    ])
    expect(events[0]?.directories).toBeUndefined()
    await native.change({ roots: [first], details: [{ root: first, changes: [{ path: '.ssh/key', kind: 'structure' }] }] })
    expect(events).toHaveLength(2)
    await native.change({ roots: [first], details: [{ root: second, changes: [{ path: 'other-file', kind: 'content' }] }] })
    await native.change({ roots: [second], details: [{ root: second, changes: [{ path: '../escape', kind: 'content' }] }] })
    expect(events.slice(2).map(({ paths, directories }) => [paths, directories])).toEqual([[undefined, undefined], [undefined, undefined]])
    primary.revision++
    await native.change({ roots: [first, second] })
    expect(events).toHaveLength(5)
    expect(events.at(-1)?.directoryId).toBe(other.directoryId)
    expect([...native.registrations.keys()]).toEqual([second])
    expect(JSON.stringify(events)).not.toMatch(/secret|escape|other-file|\.ssh/)
  })

  it.each(['revoke', 'detach', 'replace', 'disconnect'] as const)('rejects a late response on %s even without a repository notification', async (mode) => {
    const { files, native, runtime, events, space } = fixture()
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<LocalSpaceDirectoryPage>()
    native.list.mockImplementationOnce(() => {
      started.resolve()
      return reply.promise
    })
    const listing = files.list(target)
    await started.promise
    const [root] = native.registrations.keys()
    if (mode === 'revoke')
      files.revoke([target.directoryId])
    else if (mode === 'detach')
      files.detach(native.engine)
    else if (mode === 'replace')
      space.ssh = { ...workspace, identity: 'b'.repeat(64) }
    else
      native.resourceSession.id = Symbol('reconnected')
    reply.resolve(page)
    await expect(listing).rejects.toMatchObject({ code: mode === 'disconnect' ? 'FILE_ENGINE_INTERRUPTED' : 'DIRECTORY_NOT_AUTHORIZED' })
    await native.change({ roots: [root!] })
    if (mode === 'disconnect') {
      expect(events).toMatchObject([{ kind: 'changed', directoryId: target.directoryId }])
      expect(events[0]?.paths).toBeUndefined()
      expect(await files.list(target)).toEqual(page)
      expect(native.register).toHaveBeenCalledTimes(2)
    }
    else {
      expect(events).toEqual([])
      if (mode === 'detach') {
        const next = helper()
        runtime.files.mockResolvedValue(next.engine)
        expect(await files.list(target)).toEqual(page)
        expect(next.registrations.size).toBe(1)
        expect(native.revoke).not.toHaveBeenCalled()
      }
    }
  })

  it('drops scoped events on disconnect during authorization and invalidates every watched binding after reconnection', async () => {
    const { files, native, runtime, events, other } = fixture()
    await Promise.all([files.list(target), files.list(other)])
    const roots = [...native.registrations.keys()]
    const state = native.resourceSession
    let failed = false
    Object.defineProperty(native.engine, 'resourceSession', { get() {
      if (failed)
        throw new Error('FILE_ENGINE_INTERRUPTED')
      return state
    } })
    runtime.authorize.mockImplementationOnce(async () => {
      failed = true
    })
    await native.change({ roots, details: [{ root: roots[0]!, changes: [{ path: 'obsolete', kind: 'content' }] }] })
    expect(events).toEqual([])
    failed = false
    state.id = Symbol('reconnected')
    await native.change({ roots })
    expect(events.map(event => [event.spaceId, event.paths])).toEqual([[target.spaceId, undefined], [other.spaceId, undefined]])
  })

  it('never registers an old root if its engine arrives after revocation', async () => {
    const { files, native, runtime } = fixture()
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<NativeFileEngine>()
    runtime.files.mockImplementationOnce(() => {
      started.resolve()
      return pending.promise
    })
    const listing = files.list(target)
    await started.promise
    files.revoke([target.directoryId])
    pending.resolve(native.engine)
    await expect(listing).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(native.registrations.size).toBe(0)
    expect(native.register).not.toHaveBeenCalled()
  })

  it('drops a revoked pending registration and never re-enrolls it on a late engine response', async () => {
    const { files, native, checked, events } = fixture()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    native.register.mockImplementationOnce(async (...args) => {
      const result = await native.registerRoot(...args)
      started.resolve()
      await release.promise
      return result
    })
    const pending = files.list(target)
    await started.promise
    const check = files.checkLinuxDirectory(checked)
    files.revoke([target.directoryId])
    release.resolve()
    await expect(Promise.allSettled([pending, check])).resolves.toMatchObject([{ status: 'rejected' }, { status: 'rejected' }])
    expect(native.registrations.size).toBe(0)
    expect(native.listeners.size).toBe(0)
    expect(await files.checkRegisteredWorkspace(workspace, workspace.home)).toBe(false)
    expect(events).toEqual([])
  })

  it('revalidates old helpers through register and rejects a canonical-path substitution without publishing a page', async () => {
    const { files, native } = fixture()
    native.resourceSession.directoryVersions = false
    native.list.mockResolvedValue({ entries: [], nextCursor: null })
    expect(await files.list(target)).toEqual({ entries: [], nextCursor: null })
    native.register.mockResolvedValueOnce({ path: '/other', identity: 'same-inode' })
    await expect(files.list(target)).rejects.toThrow('WSL_WORKSPACE_DIRECTORY_UNAVAILABLE')
    expect(native.list).toHaveBeenCalledTimes(1)
    expect(native.registrations.size).toBe(0)
  })

  it('validates a single bounded binding over RPC, rechecks authority after the batch and sends no directory list for an unchanged path', async () => {
    const { files, native, runtime } = fixture()
    const handlers = new Map<string, RuntimeRequestHandler>()
    const remove = registerSpaceFileRpc({ onRequest(method, handler) {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    } }, files)
    const { revalidateDirectories: rpc } = spaceFilesRpc
    const binding = { spaceId: target.spaceId, directoryId: target.directoryId, revision: 1 }
    const directories = [{ path: '', version: 'opaque' }, { path: 'nested', version: 'old' }]
    const check = async () => rpc.response.parse(await handlers.get(rpc.method)!({ ...binding, directories }))
    expect(await check()).toEqual({ changed: ['nested'] })
    expect(native.list).not.toHaveBeenCalled()
    expect(native.checkDirectories).toHaveBeenCalledTimes(1)
    for (const invalid of [[], [...directories, { path: '../escape', version: 'unsafe' }], Array.from({ length: 129 }).fill(directories[0])])
      expect(rpc.input.safeParse({ ...binding, directories: invalid }).success).toBe(false)
    native.checkDirectories.mockImplementationOnce(async () => {
      runtime.authorize.mockRejectedValue(new Error('SSH_DISABLED'))
      return [true, true]
    })
    await expect(check()).rejects.toThrow('SSH_DISABLED')
    remove()
    expect(handlers.size).toBe(0)
  })
})
