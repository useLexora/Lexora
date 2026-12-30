import type { RuntimeRequestHandler } from '../../../../shared/runtime/rpcPeer'
import type { WorkspaceProgramOperation } from '../../../../shared/spaces/workspaceProgram'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spaceFilesRpc } from '../../../../shared/spaces/spaceFileApi'
import { workspaceProgramNameSchema, workspaceProgramOperationSchema } from '../../../../shared/spaces/workspaceProgram'
import { NativeFileEngine } from '../../files/NativeFileEngine'
import { openBuddyDatabase } from '../../storage/database'
import { createSpaceRepository } from '../../storage/spaceRepository'
import { registerSpaceFileRpc } from '../registerSpaceFileRpc'
import { SpaceFileService } from '../SpaceFileService'
import { SpaceService } from '../SpaceService'

const cleanup: Array<() => Promise<void>> = []
const rpc = spaceFilesRpc.workspaceProgram
const limit = 2 * 1024 * 1024
const node = { kind: 'run', program: 'node', args: [] } as const

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-program-')))
  const workspace = join(root, 'workspace')
  const home = join(root, 'home')
  await Promise.all([mkdir(workspace), mkdir(home)])
  vi.stubEnv('HOME', home)
  vi.stubEnv('PATH', dirname(process.execPath))
  const database = openBuddyDatabase({ databasePath: ':memory:' })
  const repository = createSpaceRepository(database)
  const spaces = new SpaceService(repository)
  cleanup.push(async () => {
    await spaces.dispose()
    database.close()
    await rm(root, { recursive: true, force: true })
  })
  const space = await spaces.create({ name: 'Local', memoryScope: 'space_only', primaryDirectory: { id: null, root: workspace }, primaryDirectorySelectionVerified: true })
  const target = { spaceId: space.id, directoryId: space.primaryDirectory!.id, revision: space.primaryDirectory!.revision, path: '' as const }
  const engine = new NativeFileEngine(join(root, 'operations'))
  cleanup.push(() => engine.dispose())
  await engine.ready()
  const files = new SpaceFileService(repository, engine)
  const handlers = new Map<string, RuntimeRequestHandler>()
  const unregister = registerSpaceFileRpc({
    onRequest(method, handler) {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
  }, files)
  cleanup.push(async () => {
    unregister()
    await files.dispose()
  })
  const invoke = async (operation: WorkspaceProgramOperation, signal?: AbortSignal, executable?: string) =>
    rpc.response.parse(await handlers.get(rpc.method)!({ target, operation, executable }, signal))
  const run = (source: string, signal?: AbortSignal, write?: string[]) => invoke({ ...node, args: ['-e', source], write }, signal)
  return { root, workspace, repository, space, target, files, engine, invoke, run }
}

describe('workspace program contract', () => {
  it('accepts only declared program names, bounded relative paths and disjoint operation fields', () => {
    for (const name of ['a', 'a1_+-', '0'.repeat(64)]) expect(workspaceProgramNameSchema.safeParse(name).success).toBe(true)
    for (const name of ['', 'a'.repeat(65), 'A', '-a', '../bin', 'foo.exe', 'x\\y', 'a\0']) expect(workspaceProgramNameSchema.safeParse(name).success).toBe(false)
    const target = { spaceId: randomUUID(), directoryId: randomUUID(), revision: 1, path: '' }
    for (const path of ['../secret', 'dir/../x', 'a//b', '.', '/abs', 'C:/tmp', 'a\\b', 'x\0']) {
      expect(workspaceProgramOperationSchema.safeParse({ kind: 'listDirectories', path }).success).toBe(false)
      expect(workspaceProgramOperationSchema.safeParse({ kind: 'stat', paths: [path] }).success).toBe(false)
      expect(workspaceProgramOperationSchema.safeParse({ ...node, write: [path] }).success).toBe(false)
    }
    expect(workspaceProgramOperationSchema.safeParse({ kind: 'stat', paths: Array.from({ length: 551 }).fill('x') }).success).toBe(false)
    expect(workspaceProgramOperationSchema.safeParse({ ...node, executable: '/bin/node' }).success).toBe(false)
    expect(workspaceProgramOperationSchema.safeParse({ ...node, remoteAllowed: true }).success).toBe(false)
    expect(rpc.input.parse({ target, operation: node, remoteAllowed: true })).toMatchObject({ remoteAllowed: true })
    expect(rpc.input.safeParse({ target, operation: node, remoteAllowed: 'true' }).success).toBe(false)
    expect(workspaceProgramOperationSchema.safeParse({ kind: 'readText', path: 'x', write: ['x'] }).success).toBe(false)
    expect(rpc.input.safeParse({ target: { ...target, path: 'x' }, operation: node }).success).toBe(false)
    for (const executable of ['node', './node', '/usr/bin/other', 'C:\\tools\\other.exe'])
      expect(rpc.input.safeParse({ target, operation: node, executable }).success).toBe(false)
  })

  it('passes argv and raw UTF-8 without a shell, inherits no credentials or repository overrides, and returns nonzero exits', async () => {
    const f = await fixture()
    vi.stubEnv('GIT_DIR', '/not-inherited')
    vi.stubEnv('SYNTHETIC_KEY', 'not-inherited')
    const stdin = '\uFEFF\0正文\n'
    const arg = 'quoted "text" & ; $(echo bad)'
    const source = `
      process.stdin.pipe(process.stdout)
      process.stderr.write(JSON.stringify([process.cwd(), process.argv[1], process.env.GIT_DIR, process.env.GIT_OPTIONAL_LOCKS, process.env.SYNTHETIC_KEY]))
      process.exitCode = 9
    `
    expect(await f.invoke({ ...node, args: ['-e', source, arg], stdin, env: { GIT_OPTIONAL_LOCKS: '0' } }, undefined, process.execPath)).toEqual({
      code: 9,
      stdout: stdin,
      stderr: JSON.stringify([f.workspace, arg, null, '0', null]),
      binary: false,
      truncated: false,
    })
  })

  it('does not resolve relative or project PATH entries, links into the project or an arbitrary configured file', async () => {
    const f = await fixture()
    const bin = join(f.root, 'bin')
    await mkdir(bin)
    const program = 'localonly'
    const file = join(f.workspace, process.platform === 'win32' ? `${program}.exe` : program)
    await writeFile(file, '#!/bin/sh\nexit 42\n', { mode: 0o755 })
    if (process.platform !== 'win32')
      await symlink(file, join(bin, program))
    vi.stubEnv('PATH', ['', '.', '../bin', f.workspace, bin].join(delimiter))
    const operation = { ...node, program, args: [] }
    expect(await f.invoke(operation)).toEqual({ code: -1, stdout: '', stderr: '', binary: false, truncated: false })
    await expect(f.invoke(operation, undefined, file)).rejects.toThrow()
    await expect(f.invoke(operation, undefined, process.execPath)).rejects.toThrow()
    await expect(f.invoke({ ...operation, env: { PATH: f.workspace } })).rejects.toThrow()
    expect(await f.invoke({ ...node, args: ['-e', 'process.stdout.write("ok")'] }, undefined, process.execPath)).toMatchObject({ code: 0, stdout: 'ok' })
  })

  it('distinguishes invalid UTF-8 from NUL and does not flag a multibyte truncation as binary', async () => {
    const f = await fixture()
    expect(await f.run('process.stdout.write(Buffer.from([0xff]))')).toMatchObject({ binary: true, truncated: false })
    const exact = await f.run(`process.stdout.write(Buffer.alloc(${limit}))`)
    expect(exact).toMatchObject({ code: 0, binary: false, truncated: false })
    expect(typeof exact === 'object' && 'stdout' in exact && exact.stdout.length).toBe(limit)
    const cut = await f.run(`process.stdout.write('a'.repeat(${limit - 1}) + '字')`)
    expect(cut).toMatchObject({ code: 0, binary: false, truncated: true })
    expect(typeof cut === 'object' && 'stdout' in cut && cut.stdout.length).toBe(limit - 1)
  })
})

describe('workspace file authority', () => {
  it('lists only direct, usable directories relative to the bound root across pages', async () => {
    const f = await fixture()
    const dirs = Array.from({ length: 252 }, (_, i) => `repo-${i}`)
    await Promise.all(dirs.map(name => mkdir(join(f.workspace, name))))
    await mkdir(join(f.workspace, 'repo-0', 'nested'))
    await writeFile(join(f.workspace, 'ignored.txt'), '')
    await symlink(f.root, join(f.workspace, 'link'), 'junction')
    const list = async (path = '', cursor?: string) => {
      const page = await f.invoke({ kind: 'listDirectories', path, cursor })
      if (typeof page !== 'object' || !('paths' in page))
        throw new Error('Expected a directory page')
      return page
    }
    const first = await list()
    expect(first.nextCursor).toBe(first.paths.at(-1))
    await mkdir(join(f.workspace, 'zz-added'))
    const second = await list('', first.nextCursor!)
    expect(second.nextCursor).toBeNull()
    expect([...first.paths, ...second.paths].sort()).toEqual([...dirs, 'zz-added'].sort())
    expect(await list('repo-0')).toEqual({ paths: ['repo-0/nested'], nextCursor: null })
    await expect(list('link')).rejects.toThrow()
    await expect(f.files.workspaceProgram({ target: { ...f.target, revision: 2 }, operation: { kind: 'listDirectories', path: '' } })).rejects.toThrow()
  })

  it('keeps ordered metadata including missing paths, and reads bounded regular files only', async () => {
    const f = await fixture()
    await mkdir(join(f.workspace, '.git'))
    await writeFile(join(f.workspace, '.git', 'HEAD'), 'abc', { mode: 0o755 })
    await writeFile(join(f.workspace, 'binary'), Buffer.from([255]))
    await writeFile(join(f.workspace, 'large'), '')
    await truncate(join(f.workspace, 'large'), limit + 1)
    const paths = ['.git', '.git/HEAD', 'missing/child', ...Array.from({ length: 547 }, (_, i) => `absent${i}`)]
    const stats = await f.invoke({ kind: 'stat', paths })
    expect(stats).toHaveLength(550)
    expect(Array.isArray(stats) && stats.slice(0, 3)).toMatchObject([
      { kind: 'directory' },
      { kind: 'file', size: 3, modified: expect.stringMatching(/^\d+$/), executable: expect.any(Boolean) },
      { kind: 'missing', size: 0, executable: false },
    ])
    expect(await f.invoke({ kind: 'readText', path: '.git/HEAD' })).toEqual({ text: 'abc' })
    expect(await f.invoke({ kind: 'readText', path: 'binary' })).toBe('binary')
    expect(await f.invoke({ kind: 'readText', path: 'large' })).toBe('large')
    await expect(f.invoke({ kind: 'readText', path: '.git' })).rejects.toThrow()
  })

  it('rejects symlinked ancestors for reads, metadata and writes, including links inside a valid root', async () => {
    const f = await fixture()
    const folder = join(f.workspace, 'folder')
    await mkdir(folder)
    await writeFile(join(folder, 'note'), 'inside')
    await symlink(folder, join(f.workspace, 'alias'), 'junction')
    await symlink(f.root, join(f.workspace, 'outside'), 'junction')
    expect(await f.invoke({ kind: 'stat', paths: ['alias', 'outside'] })).toMatchObject([{ kind: 'other' }, { kind: 'other' }])
    await expect(f.run('process.exit(0)', undefined, ['alias'])).rejects.toThrow()
    for (const path of ['alias/note', 'outside/home']) {
      await expect(f.invoke({ kind: 'stat', paths: [path] })).rejects.toThrow()
      await expect(f.invoke({ kind: 'readText', path })).rejects.toThrow()
      await expect(f.run('process.exit(0)', undefined, [path])).rejects.toThrow()
    }
  })

  it('denies stale grants, protected descendants, replaced directory identities and nonlocal workspaces without consent', async () => {
    const f = await fixture()
    const operation = { kind: 'stat' as const, paths: ['x'] }
    await expect(f.files.workspaceProgram({ target: { ...f.target, revision: 2 }, operation })).rejects.toThrow()
    const user = { user: 'tester', home: '/home/tester', uid: 1000 }
    const lookup = vi.spyOn(f.repository, 'findById')
    lookup.mockReturnValueOnce({ ...f.space, wsl: { ...user, distributionId: randomUUID(), distributionName: 'Test' } })
    await expect(f.invoke(operation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    lookup.mockReturnValueOnce({ ...f.space, ssh: { ...user, alias: 'test', identity: 'a'.repeat(64) } })
    await expect(f.invoke(operation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    vi.stubEnv('LEXORA_BUDDY_STORAGE_PROTECTION', JSON.stringify([join(f.workspace, 'protected')]))
    await expect(f.invoke(operation)).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
    vi.stubEnv('LEXORA_BUDDY_STORAGE_PROTECTION', '[]')
    expect(await f.invoke(operation)).toMatchObject([{ kind: 'missing' }])
    await rename(f.workspace, join(f.root, 'previous'))
    await mkdir(f.workspace)
    await expect(f.run('process.exit(0)')).rejects.toThrow()
  })
})

describe('program supervision', () => {
  it('shares a subtree lease with editor saves while allowing concurrent metadata reads', async () => {
    const f = await fixture()
    await mkdir(join(f.workspace, 'work'))
    await writeFile(join(f.workspace, 'work', 'file'), 'original')
    const target = { ...f.target, path: 'work/file' }
    const { etag } = await f.files.readDocument(target)
    const running = f.run(`
      const fs = require('node:fs')
      fs.writeFileSync('work/started', '')
      const timer = setInterval(() => {
        if (!fs.existsSync('release')) return
        fs.writeFileSync('work/file', 'from-program')
        clearInterval(timer)
      }, 10)
    `, undefined, ['work'])
    await expect.poll(() => readFile(join(f.workspace, 'work', 'started'), 'utf8').catch(() => null), { timeout: 5000 }).toBe('')
    expect(await f.engine.leases()).toHaveLength(1)
    const save = f.files.saveDocument({ ...target, operationId: randomUUID(), etag, text: 'editor' })
    expect(await f.invoke({ kind: 'stat', paths: ['work/file'] })).toMatchObject([{ kind: 'file', size: 8 }])
    await writeFile(join(f.workspace, 'release'), '')
    expect(await running).toMatchObject({ code: 0 })
    expect(await save).toMatchObject({ status: 'conflict', document: { text: 'from-program' } })
    expect(await f.engine.leases()).toEqual([])
  })

  it('bounds the queue, cancels expired lease waiters and admits large sets of declared writes', async () => {
    const f = await fixture()
    await f.invoke({ kind: 'stat', paths: ['busy'] })
    const root = JSON.stringify([f.target.directoryId, f.target.revision])
    const owner = randomUUID()
    const paths = Array.from({ length: 500 }, (_, index) => `entry-${index}`)
    const write = `require('node:fs').writeFileSync('entry-0', 'done')`
    await f.engine.acquire(owner, [{ root, path: 'busy', subtree: true }])
    try {
      const deadline = AbortSignal.timeout(350)
      const waiting = await Promise.allSettled(Array.from({ length: 32 }, () => f.run(write, deadline, paths)))
      expect(waiting.every(result => result.status === 'rejected')).toBe(true)
      expect(waiting.some(result => result.status === 'rejected' && result.reason.message === 'QUEUE_FULL')).toBe(true)
      expect(deadline.aborted).toBe(true)
      expect(await f.engine.leases()).toEqual([owner])
      await expect(readFile(join(f.workspace, 'entry-0'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    finally {
      await f.engine.release(owner)
    }
    expect(await f.run(write, undefined, paths)).toMatchObject({ code: 0 })
    expect(await readFile(join(f.workspace, 'entry-0'), 'utf8')).toBe('done')
  })

  it.each(['cancel', 'revoke', 'dispose'])('terminates the process tree and releases its lease on %s', async (mode) => {
    const f = await fixture()
    const abort = new AbortController()
    const child = `require('node:fs').writeFileSync('started', String(process.pid)); setInterval(() => {}, 1000)`
    const running = f.run(`
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' })
      setInterval(() => {}, 1000)
    `, abort.signal, ['started'])
    const rejected = expect(running).rejects.toThrow()
    const readPid = () => readFile(join(f.workspace, 'started'), 'utf8').then(Number, () => 0)
    await expect.poll(readPid, { timeout: 5000 }).toBeGreaterThan(1)
    const pid = await readPid()
    if (mode === 'cancel')
      abort.abort()
    else if (mode === 'revoke')
      f.files.revoke([f.target.directoryId])
    else
      await f.files.dispose()
    await rejected
    await expect.poll(async () => {
      try {
        process.kill(pid, 0)
        if (process.platform === 'linux') {
          const state = await readFile(`/proc/${pid}/stat`, 'utf8')
          return !['Z', 'X'].includes(state.slice(state.lastIndexOf(')') + 2)[0]!)
        }
        return true
      }
      catch { return false }
    }).toBe(false)
    expect(await f.engine.leases()).toEqual([])
  })
})
