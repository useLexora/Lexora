import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { LinuxFileUpload } from '../../../../platform/linuxWorkspace/fileUpload'
import type { PreparedLinuxRuntime } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { SpaceRecord } from '../../storage/spaceRepository'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { linuxUploadMaxBytes } from '../../../../platform/linuxWorkspace/fileUpload'
import bootstrap from '../../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { linuxFileUpload, readLinuxFileBytes, spawnLinuxFileService } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import { SpaceFileService } from '../../spaces/SpaceFileService'
import { NativeFileEngine } from '../NativeFileEngine'

vi.mock('../../../../platform/wsl/wslTransport', () => ({ wslCommand: localTransport }))
vi.mock('../../../../platform/ssh/sshTransport', () => ({ sshCommand: localTransport }))

function localTransport(target: { home?: string, name?: string }, script: string, args: string[]) {
  if (!['files', 'directory', 'metadata', 'stream', 'stage'].includes(args[0]!))
    throw new Error('Unexpected Linux command')
  const home = target.home ?? target.name!
  if (args[0] === 'stage' && (args.length !== 9 || args[5] !== home || !/^[a-f0-9-]{36}$/.test(args[7]!) || !/^\d+$/.test(args[8]!)))
    throw new Error('Invalid staging request')
  return { binary: '/bin/sh', args: ['-c', script, 'workspace', ...args], env: { HOME: home } }
}

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

async function fixture(kind: 'ssh' | 'wsl' = 'ssh', wrap?: (upload: LinuxFileUpload) => LinuxFileUpload | undefined) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'linux-file-write-')))
  const directory = join(home, 'project')
  const owner = randomUUID()
  const { uid, username: user } = userInfo()
  const release = { version: '1.2.3', target: process.arch === 'arm64' ? 'linux-arm64' as const : 'linux-x64' as const, sha256: 'b'.repeat(64) }
  const workspace: LinuxWorkspace = kind === 'ssh'
    ? { uid, user, home, alias: 'build', identity: 'a'.repeat(64) }
    : { uid, user, home, distributionId: randomUUID(), distributionName: home }
  const runtime: PreparedLinuxRuntime = 'alias' in workspace
    ? { ssh: workspace, uid, release }
    : { distribution: { id: workspace.distributionId, name: workspace.distributionName }, uid, release }
  const base = join(home, '.local/share/lexora/workspace-runtime')
  const version = join(base, 'versions', release.sha256)
  const publication = join(base, 'state', owner, 'files/publication')
  await mkdir(directory)
  await mkdir(join(version, 'search-tools'), { recursive: true })
  await symlink(process.env.LEXORA_BUDDY_FILE_READER!, join(version, 'lexora-buddy-file-reader'))
  const names = ['lexora-buddy-process-control', 'lexora-buddy-terminal', 'search-tools/rg', 'search-tools/fd']
  const manifest = names.map(name => `${digest('')}  ${name}\n`).join('')
  await Promise.all([
    ...names.map(name => writeFile(join(version, name), '', { mode: 0o700 })),
    writeFile(join(version, 'version'), release.version),
    writeFile(join(version, 'target'), release.target),
    writeFile(join(version, 'files.sha256'), manifest),
    writeFile(join(version, '.manifest.sha256'), `${digest(manifest)}  files.sha256`),
  ])
  const lifetime = new AbortController()
  const upload = linuxFileUpload(runtime, workspace, owner, bootstrap, lifetime.signal)
  let helper: ChildProcessWithoutNullStreams
  const engine = new NativeFileEngine(join(home, 'forbidden-host'), undefined, {
    readyTimeoutMs: 10000,
    spawn: () => {
      helper = spawnLinuxFileService(runtime, owner, bootstrap, lifetime.signal)
      return helper
    },
    upload: wrap ? wrap(upload) : upload,
    readBytes: (root, path, maxBytes, signal, metadata) => readLinuxFileBytes(runtime, bootstrap, root, path, maxBytes, signal, metadata),
  })
  const primary = { id: randomUUID(), spaceId: 's', root: directory, canonicalRoot: directory, revision: 1, resourcesTrustedAt: '', accessGrantedAt: '', revokedAt: null, createdAt: '', updatedAt: '' }
  const space: SpaceRecord = {
    ...'alias' in workspace ? { ssh: workspace } : { wsl: workspace },
    primaryDirectory: primary,
    additionalDirectories: [],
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
  const host = { onDidChange: () => ({ dispose() {} }) } as unknown as NativeFileEngine
  const files = new SpaceFileService({ findById: () => space }, host, {
    authorize: async () => lifetime.signal.throwIfAborted(),
    prepare: async () => runtime,
    files: async () => engine,
    dispose: () => engine.dispose(),
    searchFiles: async () => { throw new Error('Unexpected search') },
  })
  onTestFinished(async () => {
    await files.dispose()
    await rm(home, { force: true, recursive: true })
  })
  await engine.ready()
  const session = new LinuxSessionWorkspace(space, files)
  return { session, directory, publication, home, engine, workspace, runtime, owner, primary, helper: () => helper }
}

describe.skipIf(process.platform !== 'linux')('create-only Linux binary writes', () => {
  it.each(['ssh', 'wsl'] as const)('publishes exact bytes via the %s engine and never overwrites an existing file', async (kind) => {
    const { session, directory, publication, home, engine } = await fixture(kind)
    const path = 'nested/新 目录/file;$(date).png'
    const bytes = randomBytes(180_000)
    await session.writeBytes(path, bytes)
    expect(digest(await session.bytes(path, bytes.length))).toBe(digest(bytes))
    expect((await stat(join(directory, path))).mode & 0o777).toBe(0o600)
    await expect(session.writeBytes(path, Buffer.of(0))).rejects.toThrow('FILE_CONFLICT')
    expect(digest(await readFile(join(directory, path)))).toBe(digest(bytes))
    await session.writeBytes('nested/empty', Buffer.alloc(0))
    expect(await session.bytes('nested/empty', 1)).toEqual(Buffer.alloc(0))
    expect(await readdir(publication)).toEqual([])
    expect(await engine.leases()).toEqual([])
    await expect(engine.withStagingDirectory(async () => {})).rejects.toThrow('FILE_INVALID_REQUEST')
    await expect(stat(join(home, 'forbidden-host'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects traversal, private paths, links and oversized data; exactly one racing writer can win', async () => {
    const { session, directory, publication, home } = await fixture()
    await symlink(home, join(directory, 'alias'))
    await symlink(join(home, 'absent'), join(directory, 'dangling'))
    for (const path of ['', '.', '../escape', 'C:/file', '/etc/shadow', '~/.ssh/key', 'alias/escape', 'dangling', 'folder/'])
      await expect(session.writeBytes(path, Buffer.of(1))).rejects.toThrow()
    await expect(session.writeBytes('big', Buffer.alloc(linuxUploadMaxBytes + 1))).rejects.toThrow('FILE_TOO_LARGE')
    await expect(stat(join(home, 'escape'))).rejects.toMatchObject({ code: 'ENOENT' })
    const results = await Promise.allSettled([1, 2].map(value => session.writeBytes('race', Buffer.of(value))))
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
    expect(await readFile(join(directory, 'race'))).toEqual(Buffer.of(results.findIndex(item => item.status === 'fulfilled') + 1))
    expect(await readdir(publication)).toEqual([])
  })

  it('fails closed on missing transport, wrong target or symlinked private staging', async () => {
    const noUpload = await fixture('ssh', () => undefined)
    await expect(noUpload.session.writeBytes('no', Buffer.of(1))).rejects.toThrow('LINUX_FILE_UPLOAD_UNAVAILABLE')
    const { session, runtime, workspace, owner, publication, directory } = await fixture()
    expect(() => linuxFileUpload(runtime, { ...workspace, uid: workspace.uid + 1 }, owner, bootstrap, new AbortController().signal)).toThrow('SSH_IDENTITY_CHANGED')
    await symlink(directory, publication)
    await expect(session.writeBytes('no', Buffer.of(1))).rejects.toThrow('LINUX_FILE_UPLOAD_FAILED')
    expect(await readdir(directory)).toEqual([])
  })

  it('rejects a modified upload and releases the lease and staging data', async () => {
    const { session, directory, publication, engine } = await fixture('ssh', upload => (bytes, publish, signal) => upload(bytes, async (stage, active) => {
      await writeFile(join(stage.directory, stage.path), Buffer.of(0))
      await publish(stage, active)
    }, signal))
    await expect(session.writeBytes('tamper', Buffer.of(1))).rejects.toThrow('FILE_INVALID_REQUEST')
    expect(await readdir(directory)).toEqual([])
    expect(await readdir(publication)).toEqual([])
    expect(await engine.leases()).toEqual([])
  })

  it('revalidates the directory binding after transfer and honors cancellation before applying bytes', async () => {
    const stop = new AbortController()
    let dispatch = () => stop.abort()
    const { session, directory, publication, primary } = await fixture('ssh', upload => (bytes, publish, signal) => upload(bytes, (stage, active) => {
      dispatch()
      return publish(stage, active)
    }, signal))
    await expect(session.writeBytes('cancelled', Buffer.of(1), stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    dispatch = () => {
      primary.revision++
    }
    await expect(session.writeBytes('revoked', Buffer.of(1))).rejects.toThrow()
    expect(await readdir(directory)).toEqual([])
    expect(await readdir(publication)).toEqual([])
  })

  it('cancels a queued publication without touching the locked file or retaining its upload', async () => {
    const { session, engine, publication, directory } = await fixture()
    const blocker = randomUUID()
    await engine.register('blocked', directory)
    await engine.acquire(blocker, [{ root: 'blocked', path: 'busy', subtree: false }])
    const stop = new AbortController()
    const pending = session.writeBytes('busy', Buffer.of(7), stop.signal)
    try {
      await vi.waitFor(async () => expect(await readdir(publication)).toHaveLength(1))
      stop.abort()
      await expect(pending).rejects.toThrow()
      expect(await readdir(publication)).toEqual([])
      expect(await readdir(directory)).toEqual([])
      expect(await engine.leases()).toEqual([blocker])
    }
    finally {
      stop.abort()
      await engine.release(blocker)
    }
  })

  it('refuses to follow a swapped workspace root after registration', async () => {
    const { session, directory, publication, home } = await fixture('ssh', upload => (bytes, publish, signal) => upload(bytes, async (stage, active) => {
      await rename(directory, join(home, 'original'))
      await mkdir(directory)
      await publish(stage, active)
    }, signal))
    await expect(session.writeBytes('no', Buffer.of(1))).rejects.toThrow('FILE_PERMISSION_REVOKED')
    expect(await readdir(directory)).toEqual([])
    expect(await readdir(join(home, 'original'))).toEqual([])
    expect(await readdir(publication)).toEqual([])
  })

  it('removes partial and completed staging files when the sending end disconnects', async () => {
    const { workspace, owner, publication, directory, runtime } = await fixture()
    for (const length of [1, 3]) {
      const args = ['stage', runtime.release.version, runtime.release.sha256, String(workspace.uid), owner, workspace.home, workspace.user, randomUUID(), '3']
      const call = localTransport(workspace, bootstrap, args)
      const child = spawn(call.binary, call.args, { env: call.env, stdio: 'pipe' })
      const closed = once(child, 'close')
      expect((await once(child.stdout, 'data'))[0]).toEqual(Buffer.of(1))
      child.stdin.write(Buffer.alloc(length))
      if (length === 3)
        expect((await once(child.stdout, 'data'))[0]).toEqual(Buffer.of(2))
      child.stdin.end()
      await closed
      expect(await readdir(publication)).toEqual([])
    }
    expect(await readdir(directory)).toEqual([])
  })

  it('reports an unverified commit rather than claiming success or replaying it when the etag differs', async () => {
    const { session, engine, publication, directory } = await fixture()
    const mutate = engine.mutate.bind(engine)
    const attempted: string[] = []
    vi.spyOn(engine, 'mutate').mockImplementation(async (request) => {
      attempted.push(request.operationId)
      return { ...await mutate(request), receipt: { etag: '0'.repeat(64) } }
    })
    const error = await session.writeBytes('check', Buffer.of(3)).catch(error => error)
    expect(attempted).toHaveLength(1)
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: attempted[0] })
    expect(await readFile(join(directory, 'check'))).toEqual(Buffer.of(3))
    expect(await readdir(publication)).toEqual([])
  })

  it.each(['file', 'parent/file'])('keeps the operation ID after a real SQLite journal failure following creation of %s', async (path) => {
    const { session, engine, directory, publication, helper } = await fixture()
    const process = helper()
    const closed = once(process, 'close')
    process.kill('SIGKILL')
    await closed
    const journal = new DatabaseSync(join(publication, '..', 'operations.sqlite'))
    try {
      journal.exec(`CREATE TRIGGER reject_commit BEFORE UPDATE OF status ON operations WHEN NEW.status = '"applied"'
        BEGIN SELECT RAISE(FAIL, 'journal update fault'); END;`)
    }
    finally { journal.close() }
    const error = await session.writeBytes(path, Buffer.of(42)).catch(error => error)
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: expect.any(String) })
    const parent = path.includes('/')
    const record = await engine.query(error.operationId)
    expect(record).toMatchObject({ status: 'executing', kind: parent ? 'createDirectory' : 'writeFile' })
    expect(join(record!.source)).toBe(join(directory, parent ? 'parent' : 'file'))
    if (parent) {
      expect(error.message).toContain('file write did not start')
      expect(await readdir(join(directory, 'parent'))).toEqual([])
    }
    else {
      expect(await readFile(join(directory, path))).toEqual(Buffer.of(42))
    }
    expect(await engine.leases()).toEqual([])
    expect(await readdir(publication)).toEqual([])
  })

  it('does not start the file write after the parent operation loses its reply and lease', async () => {
    const { session, engine, directory } = await fixture()
    const mutate = engine.mutate.bind(engine)
    const calls = vi.spyOn(engine, 'mutate').mockImplementationOnce(async (request) => {
      await mutate(request)
      throw Object.assign(new Error('FILE_ENGINE_INTERRUPTED'), { code: 'FILE_ENGINE_INTERRUPTED' })
    })
    const error = await session.writeBytes('parent/child', Buffer.of(8)).catch(error => error)
    expect(calls.mock.calls.map(([request]) => request.path)).toEqual(['parent'])
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: calls.mock.calls[0]![0].operationId })
    expect(await engine.query(error.operationId)).toMatchObject({ status: 'applied', kind: 'createDirectory' })
    expect(await readdir(join(directory, 'parent'))).toEqual([])
  })

  it.each(['lease', 'upload', 'receipt', 'authorization'])('preserves the operation identity even when %s cleanup or confirmation fails', async (failure) => {
    const { session, engine, directory, publication, primary } = await fixture('ssh', upload => async (...args) => {
      await upload(...args)
      if (failure === 'upload')
        throw new Error('LINUX_FILE_UPLOAD_CLEANUP_FAILED')
    })
    const mutate = engine.mutate.bind(engine)
    const calls = vi.spyOn(engine, 'mutate').mockImplementationOnce(async (request) => {
      const receipt = await mutate(request)
      if (failure === 'authorization')
        primary.revision++
      return failure === 'receipt' ? { ...receipt, operationId: randomUUID() } : receipt
    })
    if (failure === 'lease' || failure === 'receipt') {
      const release = engine.release.bind(engine)
      vi.spyOn(engine, 'release').mockImplementationOnce(async (id) => {
        await release(id)
        throw new Error('FILE_JOURNAL_FAILED')
      })
    }
    const error = await session.writeBytes('once', Buffer.of(9)).catch(error => error)
    expect(calls.mock.calls).toHaveLength(1)
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: calls.mock.calls[0]![0].operationId })
    expect(await readFile(join(directory, 'once'))).toEqual(Buffer.of(9))
    expect(await readdir(publication)).toEqual([])
  })

  it.each(['connection', 'authorization'])('keeps the original ID when recovery loses its %s after a committed write', async (loss) => {
    const { session, engine, directory, publication, primary } = await fixture()
    const mutate = engine.mutate.bind(engine)
    const writes: string[] = []
    vi.spyOn(engine, 'mutate').mockImplementation(async (request) => {
      writes.push(request.operationId)
      await mutate(request)
      if (loss === 'authorization')
        primary.revision++
      throw Object.assign(new Error('FILE_ENGINE_INTERRUPTED'), { code: 'FILE_ENGINE_INTERRUPTED' })
    })
    if (loss === 'connection')
      vi.spyOn(engine, 'query').mockRejectedValueOnce(new Error('SSH_CONNECTION_FAILED'))
    const error = await session.writeBytes('once', Buffer.of(11)).catch(error => error)
    expect(writes).toHaveLength(1)
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: writes[0] })
    expect(await readFile(join(directory, 'once'))).toEqual(Buffer.of(11))
    expect(await readdir(publication)).toEqual([])
  })

  it('uses the original operation receipt on lost replies without replaying a write', async () => {
    const { session, engine, publication, directory, helper } = await fixture()
    const mutate = engine.mutate.bind(engine)
    vi.spyOn(engine, 'mutate').mockImplementationOnce((request) => {
      const child = helper()
      child.stdout.removeAllListeners('data')
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (JSON.parse(line).result?.operationId === request.operationId)
          child.kill('SIGKILL')
      })
      return mutate(request)
    })
    await session.writeBytes('committed', Buffer.of(9))
    expect(await readFile(join(directory, 'committed'))).toEqual(Buffer.of(9))
    let lostId: string | undefined
    vi.spyOn(engine, 'mutate').mockImplementationOnce(async (request) => {
      lostId = request.operationId
      throw Object.assign(new Error('FILE_ENGINE_INTERRUPTED'), { code: 'FILE_ENGINE_INTERRUPTED' })
    })
    const error = await session.writeBytes('unknown', Buffer.of(8)).catch(error => error)
    expect(lostId).toBeDefined()
    expect(error).toMatchObject({ code: 'FILE_RECOVERY_REQUIRED', operationId: lostId })
    expect(await readdir(directory)).toEqual(['committed'])
    expect(await readdir(publication)).toEqual([])
  })
})
