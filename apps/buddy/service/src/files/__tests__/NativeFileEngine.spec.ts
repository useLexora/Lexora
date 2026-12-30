import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeFileEngine } from '../NativeFileEngine'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanup.splice(0).reverse())
    await dispose()
})

async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'native-file-engine-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function latestHelper() {
  const result = vi.mocked(spawn).mock.results.at(-1)
  if (result?.type !== 'return')
    throw new Error('Missing owned helper')
  return result.value as ChildProcessWithoutNullStreams
}

async function killHelper(child: ChildProcessWithoutNullStreams) {
  const closed = once(child, 'close')
  expect(child.kill('SIGKILL')).toBe(true)
  await closed
  expect(child.signalCode).toBe('SIGKILL')
}

async function nativeEngine() {
  const directory = await temporaryDirectory()
  const workspace = join(directory, 'workspace')
  await mkdir(workspace)
  await writeFile(join(workspace, 'note.txt'), 'original')
  const engine = new NativeFileEngine(join(directory, 'journal'))
  cleanup.push(() => engine.dispose())
  await engine.ready()
  await engine.register('workspace', workspace)
  return { directory, workspace, engine, child: latestHelper() }
}

function sentCommands(child: ChildProcessWithoutNullStreams) {
  const commands: Array<{ type: string, leaseId?: string, request?: { operationId: string } }> = []
  const write = child.stdin.write.bind(child.stdin)
  vi.spyOn(child.stdin, 'write').mockImplementation(((...args: Parameters<typeof write>) => {
    commands.push(JSON.parse(String(args[0])).command)
    return write(...args)
  }) as typeof write)
  return commands
}

describe('real native helper recovery', () => {
  it('restarts once after kill + close and supports concurrent reads and a new write', async () => {
    const { engine, child, workspace } = await nativeEngine()
    const before = vi.mocked(spawn).mock.calls.length
    const session = engine.resourceSession
    await killHelper(child)
    expect(() => engine.resourceSession).toThrow('FILE_ENGINE_INTERRUPTED')
    const documents = await Promise.all(Array.from({ length: 24 }, () => engine.read('workspace', 'note.txt')))
    expect(documents.every(document => document.text === 'original')).toBe(true)
    expect(engine.resourceSession.id).not.toBe(session.id)
    expect(vi.mocked(spawn).mock.calls.length).toBe(before + 1)
    expect(latestHelper().pid).not.toBe(child.pid)
    const record = await engine.mutate({ operationId: randomUUID(), root: 'workspace', path: 'note.txt', action: { kind: 'write', text: 'new request' } })
    expect(record.status).toBe('applied')
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('new request')
  })

  it('invalidates watched roots after reconnect and restores watching when refreshed', async () => {
    const { engine, child, workspace } = await nativeEngine()
    await engine.register('workspace', workspace, true)
    const changed: string[][] = []
    engine.onDidChange((event) => {
      if (event.event === 'changed')
        changed.push(event.roots)
    })
    await killHelper(child)
    await engine.query(randomUUID())
    expect(changed).toContainEqual(['workspace'])
    await engine.read('workspace', 'note.txt')
    changed.length = 0
    await writeFile(join(workspace, 'note.txt'), 'external change')
    await vi.waitFor(() => expect(changed).toContainEqual(['workspace']))
    expect((await engine.read('workspace', 'note.txt')).text).toBe('external change')
  })

  it('expires directory versions and pending pages when the helper restarts', async () => {
    const { engine, child, workspace } = await nativeEngine()
    expect(engine.hasRegisteredRoot('workspace', workspace)).toBe(false)
    expect(engine.hasRegisteredRoot('workspace', workspace, false)).toBe(true)
    expect(engine.resourceSession.directoryVersions).toBe(true)
    await Promise.all(Array.from({ length: 250 }, (_, i) => writeFile(join(workspace, String(i)), '')))
    const page = await engine.list('workspace', '')
    expect(page.entries).toHaveLength(250)
    expect(page.nextCursor).toBeTruthy()
    expect(page.version).toBeTruthy()
    const legacy = await engine.list('workspace', '', undefined, false)
    expect(legacy.version).toBeUndefined()
    expect(legacy.nextCursor).toBe(legacy.entries.at(-1)!.name)
    const partial = await engine.list('workspace', '', legacy.entries[15]!.name, false)
    expect(partial.entries[0]).toEqual(legacy.entries[16])
    const directories = [{ path: '', version: page.version! }]
    expect(await engine.checkDirectories('workspace', directories)).toEqual([true])
    await killHelper(child)
    expect(engine.hasRegisteredRoot('workspace', workspace, false)).toBe(false)
    expect(await engine.checkDirectories('workspace', directories)).toEqual([false])
    await expect(engine.list('workspace', '', page.nextCursor!)).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
    const fresh = await engine.list('workspace', '')
    expect(fresh.version).not.toBe(page.version)
    const final = await engine.list('workspace', '', fresh.nextCursor!)
    expect(final.version).toBe(fresh.version)
    expect(final.entries.map(entry => entry.name)).toEqual(['note.txt'])
    expect(final.nextCursor).toBeNull()
    expect(await engine.list('workspace', '', fresh.nextCursor!)).toEqual(final)
    await engine.revoke('workspace')
    await expect(engine.checkDirectories('workspace', directories)).rejects.toMatchObject({ code: 'FILE_PERMISSION_REVOKED' })
  })

  it('preserves an applied write whose response was lost, without replaying it on a later read', async () => {
    const { engine, child, workspace } = await nativeEngine()
    const operationId = randomUUID()
    const applied = Promise.withResolvers<void>()
    const receivers = child.stdout.listeners('data')
    child.stdout.removeAllListeners('data')
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString()
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        const frame = buffer.slice(0, end + 1)
        buffer = buffer.slice(end + 1)
        const response = JSON.parse(frame)
        if (response.id && response.result?.operationId === operationId) {
          expect(response.result.status).toBe('applied')
          applied.resolve()
        }
        else {
          for (const receive of receivers)
            receive.call(child.stdout, Buffer.from(frame))
        }
      }
    })
    const interrupted = engine.mutate({ operationId, root: 'workspace', path: 'note.txt', action: { kind: 'write', text: 'applied before disconnect' } }).catch(error => error)
    await applied.promise
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('applied before disconnect')
    await killHelper(child)
    expect(await interrupted).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    await writeFile(join(workspace, 'note.txt'), 'subsequent external edit')
    expect((await engine.read('workspace', 'note.txt')).text).toBe('subsequent external edit')
    expect(await engine.query(operationId)).toMatchObject({ operationId, status: 'applied' })
    expect((await engine.history('workspace')).filter(record => record.operationId === operationId)).toHaveLength(1)
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('subsequent external edit')
  })

  it('fails queued mutation/acquire without replay and retains the existing lease until its owner releases', async () => {
    const { engine, child, workspace } = await nativeEngine()
    const owner = randomUUID()
    const waiting = randomUUID()
    const operationId = randomUUID()
    const claims = [{ root: 'workspace', path: 'note.txt', subtree: false }]
    await engine.acquire(owner, claims)
    const commands = sentCommands(child)
    const mutation = engine.mutate({ operationId, root: 'workspace', path: 'note.txt', action: { kind: 'write', text: 'must not replay' } }).catch(error => error)
    const acquisition = engine.acquire(waiting, claims, true).catch(error => error)
    await vi.waitFor(() => {
      expect(commands.some(command => command.request?.operationId === operationId)).toBe(true)
      expect(commands.some(command => command.type === 'acquire' && command.leaseId === waiting)).toBe(true)
    })
    expect(await engine.query(operationId)).toBeNull()
    await killHelper(child)
    expect(await mutation).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    expect(await acquisition).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    await expect(engine.read('workspace', 'note.txt')).rejects.toThrow('FILE_ENGINE_ACTIVE_LEASES')
    await engine.release(owner)
    expect((await engine.read('workspace', 'note.txt')).text).toBe('original')
    expect(await engine.query(operationId)).toBeNull()
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('original')
    expect((await engine.mutate({ operationId: randomUUID(), root: 'workspace', path: 'note.txt', action: { kind: 'write', text: 'fresh' } })).status).toBe('applied')
  })

  it('cancels a blocked acquire on its original connection without losing the existing owner', async () => {
    const { engine, child } = await nativeEngine()
    const owner = randomUUID()
    const waiting = randomUUID()
    const claims = [{ root: 'workspace', path: '', subtree: true }]
    await engine.acquire(owner, claims)
    const commands = sentCommands(child)
    const controller = new AbortController()
    const acquisition = engine.acquire(waiting, claims, true, controller.signal).catch(error => error)
    await vi.waitFor(() => expect(commands.some(command => command.type === 'acquire' && command.leaseId === waiting)).toBe(true))
    controller.abort()
    expect(await acquisition).toMatchObject({ code: 'FILE_OPERATION_CANCELLED' })
    await engine.release(owner)
    const next = randomUUID()
    await engine.acquire(next, claims)
    await engine.release(next)
    expect((await engine.read('workspace', 'note.txt')).text).toBe('original')
  })

  it('does not turn a still-running external owner into a historical lease after helper death', async () => {
    const { engine, child } = await nativeEngine()
    const owner = randomUUID()
    await engine.acquire(owner, [{ root: 'workspace', path: '', subtree: true }], true)
    const external = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'pipe' })
    cleanup.push(async () => {
      if (external.exitCode === null && external.signalCode === null)
        await killHelper(external)
      await engine.release(owner)
    })
    await once(external, 'spawn')
    await killHelper(child)
    await expect(engine.ready()).rejects.toThrow('FILE_ENGINE_ACTIVE_LEASES')
    expect(external.exitCode).toBeNull()
    expect(external.signalCode).toBeNull()
    await killHelper(external)
    await engine.release(owner)
    expect((await engine.read('workspace', 'note.txt')).text).toBe('original')
    const next = randomUUID()
    await engine.acquire(next, [{ root: 'workspace', path: '', subtree: true }], true)
    await engine.release(next)
  })

  it('rejects a replaced root including concurrent access without poisoning another root', async () => {
    const { directory, engine, child, workspace } = await nativeEngine()
    const healthy = join(directory, 'healthy')
    await mkdir(healthy)
    await writeFile(join(healthy, 'note.txt'), 'healthy')
    await engine.register('healthy', healthy)
    await killHelper(child)
    await rename(workspace, join(directory, 'previous-workspace'))
    await mkdir(workspace)
    await writeFile(join(workspace, 'note.txt'), 'replacement')
    const results = await Promise.allSettled([
      engine.read('workspace', 'note.txt'),
      engine.read('workspace', 'note.txt'),
      engine.read('healthy', 'note.txt'),
    ])
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { code: 'FILE_PERMISSION_REVOKED' } })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'FILE_PERMISSION_REVOKED' } })
    expect(results[2]).toMatchObject({ status: 'fulfilled', value: { text: 'healthy' } })
    await expect(engine.register('workspace', workspace)).rejects.toThrow('FILE_PERMISSION_REVOKED')
    await expect(engine.mutate({ operationId: randomUUID(), root: 'healthy', path: 'note.txt', action: { kind: 'copy', destinationRoot: 'workspace', destination: 'copied.txt' } })).rejects.toThrow('FILE_PERMISSION_REVOKED')
    expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('replacement')
    expect((await engine.mutate({ operationId: randomUUID(), root: 'healthy', path: 'note.txt', action: { kind: 'write', text: 'still healthy' } })).status).toBe('applied')
  })

  it('keeps an offline root isolated and rechecks it when the original directory returns', async () => {
    const { directory, engine, child, workspace } = await nativeEngine()
    const healthy = join(directory, 'healthy')
    await mkdir(healthy)
    await writeFile(join(healthy, 'note.txt'), 'healthy')
    await engine.register('healthy', healthy)
    const offline = join(directory, 'offline')
    await killHelper(child)
    await rename(workspace, offline)
    expect((await engine.read('healthy', 'note.txt')).text).toBe('healthy')
    await expect(engine.read('workspace', 'note.txt')).rejects.toThrow('FILE_IO_FAILED')
    await rename(offline, workspace)
    expect((await engine.read('workspace', 'note.txt')).text).toBe('original')
  })

  it('does not restore explicitly revoked authority after restart', async () => {
    const { engine, child, workspace } = await nativeEngine()
    await engine.revoke('workspace')
    await killHelper(child)
    await expect(engine.read('workspace', 'note.txt')).rejects.toThrow('FILE_PERMISSION_REVOKED')
    await expect(engine.register('workspace', workspace)).rejects.toThrow('FILE_PERMISSION_REVOKED')
    await engine.register('new-authority', workspace)
    expect((await engine.read('new-authority', 'note.txt')).text).toBe('original')
  })

  it.skipIf(process.platform === 'win32')('bounds disposal of a stopped real helper and confirms its forced exit', async () => {
    const { engine, child } = await nativeEngine()
    expect(child.kill('SIGSTOP')).toBe(true)
    const commands = sentCommands(child)
    const interrupted = engine.query(randomUUID()).catch(error => error)
    await vi.waitFor(() => expect(commands.some(command => command.type === 'query')).toBe(true))
    await engine.dispose()
    expect(child.signalCode).toBe('SIGKILL')
    expect(await interrupted).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    await expect(engine.ready()).rejects.toThrow('FILE_ENGINE_UNAVAILABLE')
  })

  it('shuts down with a blocked acquire, rejects the pending request and leaves no owned helper', async () => {
    const { engine, child } = await nativeEngine()
    const owner = randomUUID()
    const waiting = randomUUID()
    const claims = [{ root: 'workspace', path: '', subtree: true }]
    await engine.acquire(owner, claims)
    const commands = sentCommands(child)
    const acquisition = engine.acquire(waiting, claims).catch(error => error)
    await vi.waitFor(() => expect(commands.some(command => command.leaseId === waiting)).toBe(true))
    await Promise.all([engine.dispose(), engine.dispose()])
    expect(await acquisition).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    await expect(engine.ready()).rejects.toThrow('FILE_ENGINE_UNAVAILABLE')
    await engine.release(owner)
  })
})

// Transport-only fixture: it models protocol/exit ordering, not native disk effects or atomicity.
class TransportChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  commands: Array<{ id: number, command: { type: string, key?: string, path?: string, operationId?: string } }> = []
  kill = vi.fn(() => true)
  closed = false
  respond = true
  shutdown = true

  constructor() {
    super()
    this.stdin.on('data', (frame: Buffer) => {
      const request = JSON.parse(frame.toString())
      this.commands.push(request)
      if (request.command.type === 'shutdown' && this.shutdown) {
        this.reply(request.id, null)
        queueMicrotask(() => this.close())
      }
      else if (request.command.type === 'register') {
        this.reply(request.id, { identity: 'transport-identity', path: request.command.path })
      }
      else if (this.respond && request.command.type === 'read') {
        this.reply(request.id, { text: 'transport-result', identity: 'transport-file', etag: '0'.repeat(64) })
      }
    })
  }

  connect(ready = true) {
    if (ready)
      queueMicrotask(() => this.stdout.write('{"event":"ready","version":2}\n'))
    return this as unknown as ChildProcessWithoutNullStreams
  }

  reply(id: number, result: unknown) {
    this.stdout.write(`${JSON.stringify({ id, result })}\n`)
  }

  close() {
    if (this.closed)
      return
    this.closed = true
    this.emit('close')
  }
}

function transportEngine(ready = true) {
  const transport = new TransportChild()
  vi.mocked(spawn).mockImplementationOnce(() => transport.connect(ready))
  const engine = new NativeFileEngine('/transport-only-journal', '/transport-only-helper')
  cleanup.push(async () => {
    transport.close()
    await engine.dispose().catch(() => {})
  })
  return { engine, transport }
}

describe('file protocol negotiation', () => {
  it('refuses undeclared features on a legacy engine without disrupting ordinary reads', async () => {
    const { engine } = transportEngine()
    await engine.register('root', '/root')
    expect(engine.resourceSession.native).toBe(false)
    await expect(engine.resourceIndex('root', 'skills')).rejects.toThrow('FILE_UNSUPPORTED')
    await expect(engine.readResources('root', [{ path: 'note' }], 1024)).rejects.toThrow('FILE_UNSUPPORTED')
    expect(() => engine.bindWorkspaceProgram('root', '/root')).toThrow('FILE_UNSUPPORTED')
    expect((await engine.read('root', 'file')).text).toBe('transport-result')
  })

  it('does not send versioned requests, trust detail hints or reuse a new cursor on a legacy helper', async () => {
    const { engine, transport } = transportEngine()
    await engine.register('root', '/root', true)
    expect(engine.resourceSession.directoryVersions).toBe(false)
    const pending = engine.list('root', 'src', 'old-name')
    await vi.waitFor(() => expect(transport.commands).toHaveLength(2))
    expect(transport.commands[1]!.command).toEqual({ type: 'list', root: 'root', path: 'src', cursor: 'old-name' })
    transport.reply(transport.commands[1]!.id, { entries: [], nextCursor: null })
    expect(await pending).toStrictEqual({ entries: [], nextCursor: null })
    expect(await engine.checkDirectories('root', [{ path: '', version: 'v' }, { path: 'src', version: 'old' }])).toEqual([false, false])
    await expect(engine.list('root', 'src', 'd/previous')).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' })
    expect(transport.commands).toHaveLength(2)
    const events: unknown[] = []
    engine.onDidChange(event => events.push(event))
    transport.stdout.write('{"event":"changed","roots":["root"],"details":[{"root":"root","changes":[{"kind":"content","path":"src/a"}]}]}\n')
    expect(events).toEqual([{ event: 'changed', roots: ['root'] }])
  })

  it('keeps root invalidations when details are missing, malformed or not scoped to those roots', async () => {
    const { engine, transport } = transportEngine(false)
    transport.stdout.write('{"event":"ready","version":2,"extensions":["directoryVersions"]}\n')
    await engine.register('root', '/root', true)
    const events: unknown[] = []
    engine.onDidChange(event => events.push(event))
    const detail = { root: 'root', changes: [{ kind: 'structure', path: 'src/renamed' }] }
    const message = { event: 'changed', roots: ['root'] }
    for (const details of [undefined, [detail, detail], [{ ...detail, root: 'other' }], ...['../private', '/outside', 'C:/private', 'x\\dir', ''].map(path => [{ root: 'root', changes: [{ kind: 'content', path }] }])]) {
      transport.stdout.write(`${JSON.stringify({ ...message, details })}\n`)
      expect(events.pop()).toEqual(message)
    }
    transport.stdout.write(`${JSON.stringify({ ...message, details: [detail] })}\n`)
    expect(events).toEqual([{ ...message, details: [detail] }])
  })

  it('rejects an invalid, interrupted or incomplete directory check rather than treating it as unchanged', async () => {
    const { engine, transport } = transportEngine(false)
    transport.stdout.write('{"event":"ready","version":2,"extensions":["directoryVersions"]}\n')
    await engine.register('root', '/root')
    const directories = [{ path: '', version: 'first' }, { path: 'nested', version: 'second' }]
    for (const invalid of [[], Array.from({ length: 129 }, () => directories[0]!), [{ path: '../outside', version: 'v' }]])
      await expect(engine.checkDirectories('root', invalid)).rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' })
    expect(transport.commands).toHaveLength(1)
    const pending = engine.checkDirectories('root', directories)
    const failed = expect(pending).rejects.toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    await vi.waitFor(() => expect(transport.commands).toHaveLength(2))
    expect(transport.commands[1]!.command).toEqual({ type: 'checkDirectories', root: 'root', directories })
    transport.kill.mockImplementationOnce(() => {
      transport.close()
      return true
    })
    transport.reply(transport.commands[1]!.id, [true])
    await failed
    expect(engine.hasRegisteredRoot('root', '/root', false)).toBe(false)
  })

  it('cancels a program on its original connection and interrupts a stalled transport that never responds', async () => {
    const { engine, transport } = transportEngine(false)
    transport.stdout.write('{"event":"ready","version":2,"extensions":["programs"]}\n')
    await engine.register('root', '/root')
    const stop = new AbortController()
    const running = engine.bindWorkspaceProgram('root', '/root')({ kind: 'stat', paths: ['note'] }, stop.signal)
    const interrupted = expect(running).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    await vi.waitFor(() => expect(transport.commands.at(-1)?.command.type).toBe('workspaceProgram'))
    const operationId = transport.commands.at(-1)!.command.operationId
    expect(operationId).toBeTruthy()
    transport.kill.mockImplementationOnce(() => {
      transport.close()
      return true
    })
    vi.useFakeTimers()
    stop.abort()
    await vi.advanceTimersByTimeAsync(4999)
    expect(transport.commands.at(-1)?.command).toEqual({ type: 'cancel', operationId })
    expect(transport.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await interrupted
    expect(transport.closed).toBe(true)
  })

  it('cannot dispatch a program on a replacement connection with a lost or missing lease', async () => {
    const { engine, transport } = transportEngine(false)
    const hello = '{"event":"ready","version":2,"extensions":["programs"]}\n'
    transport.stdout.write(hello)
    await engine.register('root', '/root')
    expect(() => engine.bindWorkspaceProgram('root', '/other')).toThrow('FILE_PERMISSION_REVOKED')
    const dispatch = engine.bindWorkspaceProgram('root', '/root')
    const operation = { kind: 'run' as const, program: 'example', args: [], write: ['file'] }
    const { signal } = new AbortController()
    await expect(dispatch(operation, signal)).rejects.toThrow('FILE_LEASE_INVALID')
    const lease = randomUUID()
    const acquired = engine.acquire(lease, [{ root: 'root', path: 'file', subtree: true }], true)
    await vi.waitFor(() => expect(transport.commands.at(-1)?.command.type).toBe('acquire'))
    transport.reply(transport.commands.at(-1)!.id, null)
    await acquired
    transport.close()
    await expect(dispatch(operation, signal, lease)).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    await engine.release(lease)
    const replacement = new TransportChild()
    vi.mocked(spawn).mockImplementationOnce(() => {
      queueMicrotask(() => replacement.stdout.write(hello))
      return replacement.connect(false)
    })
    await engine.register('root', '/root')
    await expect(dispatch(operation, signal, lease)).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    await expect(engine.bindWorkspaceProgram('root', '/root')(operation, signal, lease)).rejects.toThrow('FILE_LEASE_INVALID')
    expect(replacement.commands.map(({ command }) => command.type)).toEqual(['register'])
  })

  it.each([
    { search: true },
    { extensions: ['future', 'search'], extra: 1 },
  ])('negotiates search on each connection and ignores unknown extensions: %j', async (capabilities) => {
    const { engine, transport } = transportEngine(false)
    transport.stdout.write(`${JSON.stringify({ ...capabilities, version: 2, event: 'ready' })}\n`)
    const search = () => engine.search('root', {
      spaceId: 'space',
      directoryId: 'directory',
      revision: 1,
      path: '',
      session: randomUUID(),
      query: 'note',
      names: true,
      caseSensitive: false,
      regexp: false,
    }, [])
    const result = search()
    await vi.waitFor(() => expect(transport.commands[0]?.command.type).toBe('search'))
    transport.reply(transport.commands[0]!.id, { hits: [], limited: false })
    expect(await result).toEqual({ hits: [], limited: false })

    transport.close()
    const replacement = new TransportChild()
    vi.mocked(spawn).mockImplementationOnce(() => replacement.connect())
    await expect(search()).rejects.toThrow('FILE_UNSUPPORTED')
    expect(replacement.commands).toEqual([])
    expect((await engine.read('root', 'note')).text).toBe('transport-result')
    await engine.dispose()
  })

  it.each([
    '{"event":"changed","roots":[]}',
    '{"event":"ready","version":3}',
    '{"event":"ready","version":2,"extensions":[123]}',
    '{"event":"ready","version":2}\n{"event":"ready","version":2,"search":true}',
  ])('rejects a missing, invalid or repeated handshake: %s', async (frame) => {
    const { engine, transport } = transportEngine(false)
    const request = engine.ready()
    transport.stdout.write(`${frame}\n`)
    await expect(request).rejects.toThrow('FILE_ENGINE_INTERRUPTED')
    expect(transport.commands).toEqual([])
  })
})

describe('transport-only fault ordering', () => {
  it('retires an explicitly released lease after late close without retiring another live owner', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    await engine.register('root', '/transport-only-root')
    const ended = randomUUID()
    const active = randomUUID()
    for (const leaseId of [ended, active]) {
      const acquired = engine.acquire(leaseId, [{ root: 'root', path: leaseId, subtree: false }], true)
      await vi.waitFor(() => expect(transport.commands.at(-1)?.command.type).toBe('acquire'))
      transport.reply(transport.commands.at(-1)!.id, null)
      await acquired
      transport.commands.length = 0
    }
    transport.stdout.write('broken protocol\n')
    vi.useFakeTimers()
    const release = engine.release(ended).catch(error => error)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await release).toMatchObject({ code: 'FILE_ENGINE_STOP_TIMEOUT' })
    transport.close()
    await expect(engine.ready()).rejects.toThrow('FILE_ENGINE_ACTIVE_LEASES')
    await engine.release(active)
    const replacement = new TransportChild()
    vi.mocked(spawn).mockImplementationOnce(() => replacement.connect())
    vi.useRealTimers()
    expect((await engine.read('root', 'next')).text).toBe('transport-result')
    expect(replacement.commands.map(request => request.command.type)).toEqual(['register', 'read'])
    await engine.dispose()
  })

  it('allows owner cleanup through a full request queue and retains a release accounting error without a stale lease', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    await engine.register('root', '/transport-only-root')
    const owner = randomUUID()
    const acquired = engine.acquire(owner, [{ root: 'root', path: '', subtree: true }])
    await vi.waitFor(() => expect(transport.commands.at(-1)?.command.type).toBe('acquire'))
    transport.reply(transport.commands.at(-1)!.id, null)
    await acquired
    transport.respond = false
    const pending = Array.from({ length: 128 }, (_, index) => engine.read('root', String(index)).catch(error => error))
    await vi.waitFor(() => expect(transport.commands.filter(request => request.command.type === 'read')).toHaveLength(128))
    const release = engine.release(owner).catch(error => error)
    await vi.waitFor(() => expect(transport.commands.at(-1)?.command.type).toBe('release'))
    transport.stdout.write(`${JSON.stringify({ id: transport.commands.at(-1)!.id, error: 'FILE_IO_FAILED' })}\n`)
    expect(await release).toMatchObject({ code: 'FILE_IO_FAILED' })
    transport.close()
    expect((await Promise.all(pending)).every(error => error.code === 'FILE_ENGINE_INTERRUPTED')).toBe(true)
    const replacement = new TransportChild()
    vi.mocked(spawn).mockImplementationOnce(() => replacement.connect())
    expect((await engine.read('root', 'next')).text).toBe('transport-result')
    await engine.dispose()
  })

  it('bounds startup without sending business requests to an unready helper', async () => {
    vi.useFakeTimers()
    const { engine, transport } = transportEngine(false)
    const readiness = engine.ready().catch(error => error)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await readiness).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    expect(transport.kill).toHaveBeenCalledWith('SIGKILL')
    expect(transport.commands).toEqual([])
    transport.close()
    await engine.dispose()
  })

  it('does not time out a legitimate acquire wait, but terminates a malformed response before settling', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    await engine.register('root', '/transport-only-root')
    let settled = false
    const acquisition = engine.acquire(randomUUID(), [{ root: 'root', path: '', subtree: true }]).catch((error) => {
      settled = true
      return error
    })
    await vi.waitFor(() => expect(transport.commands.some(request => request.command.type === 'acquire')).toBe(true))
    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(transport.kill).not.toHaveBeenCalled()
    expect(settled).toBe(false)
    const request = transport.commands.find(request => request.command.type === 'acquire')!
    transport.reply(request.id, { invalid: 'acquire result' })
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.kill).toHaveBeenCalledWith('SIGKILL')
    expect(settled).toBe(false)
    transport.close()
    expect(await acquisition).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
  })

  it('does not settle interrupted I/O or restart before confirmed exit, and ignores old connection events', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    await engine.register('root', '/transport-only-root')
    transport.respond = false
    let settled = false
    const pending = engine.read('root', 'old').catch((error) => {
      settled = true
      return error
    })
    await vi.waitFor(() => expect(transport.commands.some(request => request.command.type === 'read')).toBe(true))
    transport.stdout.write('not json\n')
    expect(transport.kill).toHaveBeenCalledWith('SIGKILL')
    const before = vi.mocked(spawn).mock.calls.length
    const replacement = new TransportChild()
    vi.mocked(spawn).mockImplementationOnce(() => replacement.connect())
    const next = engine.read('root', 'new')
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(vi.mocked(spawn).mock.calls.length).toBe(before)
    transport.close()
    expect(await pending).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    expect((await next).text).toBe('transport-result')
    const events: unknown[] = []
    engine.onDidChange(event => events.push(event))
    transport.stdout.write('{"event":"changed","roots":["root"]}\n')
    transport.emit('error', new Error('late old error'))
    transport.emit('close')
    expect(events).toEqual([])
    expect(replacement.commands.map(request => request.command.type)).toEqual(['register', 'read'])
    expect((await engine.read('root', 'later')).text).toBe('transport-result')
    await engine.dispose()
    expect(replacement.closed).toBe(true)
  })

  it('kills a helper on stdin failure but waits for actual close before rejecting the request', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    transport.respond = false
    let settled = false
    const pending = engine.query(randomUUID()).catch((error) => {
      settled = true
      return error
    })
    await vi.waitFor(() => expect(transport.commands).toHaveLength(1))
    transport.stdin.emit('error', new Error('broken pipe'))
    expect(transport.kill).toHaveBeenCalledWith('SIGKILL')
    await Promise.resolve()
    expect(settled).toBe(false)
    transport.close()
    expect(await pending).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
  })

  it('bounds shutdown, reports unconfirmed termination and keeps I/O pending until exit evidence', async () => {
    const { engine, transport } = transportEngine()
    await engine.ready()
    transport.respond = false
    transport.shutdown = false
    let settled = false
    const pending = engine.query(randomUUID()).catch((error) => {
      settled = true
      return error
    })
    await vi.waitFor(() => expect(transport.commands).toHaveLength(1))
    vi.useFakeTimers()
    const disposal = engine.dispose().catch(error => error)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(transport.kill).toHaveBeenCalledWith('SIGKILL')
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await disposal).toMatchObject({ code: 'FILE_ENGINE_STOP_TIMEOUT' })
    expect(settled).toBe(false)
    transport.close()
    expect(await pending).toMatchObject({ code: 'FILE_ENGINE_INTERRUPTED' })
    await expect(engine.dispose()).resolves.toBeUndefined()
    await expect(engine.ready()).rejects.toThrow('FILE_ENGINE_UNAVAILABLE')
  })
})
