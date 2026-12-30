import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { SpaceRecord } from '../../storage/spaceRepository'
import type { LinuxFileSearch } from '../LinuxWorkspaceRuntime'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import process from 'node:process'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { inspectLinuxDirectory, statLinuxPath, statLinuxResources } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { mediaPreviewLocationSchema } from '../../../../shared/files/mediaPreview'
import { NativeFileEngine } from '../../files/NativeFileEngine'
import { PermissionEngine } from '../../permissions/PermissionEngine'
import { LinuxSessionWorkspace } from '../LinuxSessionWorkspace'
import { SpaceFileService } from '../SpaceFileService'

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({
  inspectLinuxDirectory: vi.fn(async (workspace: LinuxWorkspace, path: string) => ({ workspace, path })),
  statLinuxPath: vi.fn(),
  statLinuxResources: vi.fn(),
}))

const account = { uid: 1000, user: 'dev', home: '/home/dev' }
const ssh = { ...account, alias: 'build', identity: 'a'.repeat(64) }
const wsl = { ...account, distributionId: 'ba5dd790-52c3-4236-a2e0-3c50b8398c10', distributionName: 'Test' }
const release = { target: 'linux-x64' as const, version: '1.2.3', sha256: 'b'.repeat(64) }

async function fixture(workspace: LinuxWorkspace = ssh) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'linux-session-')))
  const home = join(directory, 'home')
  const extra = join(directory, 'extra')
  await Promise.all([mkdir(home), mkdir(extra)])
  const local = (path: string) => {
    for (const [root, folder] of [[account.home, home], ['/extra', extra]] as const) {
      if (path === root || path.startsWith(`${root}/`))
        return join(folder, posix.relative(root, path))
    }
    throw new Error('Unexpected Linux path')
  }
  const engine = new NativeFileEngine(join(directory, 'journal'))
  const register = engine.register.bind(engine)
  const registered = engine.hasRegisteredRoot.bind(engine)
  const readBytes = engine.readBytes.bind(engine)
  vi.spyOn(engine, 'hasRegisteredRoot').mockImplementation((key, path, watch) => registered(key, local(path), watch))
  vi.spyOn(engine, 'register').mockImplementation(async (key, path, watch, signal) => ({ ...await register(key, local(path), watch, signal), path }))
  vi.spyOn(engine, 'readBytes').mockImplementation((root, path, maxBytes, signal) => readBytes(local(root), local(path), maxBytes, signal))
  vi.mocked(statLinuxPath).mockImplementation(async (_workspace, path) => {
    const value = await lstat(local(path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        throw new Error('FILE_NOT_FOUND')
      throw error
    })
    if (!value.isFile() && !value.isDirectory())
      throw new Error('FILE_UNSUPPORTED')
    return { kind: value.isFile() ? 'file' : 'directory', size: value.size, identity: `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}` }
  })
  vi.mocked(statLinuxResources).mockImplementation(async (workspace, bootstrap, root, paths) => {
    return Promise.all(paths.map(path => statLinuxPath(workspace, posix.join(root, path), bootstrap).catch(() => 'missing' as const)))
  })
  const binding = (root: string) => ({ root, canonicalRoot: root, revision: 1, id: randomUUID(), spaceId: 's', revokedAt: null, accessGrantedAt: '', createdAt: '', updatedAt: '' })
  const primary = { ...binding(account.home), resourcesTrustedAt: '2026-12-01T00:00:00.000Z' }
  const space: SpaceRecord = {
    ...'alias' in workspace ? { ssh: workspace } : { wsl: workspace },
    primaryDirectory: primary,
    additionalDirectories: [binding('/extra')],
    id: 's',
    name: 'Test',
    memoryScope: 'space_only',
    icon: 'folder',
    iconColor: 'default',
    activeRunCount: 0,
    revokedAt: null,
    createdAt: '',
    updatedAt: '',
  }
  const state = { space, enabled: true }
  const repository = { findById: () => state.space }
  const runtime = {
    async authorize() {
      if (!state.enabled)
        throw new Error('SSH_DISABLED')
    },
    prepare: async () => 'alias' in workspace
      ? { ssh: workspace, uid: account.uid, release }
      : { distribution: { id: workspace.distributionId, name: workspace.distributionName }, uid: account.uid, release },
    files: async () => engine,
    dispose: () => engine.dispose(),
    searchFiles: async (identity: LinuxWorkspace, root: string, path: string, query: LinuxFileSearch) => ({ entries: [JSON.stringify({ identity, root, path, query })], truncated: false }),
  }
  const host = { onDidChange: () => ({ dispose() {} }) } as unknown as NativeFileEngine
  const files = new SpaceFileService(repository, host, runtime)
  const session = new LinuxSessionWorkspace(space, files)
  onTestFinished(async () => {
    await files.dispose()
    await rm(directory, { recursive: true, force: true })
  })
  const target = { spaceId: space.id, directoryId: primary.id, revision: primary.revision, path: '' }
  return { home, extra, engine, files, session, space, target, runtime, repository, host, state }
}

describe('space file routing on Linux', () => {
  it.each([['SSH', ssh], ['WSL', wsl]] as const)('binds Linux paths, grants, shell and media to the selected %s target', async (_, workspace) => {
    const f = await fixture(workspace)
    await writeFile(join(f.home, 'clip.mp4'), 'media')
    await writeFile(join(f.extra, 'additional.md'), 'additional')
    await writeFile(join(f.home, 'AGENTS.md'), 'trusted')
    await mkdir(join(f.home, '.ssh'))
    expect(await f.session.context()).toMatchObject({ agentsFiles: [{ path: '/home/dev/AGENTS.md', content: 'trusted' }] })
    expect(await f.session.classify('/extra/additional.md')).toMatchObject({ zone: 'granted', grantRoot: '/extra', isFile: true })
    expect(await f.session.text('/extra/additional.md')).toBe('additional')
    expect((await f.session.list('~')).entries.map(entry => entry.name)).toEqual(['AGENTS.md', 'clip.mp4'])
    expect((await f.session.shellTarget()).workspace).toEqual(workspace)
    const target = { ...f.target, path: 'clip.mp4' }
    const media = mediaPreviewLocationSchema.parse(await f.files.resolveMedia(target))
    expect(media).toMatchObject({ path: '/home/dev/clip.mp4', root: '/home/dev', mimeType: 'video/mp4', sizeBytes: 5 })
    const location = await f.files.locate(target)
    if ('alias' in workspace) {
      expect(location.shellPath).toBeNull()
      expect(media.ssh).toEqual({ workspace, version: release.version, sha256: release.sha256 })
      expect(media.wsl).toBeUndefined()
    }
    else {
      expect(location.shellPath).toBe('\\\\wsl.localhost\\Test\\home\\dev\\clip.mp4')
      expect(media.wsl).toEqual({ distributionId: wsl.distributionId, uid: wsl.uid, version: release.version, sha256: release.sha256 })
      expect(media.ssh).toBeUndefined()
    }
  })

  it.each([['SSH', ssh], ['WSL', wsl]] as const)('browses untrusted primary and additional %s roots without shell probes, including pagination and revalidation', async (_, workspace) => {
    const f = await fixture(workspace)
    f.space.primaryDirectory!.resourcesTrustedAt = ''
    await mkdir(join(f.home, '.ssh'))
    await Promise.all(Array.from({ length: 251 }, (_, index) => writeFile(join(f.home, `entry${index}`), 'ok')))
    await writeFile(join(f.extra, 'other'), 'additional')
    const { spaceId, directoryId, revision } = f.target
    const binding = { spaceId, directoryId, revision }
    const extra = { ...f.target, directoryId: f.space.additionalDirectories[0]!.id }
    const nativeList = vi.spyOn(f.engine, 'list')
    const [first, concurrent] = await Promise.all([f.files.list(f.target), f.files.list(f.target)])
    expect(first).toEqual(concurrent)
    expect(nativeList).toHaveBeenCalledTimes(1)
    expect(first.nextCursor).toBeTruthy()
    expect(first.entries.some(entry => entry.name === '.ssh')).toBe(false)
    const next = await f.files.list({ ...f.target, cursor: first.nextCursor! })
    expect(next.version).toBe(first.version)
    expect(new Set([...first.entries, ...next.entries].map(entry => entry.path)).size).toBe(251)
    expect(await f.files.readDocument({ ...f.target, path: 'entry1' })).toMatchObject({ text: 'ok' })
    const directories = [{ path: '', version: first.version ?? 'legacy' }]
    const check = () => f.files.revalidateDirectories({ ...binding, directories })
    expect(await check()).toEqual({ changed: first.version ? [] : [''] })
    if (f.engine.resourceSession.directoryVersions) {
      expect(first.version).toBeTruthy()
      expect(await f.files.list({ ...f.target, cursor: concurrent.nextCursor! })).toEqual(next)
      expect(f.engine.register).toHaveBeenCalledTimes(1)
    }
    const [agent, browser] = await Promise.all([f.session.list('~'), f.files.list(f.target)])
    expect(agent.version).toBeUndefined()
    expect(agent.nextCursor).toBe(agent.entries.at(-1)!.name)
    expect(Boolean(browser.version)).toBe(f.engine.resourceSession.directoryVersions)
    const truncated = await f.session.list('~', agent.entries[4]!.name)
    expect(truncated.entries[0]?.name).toBe(agent.entries[5]!.name)
    await writeFile(join(f.home, 'added'), 'added')
    if (browser.version)
      await expect(f.files.list({ ...f.target, cursor: browser.nextCursor! })).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
    expect(await check()).toEqual({ changed: [''] })
    expect((await f.files.list(extra)).entries.map(entry => entry.name)).toEqual(['other'])
    expect(await f.files.checkRegisteredWorkspace(workspace, '/extra')).toBe(false)
    await expect(f.files.linuxProjectResources({ ...f.target, expected: { root: account.home, workspace, binding: f.session.binding } })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.files.revalidateDirectories({ ...binding, directories: [{ path: '.ssh', version: 'private' }] })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect(inspectLinuxDirectory).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'linux')('shares a native resource load and revalidates the primary grant, missing roots and changed documents', async () => {
    const f = await fixture()
    const input = { ...f.target, expected: { workspace: ssh, root: account.home, binding: f.session.binding } }
    expect(await f.files.checkRegisteredWorkspace(ssh, account.home)).toBe(false)
    const resources = await f.files.linuxProjectResources(input)
    expect(await f.files.checkRegisteredWorkspace(ssh, account.home)).toBe(true)
    expect(await f.files.checkRegisteredWorkspace(wsl, account.home)).toBe(false)
    const dir = '.agents/skills'
    const path = `${dir}/nested/SKILL.md`
    expect(await resources.index(dir)).toEqual({ entries: [], truncated: false })
    await mkdir(join(f.home, dir, 'nested'), { recursive: true })
    await writeFile(join(f.home, path), 'entry')
    await writeFile(join(f.home, 'AGENTS.md'), 'first')
    expect((await resources.index(dir)).entries).toEqual(['nested/SKILL.md'])
    const reads = vi.spyOn(f.engine, 'readResources')
    const load = () => resources.read([path, 'AGENTS.md'], 64 * 1024)
    const [first, concurrent] = await Promise.all([load(), load()])
    expect(first).toMatchObject([{ bytes: Buffer.from('entry') }, { bytes: Buffer.from('first') }])
    expect(concurrent).toEqual(first)
    expect(reads).toHaveBeenCalledTimes(1)
    await writeFile(join(f.home, 'AGENTS.md'), 'other')
    const second = await load()
    expect(second).toMatchObject([{ bytes: Buffer.from('entry') }, { bytes: Buffer.from('other') }])
    expect(await reads.mock.results[1]!.value).toMatchObject([{ text: null }, { text: 'other' }])
    await expect(resources.read(['.ssh/id_rsa'], 64)).rejects.toThrow('FILE_PERMISSION_REVOKED')
    await expect(resources.read(['../outside'], 64)).rejects.toThrow('FILE_INVALID_REQUEST')
    await rm(join(f.home, dir), { recursive: true })
    expect((await resources.index(dir)).entries).toEqual([])
    const original = f.engine.readResources.bind(f.engine)
    reads.mockImplementationOnce(async (...args) => {
      const docs = await original(...args)
      f.files.revoke([f.target.directoryId])
      return docs
    })
    await expect(load()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    expect((await f.session.context()).agentsFiles).toEqual([])
  })

  it('rechecks old-runtime versions after streaming and discards stale, disabled or untrusted snapshots', async () => {
    const f = await fixture(wsl)
    const session = { id: Symbol('legacy'), native: false, directoryVersions: false }
    vi.spyOn(f.engine, 'resourceSession', 'get').mockImplementation(() => ({ ...session }))
    const file = join(f.home, 'AGENTS.md')
    await writeFile(file, 'first')
    expect((await f.session.context()).agentsFiles[0]?.content).toBe('first')
    expect((await f.session.context()).agentsFiles[0]?.content).toBe('first')
    expect(f.engine.readBytes).toHaveBeenCalledTimes(1)
    session.id = Symbol('reconnected')
    expect((await f.session.context()).agentsFiles[0]?.content).toBe('first')
    expect(f.engine.readBytes).toHaveBeenCalledTimes(2)
    await writeFile(file, 'second')
    vi.mocked(f.engine.readBytes).mockImplementationOnce(async () => {
      await writeFile(file, 'replaced')
      return Buffer.from('second')
    })
    expect(await f.session.context()).toMatchObject({ agentsFiles: [], diagnostics: [{ code: 'CONTEXT_FILE_UNREADABLE' }] })
    expect((await f.session.context()).agentsFiles[0]?.content).toBe('replaced')
    f.state.enabled = false
    await expect(f.files.checkRegisteredWorkspace(wsl, account.home)).rejects.toThrow('SSH_DISABLED')
    expect((await f.session.context()).agentsFiles).toEqual([])
    f.state.enabled = true
    f.state.space = { ...f.space, primaryDirectory: { ...f.space.primaryDirectory!, resourcesTrustedAt: '' } }
    expect((await f.session.context()).agentsFiles).toEqual([])
  })

  it('does not validate an external legacy probe with a registration already sent before the probe', async () => {
    const f = await fixture(wsl)
    vi.spyOn(f.engine, 'resourceSession', 'get').mockReturnValue({ id: Symbol('legacy'), native: false, directoryVersions: false })
    const input = { ...f.target, expected: { workspace: wsl, root: account.home, binding: f.session.binding } }
    const resources = await f.files.linuxProjectResources(input)
    const sent = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    const probed = Promise.withResolvers<void>()
    vi.mocked(f.engine.register).mockImplementationOnce(async (_key, path) => {
      sent.resolve()
      await reply.promise
      return { path, identity: 'before-probe' }
    }).mockRejectedValueOnce(new Error('FILE_PERMISSION_REVOKED'))
    vi.mocked(statLinuxResources).mockImplementationOnce(async () => {
      probed.resolve()
      return ['missing']
    })
    const checks = Promise.all([f.files.checkLinuxDirectory(input), f.files.checkLinuxDirectory(input)])
    await sent.promise
    const read = resources.read(['AGENTS.md'], 64)
    await probed.promise
    await setImmediate()
    expect(f.engine.register).toHaveBeenCalledTimes(2) // Initial registration and one shared check.
    reply.resolve()
    await Promise.all([checks, expect(read).rejects.toThrow('FILE_PERMISSION_REVOKED')])
    expect(f.engine.register).toHaveBeenCalledTimes(3)
  })

  it('can still verify directories without a runtime, but never masks identity changes', async () => {
    const f = await fixture()
    const files = vi.spyOn(f.runtime, 'files')
    files.mockRejectedValueOnce(new Error('WORKSPACE_RUNTIME_REPAIR_REQUIRED'))
    await f.session.checkDirectory(account.home, f.target.directoryId)
    expect(await f.files.checkRegisteredWorkspace(ssh, account.home)).toBe(false)
    files.mockRejectedValueOnce(new Error('SSH_IDENTITY_CHANGED'))
    await expect(f.session.checkDirectory(account.home, f.target.directoryId)).rejects.toThrow('SSH_IDENTITY_CHANGED')
    await expect(f.session.checkDirectory('/extra', f.target.directoryId)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it('rejects outside, Windows, revoked, private and identity-swapped targets without falling back to the host', async () => {
    const f = await fixture()
    for (const path of ['../escape', '/home/dev-other/file', 'C:/user/file', '\\\\server\\share', '//server/share', 'a\0b', '~/.ssh/config', '/home/dev/.codex/auth.json'])
      await expect(f.session.classify(path, 'create')).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(f.files.read({ ...f.target, path: '.ssh/secret' })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.files.mutate({ ...f.target, path: '.codex', operationId: randomUUID(), action: { kind: 'rename', destination: 'visible' } })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    const offline = new SpaceFileService(f.repository, f.host)
    await expect(offline.locate(f.target)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await offline.dispose()
    f.state.enabled = false
    await expect(f.session.list('.')).rejects.toThrow('SSH_DISABLED')
    f.state.enabled = true
    for (const replacement of [undefined, { ...ssh, identity: 'f'.repeat(64) }, { ...ssh, uid: 1001 }]) {
      f.state.space = { ...f.space, ssh: replacement }
      await expect(f.session.write('x', 'no')).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    }
    f.state.space = { ...f.space, primaryDirectory: { ...f.space.primaryDirectory!, revision: 2 } }
    await expect(f.session.classify('.')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(readFile(join(f.home, 'x'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks the live host and directory grants again between preparing the shell and dispatching a command', async () => {
    const f = await fixture(ssh)
    const shell = await f.session.shellTarget()
    await shell.authorizeDispatch()
    f.state.enabled = false
    await expect(shell.authorizeDispatch()).rejects.toThrow('SSH_DISABLED')
    f.state.enabled = true
    f.state.space = { ...f.space, additionalDirectories: f.space.additionalDirectories.map(entry => ({ ...entry, revision: 2 })) }
    await expect(shell.authorizeDispatch()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    await expect(f.session.shellTarget()).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    const refreshed = new LinuxSessionWorkspace(f.state.space, f.files)
    await expect((await refreshed.shellTarget()).authorizeDispatch()).resolves.toBeUndefined()
  })

  it('classifies create separately from edit and preserves read-only and manual approval rules', async () => {
    const { session } = await fixture()
    const permissions = new PermissionEngine({ platform: 'linux', classifyPath: ({ path, mode }) => session.classify(path, mode) })
    const request = { toolName: 'write', arguments: { path: 'src/new.ts' }, approvalAvailable: true, approvalPolicy: 'policy' as const, owner: { id: 's', kind: 'space' as const }, cwd: session.cwd, grants: [], profile: 'workspace_write' as const }
    expect(await permissions.decide(request)).toEqual({ type: 'allow' })
    expect(await permissions.decide({ ...request, toolName: 'edit' })).toMatchObject({ type: 'deny', code: 'PATH_NOT_FOUND' })
    expect(await permissions.decide({ ...request, profile: 'read_only' })).toMatchObject({ type: 'deny', code: 'READ_ONLY_PROFILE' })
    expect(await permissions.decide({ ...request, approvalPolicy: 'manual' })).toMatchObject({ type: 'ask', paths: [{ path: '/home/dev/src/new.ts', zone: 'workspace' }] })
    expect(await permissions.decide({ ...request, profile: 'full_access', arguments: { path: '/etc/passwd' } })).toMatchObject({ type: 'deny', code: 'INVALID_PATH' })
  })

  it('keeps the 1 MiB editor limit separate from bounded text reads and checks the file version after transfer', async () => {
    const f = await fixture()
    const large = `${'x'.repeat(1024 * 1024)}tail`
    await writeFile(join(f.home, 'large'), large)
    await expect(f.files.readDocument({ ...f.target, path: 'large' })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(await f.session.text('large')).toBe(large)
    vi.mocked(statLinuxPath).mockResolvedValueOnce({ kind: 'file', size: 33 * 1024 * 1024, identity: 'large' })
    await expect(f.session.text('large')).rejects.toThrow('FILE_TOO_LARGE')
    vi.mocked(statLinuxPath).mockResolvedValueOnce({ kind: 'file', size: large.length, identity: 'changed' })
    await expect(f.session.text('large')).rejects.toMatchObject({ code: 'FILE_CHANGED' })
  })

  it('cancels a waiting page without shutting down the shared engine for another reader', async () => {
    const { home, runtime, session, engine } = await fixture()
    await writeFile(join(home, 'note'), 'ready')
    const starting = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<NativeFileEngine>()
    runtime.files = () => {
      starting.resolve()
      return pending.promise
    }
    const controller = new AbortController()
    const cancelled = session.textPage('note', {}, 1792, controller.signal)
    await starting.promise
    const other = session.textPage('note', {}, 1792)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    pending.resolve(engine)
    expect((await other).body).toBe('ready')
  })

  it('pins text ranges to the selected file version and rechecks grants and cancellation after each transfer', async () => {
    const { session, engine, state } = await fixture()
    const version = { kind: 'file' as const, size: 33 * 1024 * 1024, identity: 'same-size:before' }
    vi.mocked(statLinuxPath).mockImplementation(async () => ({ ...version }))
    const transfers: { start: number, length: number }[] = []
    const controller = new AbortController()
    let onTransfer = () => {}
    vi.mocked(engine.readBytes).mockImplementation(async (root, path, maxBytes, signal, metadata) => {
      expect({ root, path }).toEqual({ root: '/home/dev', path: '/home/dev/log' })
      expect(signal).toBe(controller.signal)
      const range = metadata!.range!
      expect(range.length).toBe(maxBytes)
      transfers.push(range)
      onTransfer()
      return Buffer.alloc(range.length, 0x61)
    })
    const page = (input: { offset?: number, cursor?: number } = {}) => session.textPage('log', input, 1792, controller.signal)
    const first = await page()
    expect(first.metadata.next).toEqual({ offset: 1, cursor: 1792 })
    const second = await page(first.metadata.next!)
    expect(second.metadata.range).toEqual({ unit: 'utf16', start: 1792, end: 3584 })
    expect(transfers.map(range => range.start)).toEqual([0, 1792])
    version.identity = 'same-size:replaced'
    await expect(page(second.metadata.next!)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(transfers).toHaveLength(2)
    onTransfer = () => {
      version.identity = 'same-size:changed-during-read'
    }
    await expect(page()).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    onTransfer = () => {
      state.enabled = false
    }
    await expect(page()).rejects.toThrow('SSH_DISABLED')
    state.enabled = true
    onTransfer = () => controller.abort()
    await expect(page()).rejects.toMatchObject({ name: 'AbortError' })
    await expect(page()).rejects.toMatchObject({ name: 'AbortError' })
    expect(transfers).toHaveLength(5)
  })

  it('returns bounded binary snapshots without authorizing directories, links or credentials', async () => {
    const f = await fixture()
    const bytes = Buffer.from([0, 1, 2, 254, 255])
    await writeFile(join(f.home, 'output.bin'), bytes)
    expect(await f.session.bytes('output.bin', bytes.length)).toEqual(bytes)
    await expect(f.session.text('output.bin')).rejects.toThrow('FILE_UNSUPPORTED')
    await expect(f.session.bytes('output.bin', 4)).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' })
    await expect(f.session.bytes('output.bin', 0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(f.session.bytes('output.bin', 64 * 1024 * 1024 + 1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await expect(f.session.bytes('.npmrc', 1024)).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(f.session.bytes('.', 1024)).rejects.toMatchObject({ code: 'FILE_UNSUPPORTED' })
    await expect(f.session.bytes('output.bin', 1024, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    if (process.platform !== 'win32') {
      await symlink('output.bin', join(f.home, 'alias'))
      await expect(f.session.bytes('alias', 1024)).rejects.toThrow('FILE_UNSUPPORTED')
    }
  })

  it('routes grep and find with Linux paths and discards results after authorization changes', async () => {
    const f = await fixture()
    await writeFile(join(f.home, 'note.txt'), 'source')
    const grep = await f.session.grep('note.txt', { pattern: 'source', limit: 5, literal: true })
    expect(JSON.parse(grep.entries[0]!)).toEqual({ identity: ssh, root: account.home, path: '/home/dev/note.txt', query: { kind: 'grep', pattern: 'source', limit: 5, literal: true } })
    const find = await f.session.find('/extra', { pattern: '*.txt', limit: 4 })
    expect(JSON.parse(find.entries[0]!)).toMatchObject({ root: '/extra', path: '/extra', query: { kind: 'find', pattern: '*.txt', limit: 4 } })
    f.runtime.searchFiles = async () => {
      f.state.enabled = false
      return { entries: ['revoked'], truncated: false }
    }
    await expect(f.session.grep('.', { pattern: 'x', limit: 5 })).rejects.toThrow('SSH_DISABLED')
  })

  it('uses the file engine for nested creation and rejects stale writes and competing creates', async () => {
    const f = await fixture()
    await f.session.write('dir/nested/new.txt', 'first')
    const file = join(f.home, 'dir/nested/new.txt')
    await f.session.edit('dir/nested/new.txt', original => `${original}!`)
    expect(await readFile(file, 'utf8')).toBe('first!')
    const mutate = f.engine.mutate.bind(f.engine)
    for (const path of ['dir/nested/new.txt', 'competing.txt']) {
      vi.spyOn(f.engine, 'mutate').mockImplementationOnce(async (request) => {
        await writeFile(join(f.home, path), 'other change')
        return mutate(request)
      })
      await expect(f.session.write(path, 'overwrite')).rejects.toThrow('FILE_CONFLICT')
      expect(await readFile(join(f.home, path), 'utf8')).toBe('other change')
    }
  })

  it('does not replay a write when its acknowledgment is lost, and releases its lease', async () => {
    const f = await fixture()
    await writeFile(join(f.home, 'note'), 'before')
    const mutate = f.engine.mutate.bind(f.engine)
    vi.spyOn(f.engine, 'mutate').mockImplementationOnce(async (request) => {
      await mutate(request)
      throw new Error('FILE_ENGINE_INTERRUPTED')
    })
    await expect(f.session.write('note', 'committed')).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    expect(await readFile(join(f.home, 'note'), 'utf8')).toBe('committed')
    expect(await f.engine.history(JSON.stringify([f.target.directoryId, f.target.revision]))).toHaveLength(1)
    await f.session.write('note', 'next operation')
    expect(await readFile(join(f.home, 'note'), 'utf8')).toBe('next operation')
  })
})
