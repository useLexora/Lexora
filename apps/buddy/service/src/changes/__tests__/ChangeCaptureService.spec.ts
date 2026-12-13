import type { DatabaseSync } from 'node:sqlite'
import type { ChangeCaptureEvent } from '../ChangeCaptureService'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { copySnapshot } from '../../../../platform/storage/copySnapshot'
import { writeStorageJson } from '../../../../platform/storage/storageFiles'
import { StorageLocationStore } from '../../../../platform/storage/StorageLocationStore'
import { prepareTestTurnRequest } from '../../storage/__tests__/composerDraftTestFixture'
import { BuddyDataPaths } from '../../storage/BuddyDataPaths'
import { openBuddyDatabase, openBuddyMigrationCandidate, openBuddySqliteDatabase } from '../../storage/database'
import { relocateDatabaseReferences } from '../../storage/relocateProfileReferences'
import { BUDDY_MIGRATION_SCHEMA_VERSION } from '../../storage/schema'
import { runStorageMigration } from '../../storage/StorageMigration'
import { createStorageSnapshot, snapshotDirectory } from '../../storage/StorageSnapshots'
import { ChangeCaptureService } from '../ChangeCaptureService'
import { createChangeSetRepository } from '../changeSetRepository'
import { parsePackedSnapshotPointer, resolveSnapshotFilePath } from '../changeSnapshotPack'
import { MutationCoordinator } from '../MutationCoordinator'

const databases: DatabaseSync[] = []
const directories: string[] = []

afterEach(async () => {
  for (const database of databases.splice(0)) {
    if (database.isOpen)
      database.close()
  }
  await Promise.all(directories.splice(0).map(path => rm(path, { force: true, recursive: true })))
})

describe('changeCaptureService', () => {
  it('retains root-child-root file ownership and permits duplicate provider tool IDs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-ownership-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const path = join(workspace, 'value.txt')
    await writeFile(path, 'A')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'').run()
    seedRun(database, 2)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    const mutations = new MutationCoordinator()
    for (const [index, [runId, text]] of [['run-1', 'B'], ['run-2', 'C'], ['run-1', 'D'], ['run-1', 'E']].entries()) {
      const lease = await mutations.acquire({ lifetime: 'runtime' as const, runId: runId!, invocationId: `invocation-${index}`, claims: [{ kind: 'file', canonicalPath: path }], signal: new AbortController().signal })
      const handle = await service.beginInvocation({ conversationId: 'conversation-1', cwd: workspace, grants: [{ root: workspace, canonicalRoot: workspace, grantId: 'workspace', kind: 'workspace' }], invocationId: lease.invocationId, runId: lease.runId, segmentId: lease.segmentId, toolCallId: 'provider-reused-id', toolName: index === 3 ? 'edit' : 'write', scope: { kind: 'files', paths: [path] } })
      await writeFile(path, text!)
      await service.finishInvocation(handle, { isError: false })
      lease.release()
    }
    await service.finalizeRun('run-1')
    await service.finalizeRun('run-2')
    expect((await service.getVisibleDetail('run-1')).files.map(file => [file.beforeText, file.afterText, file.source?.runId])).toEqual([['A', 'B', 'run-1'], ['C', 'E', 'run-1']])
    const files = (await service.getForRuns(['run-1', 'run-2'])).files
    expect(files.map(file => [file.beforeText, file.afterText, file.source?.runId])).toEqual([['A', 'B', 'run-1'], ['B', 'C', 'run-2'], ['C', 'E', 'run-1']])
    expect(files[2]?.source?.invocationIds).toEqual(['invocation-2', 'invocation-3'])
    expect(service.listSummariesForRuns(['run-1'])).toEqual([{
      changeSetId: 'run-1',
      conversationId: 'conversation-1',
      coverage: 'complete',
      coverageReasons: [],
      fileCount: 2,
      runId: 'run-1',
      status: 'completed',
      updatedAt: expect.any(String),
    }])
    expect(files[0]).toMatchObject({ changeType: 'modified', path: 'value.txt', preview: 'text' })
    mutations.dispose()
    await service.dispose()
  })

  it('marks a file capture partial when an unknown writer starts after finishing was requested', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-concurrent-'))
    directories.push(root)
    const path = join(root, 'shared.txt')
    await writeFile(path, 'before')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    const mutations = new MutationCoordinator()
    const signal = new AbortController().signal
    const file = await mutations.acquire({ runId: 'run-1', invocationId: 'file', claims: [{ kind: 'file', canonicalPath: path }], lifetime: 'runtime', signal })
    try {
      const handle = await service.beginInvocation({ conversationId: 'conversation-1', cwd: root, grants: [{ root, canonicalRoot: root, grantId: 'workspace', kind: 'workspace' }], invocationId: file.invocationId, runId: file.runId, segmentId: file.segmentId, toolCallId: 'write', toolName: 'write', scope: { kind: 'files', paths: [path] } })
      await writeFile(path, 'after')
      expect(file.hasConcurrentChanges()).toBe(false)
      const finished = service.finishInvocation(handle, { isError: false, hasConcurrentChanges: file.hasConcurrentChanges })
      const shell = await mutations.acquire({ runId: 'run-2', invocationId: 'shell', claims: [{ kind: 'tree', canonicalPath: root }], lifetime: 'external', coordination: 'observe', captureBoundary: true, signal })
      shell.release()
      expect(await finished).toEqual({ complete: false })
      expect(repository.findInvocation('file')?.status).toBe('partial')
      expect(await service.getForRuns(['run-1'])).toMatchObject({ coverage: 'partial', coverageReasons: ['untracked'], files: [{ beforeText: 'before', afterText: 'after' }] })
    }
    finally {
      file.release()
      await mutations.dispose()
      await service.dispose()
    }
  })

  it('keeps invocation scope after grant revocation and interrupts incomplete workspace capture on restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-invocation-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const path = join(workspace, 'value.txt')
    await writeFile(path, 'before')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    const grants = [{ root: workspace, canonicalRoot: workspace, grantId: 'temporary', kind: 'granted' as const }]
    const input = { conversationId: 'conversation-1', cwd: workspace, grants, invocationId: 'first', runId: 'run-1', segmentId: 'segment', toolCallId: 'same-id', toolName: 'write', scope: { kind: 'files' as const, paths: [path] } }
    const handle = await service.beginInvocation(input)
    grants.length = 0
    await writeFile(path, 'after')
    expect(await service.finishInvocation(handle, { isError: true })).toEqual({ complete: true })
    await expect(service.finishInvocation({ ...handle, runId: 'another-run' }, { isError: false })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    await service.beginInvocation({ ...input, invocationId: 'interrupted', grants: [{ root: workspace, canonicalRoot: workspace, grantId: 'workspace', kind: 'workspace' }], scope: { kind: 'untracked' } })
    await service.dispose()
    const recovered = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    await recovered.markInterrupted('run-1')
    expect(repository.findInvocation('interrupted')?.status).toBe('partial')
    expect(await recovered.getVisibleDetail('run-1')).toMatchObject({ coverage: 'partial', status: 'completed', files: [{ beforeText: 'before', afterText: 'after' }] })
    await recovered.dispose()
  })

  it('reports a committed capture even when count and partial coverage cannot be persisted', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-receipts-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const path = join(workspace, 'private.txt')
    await writeFile(path, 'private before')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    let failing = true
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), onListenerError: () => {}, repository: { ...repository, updateFileCount(...args) {
      if (failing)
        throw new Error('count failed')

      return repository.updateFileCount(...args)
    }, markPartial(...args) {
      if (failing)
        throw new Error('coverage failed')

      return repository.markPartial(...args)
    } } })
    const events: ChangeCaptureEvent[] = []
    service.onDidChange(() => {
      throw new Error('observer failed')
    })
    service.onDidChange(event => events.push(event))
    const input = { conversationId: 'conversation-1', runId: 'run-1', toolCallId: 'tool-1', toolName: 'edit' as const, cwd: workspace, grants: [{ root: workspace, canonicalRoot: workspace, grantId: 'grant-1', kind: 'workspace' as const }] }
    const handle = await service.beginInvocation({ ...input, invocationId: 'capture', segmentId: 'segment', scope: { kind: 'files', paths: [path] } })
    await writeFile(path, 'private after')
    await expect(service.finishInvocation(handle, { isError: false })).rejects.toMatchObject({ code: 'CHANGE_COVERAGE_UNCONFIRMED' })
    expect(repository.listCaptures(input.runId)[0]?.status).toBe('completed')
    await expect(service.markPartial(input)).rejects.toMatchObject({ code: 'CHANGE_COVERAGE_UNCONFIRMED' })
    expect(repository.findSetById(input.runId)?.coverage).toBe('complete')
    expect(events.map(event => event.kind)).toEqual(expect.arrayContaining(['set-created', 'capture-committed', 'coverage-unconfirmed']))
    failing = false
    await service.finishInvocation(handle, { isError: false })
    await service.markPartial(input)
    await service.markPartial(input)
    await service.finalizeRun(input.runId)
    await service.finalizeRun(input.runId)
    expect(events.filter(event => event.phase === 'after')).toHaveLength(1)
    expect(events.filter(event => event.kind === 'coverage-changed')).toHaveLength(1)
    expect(events.filter(event => event.kind === 'finalized')).toHaveLength(1)
    expect(await service.getVisibleDetail(input.runId)).toMatchObject({ coverage: 'partial', fileCount: 1, status: 'completed', files: [{ beforeText: 'private before', afterText: 'private after' }] })
    expect(JSON.stringify(events)).not.toContain(workspace)
    expect(JSON.stringify(events)).not.toContain('private')
    await service.dispose()
  })

  it('drains an accepted untracked invocation before finalization and rejects work after shutdown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-drain-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    const events: ChangeCaptureEvent[] = []
    service.onDidChange(event => events.push(event))
    const input = { conversationId: 'conversation-1', runId: 'run-1', invocationId: 'untracked', segmentId: 'segment', toolCallId: 'shell-1', toolName: 'bash', cwd: root, grants: [], scope: { kind: 'untracked' as const } }
    const before = service.beginInvocation(input)
    const finalized = service.finalizeRun(input.runId)
    const disposed = service.dispose()
    await Promise.all([before, finalized, disposed])
    expect(repository.findSetById(input.runId)).toMatchObject({ coverage: 'partial', status: 'completed' })
    expect(events.map(event => event.kind)).toEqual(['set-created', 'coverage-changed', 'finalized'])
    expect(events.map(event => event.revision)).toEqual([1, 2, 3])
    await expect(service.beginInvocation(input)).rejects.toThrow('CHANGE_CAPTURE_STOPPED')
  })

  it('records untracked effects only for executed invocations without attributing workspace files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-untracked-change-'))
    directories.push(root)
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository })
    const input = { cwd: root, conversationId: 'conversation-1', runId: 'run-1', toolCallId: 'shell', toolName: 'bash', grants: [{ root, canonicalRoot: root, grantId: 'workspace', kind: 'workspace' as const }], segmentId: 'segment', scope: { kind: 'untracked' as const } }
    const cancelled = await service.beginInvocation({ ...input, invocationId: 'cancelled' })
    await service.finishInvocation(cancelled, { isError: true, started: false })
    await service.finalizeRun('run-1')
    expect(repository.findSetById('run-1')).toMatchObject({ coverage: 'complete', coverageReasons: [], fileCount: 0 })
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'').run()
    seedRun(database, 2)
    const executed = await service.beginInvocation({ ...input, runId: 'run-2', invocationId: 'executed' })
    await writeFile(join(root, 'external.txt'), 'unattributed')
    expect(await service.finishInvocation(executed, { isError: false })).toEqual({ complete: false })
    await service.finalizeRun('run-2')
    expect(await service.getVisibleDetail('run-2')).toMatchObject({ coverage: 'partial', coverageReasons: ['untracked'], files: [], fileCount: 0 })
    await service.dispose()
  })

  it('preserves delivered legacy net diffs and isolates the requested history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-branch-changes-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const path = join(workspace, 'value.txt')
    await writeFile(path, 'initial')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    const service = new ChangeCaptureService({ paths: new BuddyDataPaths(root), repository: createChangeSetRepository(database) })
    for (const [index, text] of ['middle', 'final', 'initial'].entries()) {
      seedRun(database, index + 1)
      const input = { conversationId: 'conversation-1', cwd: workspace, runId: `run-${index + 1}`, toolCallId: `tool-${index}`, toolName: 'write' as const, grants: [{ root: workspace, canonicalRoot: workspace, grantId: 'workspace', kind: 'workspace' as const }] }
      const handle = await service.beginInvocation({ ...input, invocationId: input.toolCallId, segmentId: input.runId, scope: { kind: 'files', paths: [path] } })
      await writeFile(path, text)
      await service.finishInvocation(handle, { isError: false })
      await service.finalizeRun(input.runId)
      database.prepare('UPDATE run_file_change_captures SET invocation_id = NULL WHERE change_set_id = ?').run(input.runId)
      database.prepare('UPDATE runs SET status = \'completed\' WHERE id = ?').run(input.runId)
    }
    expect(await service.getForRuns(['run-1', 'run-2'])).toMatchObject({ files: [{ beforeText: 'initial', afterText: 'final' }] })
    expect(await service.getForRuns(['run-2'])).toMatchObject({ files: [{ beforeText: 'middle', afterText: 'final' }] })
    expect(await service.getForRuns(['run-1', 'run-2', 'run-3'])).toMatchObject({ files: [] })
    expect(await service.getForRuns([])).toMatchObject({ coverage: 'complete', files: [], status: 'completed' })
  })

  it('degrades a missing text snapshot instead of presenting an empty diff', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lexora-buddy-changes-missing-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const grants = [{ canonicalRoot: workspace, grantId: 'directory-1', kind: 'workspace' as const, root: workspace }]
    const path = join(workspace, 'hello.ts')
    await writeFile(path, 'before\n')
    const database = openBuddyDatabase({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({
      paths: new BuddyDataPaths(root),
      repository,
    })

    const handle = await service.beginInvocation({
      conversationId: 'conversation-1',
      cwd: workspace,
      grants,
      runId: 'run-1',
      invocationId: 'capture',
      segmentId: 'segment',
      scope: { kind: 'files', paths: [path] },
      toolCallId: 'tool-1',
      toolName: 'edit',
    })
    await writeFile(path, 'after\n')
    await service.finishInvocation(handle, { isError: false })
    await service.finalizeRun('run-1')
    const snapshotPath = repository.listCaptures('run-1')[0]?.before.snapshotPath
    expect(snapshotPath).toBeTruthy()
    await unlink(resolveSnapshotFilePath(snapshotPath!))

    await expect(service.getVisibleDetail('run-1')).resolves.toMatchObject({
      files: [{
        afterText: null,
        beforeText: null,
        preview: 'unavailable',
      }],
    })
  })

  it('deduplicates content-addressed snapshots while capturing and packs finalized runs cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-pack-live-'))
    directories.push(root)
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const file = join(workspace, 'code.ts')
    await writeFile(file, 'v1\n')
    const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database)
    const paths = new BuddyDataPaths(root)
    const repository = createChangeSetRepository(database)
    const service = new ChangeCaptureService({ paths, repository })
    const grants = [{ canonicalRoot: workspace, grantId: 'workspace', kind: 'workspace' as const, root: workspace }]

    for (const [index, next] of ['v2\n', 'v3\n', 'v2\n'].entries()) {
      const handle = await service.beginInvocation({
        conversationId: 'conversation-1',
        cwd: workspace,
        grants,
        invocationId: `inv-${index}`,
        runId: 'run-1',
        segmentId: 'seg-1',
        toolCallId: `tool-${index}`,
        toolName: 'edit',
        scope: { kind: 'files', paths: [file] },
      })
      await writeFile(file, next)
      await service.finishInvocation(handle, { isError: false })
    }

    // 3 edits produce 6 capture sides, but only 3 unique text versions exist on disk before finalize.
    const liveDir = paths.conversationChangesDirectory('conversation-1', 'run-1')
    expect((await readdir(liveDir)).sort()).toHaveLength(3)

    await service.finalizeRun('run-1')
    expect(await readdir(liveDir)).toHaveLength(3)
    await service.packPendingChangeSets()
    const packPath = parsePackedSnapshotPointer(repository.listCaptures('run-1')[0]!.before.snapshotPath!)!.packPath
    await expect(access(packPath)).resolves.toBeUndefined()
    await expect(access(liveDir)).rejects.toMatchObject({ code: 'ENOENT' })

    const captures = repository.listCaptures('run-1')
    expect(captures).toHaveLength(3)
    for (const capture of captures) {
      expect(parsePackedSnapshotPointer(capture.before.snapshotPath!)).toMatchObject({ packPath })
      expect(parsePackedSnapshotPointer(capture.after!.snapshotPath!)).toMatchObject({ packPath })
    }
    expect(await service.getVisibleDetail('run-1')).toMatchObject({
      fileCount: 1,
      files: [{ beforeText: 'v1\n', afterText: 'v2\n', preview: 'text' }],
    })
    await service.dispose()
  })

  it('resumes cleanup after a committed pointer switch and keeps the loose copy until the pack is readable', async () => {
    const f = await packFixture(['before'])
    const snapshots = f.repository.snapshots!
    const interrupted = new ChangeCaptureService({ paths: f.paths, repository: { ...f.repository, snapshots: { ...snapshots, commit(id, rewrites) {
      snapshots.commit(id, rewrites)
      throw new Error('interrupted after commit')
    } } } })
    await expect(interrupted.packChangeSet('run-1')).rejects.toThrow('interrupted after commit')
    await interrupted.dispose()
    const pack = resolveSnapshotFilePath(f.repository.listCaptures('run-1')[0]!.before.snapshotPath!)
    await rename(pack, `${pack}.offline`)
    const resumed = new ChangeCaptureService(f)
    await resumed.packPendingChangeSets()
    await expect(access(f.loose[0]!)).resolves.toBeUndefined()
    await rename(`${pack}.offline`, pack)
    expect(await resumed.packPendingChangeSets()).toMatchObject({ removedFiles: 1, failed: 0 })
    expect(snapshots.list('', 10)).toEqual([])
    expect((await resumed.getVisibleDetail('run-1')).files[0]?.beforeText).toBe('before')
    await resumed.dispose()
  })

  it('waits for accepted packing before purge and blocks admission for that conversation during removal', async () => {
    const f = await packFixture(['before'])
    const snapshots = f.repository.snapshots!
    const purged = Promise.withResolvers<void>()
    const service = new ChangeCaptureService({ paths: f.paths, repository: { ...f.repository, snapshots: { ...snapshots, commit(id, rewrites) {
      const committed = snapshots.commit(id, rewrites)
      void service.withConversationPurge('conversation-1', async () => {
        expect(snapshots.cleanup(id)).toEqual([])
        expect(await service.packChangeSet(id)).toMatchObject({ packed: false })
        await rm(f.paths.conversationDirectory('conversation-1'), { recursive: true })
      }).then(purged.resolve, purged.reject)
      return committed
    } } } })
    expect(await service.packChangeSet('run-1')).toMatchObject({ packed: true, removedFiles: 1 })
    await purged.promise
    await expect(access(f.paths.conversationDirectory('conversation-1'))).rejects.toMatchObject({ code: 'ENOENT' })
    await service.dispose()
  })

  it('does not collect foreign paths or remove a loose snapshot still referenced by another set', async () => {
    const f = await packFixture(['shared'])
    seedRun(f.database, 2)
    const source = f.repository.listCaptures('run-1')[0]!
    const first = f.repository.findSetById('run-1')!
    f.repository.ensureSet({ ...first, id: 'run-2', runId: 'run-2' })
    f.repository.createCapture({ ...source, changeSetId: 'run-2', id: 'cap-other', toolCallId: 'other' })
    const service = new ChangeCaptureService(f)
    expect(await service.packPendingChangeSets()).toMatchObject({ packed: 1, removedFiles: 0, deferredFiles: 1 })
    expect(f.repository.listCaptures('run-2')[0]!.before.snapshotPath).toBe(f.loose[0])
    await expect(access(f.loose[0]!)).resolves.toBeUndefined()
    expect((await service.getVisibleDetail('run-2')).files[0]?.beforeText).toBe('shared')
    await service.dispose()
  })

  it('restores packed previews from a task-only backup to a fresh profile without the source pack', async () => {
    const f = await packFixture(['historical diff'])
    const service = new ChangeCaptureService(f)
    await service.packPendingChangeSets()
    await service.dispose()
    f.database.close()
    const source = dirname(f.paths.root)
    const signal = new AbortController().signal
    const options = { signal, report: () => {} }
    const snapshot = await createStorageSnapshot(source, randomUUID(), signal, options.report, undefined, { scopes: ['tasks'], credentials: false })
    expect(snapshot.databaseVersion).toBe(BUDDY_MIGRATION_SCHEMA_VERSION)
    expect(snapshot.files.some(file => file.path.endsWith('.pack'))).toBe(true)
    const temp = await mkdtemp(join(tmpdir(), 'buddy-pack-restore-'))
    directories.push(temp)
    const root = join(temp, 'profile')
    const identity = { version: 1 as const, layoutVersion: 1 as const, dataId: randomUUID(), generation: randomUUID() }
    const databasePath = join(root, 'buddy/buddy.sqlite3')
    openBuddySqliteDatabase({ databasePath }).close()
    await writeStorageJson(join(root, 'storage.json'), identity)
    await copySnapshot(snapshotDirectory(source, snapshot.id), snapshotDirectory(root, snapshot.id), options)
    await rm(f.paths.conversationsDirectory, { recursive: true })
    const store = new StorageLocationStore(join(temp, 'bootstrap/location.json'), root)
    await store.write({ version: 1, activeRoot: root, identity, pending: null, history: [] })
    await store.request('restore', root, [], snapshot.id, ['tasks'])
    await runStorageMigration({ locationPath: store.path, defaultRoot: root, leaseDirectory: join(temp, 'locks'), legacySources: [] }, signal, options.report)
    const db = openBuddySqliteDatabase({ databasePath })
    databases.push(db)
    const restored = new ChangeCaptureService({ paths: new BuddyDataPaths(join(root, 'buddy')), repository: createChangeSetRepository(db) })
    expect((await restored.getVisibleDetail('run-1')).files[0]).toMatchObject({ beforeText: 'historical diff', preview: 'text' })
    await restored.dispose()
  })

  it('splits a completed set by encoded bytes without losing any preview', async () => {
    const texts = Array.from({ length: 10 }, (_, n) => `${n}${'a'.repeat(1024 * 1024 - 1)}`)
    const f = await packFixture(texts)
    const service = new ChangeCaptureService(f)
    expect(await service.packChangeSet('run-1')).toMatchObject({ packed: true, removedFiles: 10 })
    const packs = f.repository.listCaptures('run-1').map(row => resolveSnapshotFilePath(row.before.snapshotPath!))
    expect(new Set(packs).size).toBeGreaterThan(1)
    expect((await service.getVisibleDetail('run-1')).files.map(file => file.beforeText)).toEqual(texts)
    await service.dispose()
  })

  it('migrates legacy loose change snapshots in batches, handles missing files, and survives profile relocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'buddy-change-pack-migrate-'))
    directories.push(root)
    const profileA = join(root, 'profile-a')
    const profileB = join(root, 'profile-b')
    const pathsA = new BuddyDataPaths(join(profileA, 'buddy'))
    const database = openBuddyMigrationCandidate({ databasePath: ':memory:' })
    databases.push(database)
    seedRun(database, 1)
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'').run()
    seedRun(database, 2)
    database.prepare('UPDATE runs SET status = \'completed\' WHERE id = \'run-2\'').run()
    const repository = createChangeSetRepository(database)
    const now = '2026-08-28T00:00:00.000Z'

    const legacyDir1 = pathsA.conversationChangesDirectory('conversation-1', 'run-1')
    await mkdir(legacyDir1, { recursive: true })
    const before1 = pathsA.changeSnapshot('conversation-1', 'run-1', 'cap-1', 'before')
    const after1 = pathsA.changeSnapshot('conversation-1', 'run-1', 'cap-1', 'after')
    const before2 = pathsA.changeSnapshot('conversation-1', 'run-1', 'cap-2', 'before')
    const after2 = pathsA.changeSnapshot('conversation-1', 'run-1', 'cap-2', 'after')
    await writeFile(before1, 'alpha\n')
    await writeFile(after1, 'beta\n')
    await writeFile(before2, 'beta\n')
    await writeFile(after2, 'gamma\n')

    repository.ensureSet({ id: 'run-1', runId: 'run-1', conversationId: 'conversation-1', coverage: 'complete', status: 'completed', fileCount: 1, createdAt: now, updatedAt: now })
    repository.createCapture({
      id: 'cap-1',
      changeSetId: 'run-1',
      toolCallId: 't1',
      toolName: 'edit',
      relativePath: 'a.ts',
      directoryGrantId: 'workspace',
      canonicalPath: '/tmp/a.ts',
      before: { kind: 'text', sizeBytes: 6, hash: 'h1', snapshotPath: before1, redacted: false },
      after: { kind: 'text', sizeBytes: 5, hash: 'h2', snapshotPath: after1, redacted: false },
      status: 'completed',
      toolReportedError: false,
      createdAt: now,
      completedAt: now,
    })
    repository.createCapture({
      id: 'cap-2',
      changeSetId: 'run-1',
      toolCallId: 't2',
      toolName: 'edit',
      relativePath: 'a.ts',
      directoryGrantId: 'workspace',
      canonicalPath: '/tmp/a.ts',
      before: { kind: 'text', sizeBytes: 5, hash: 'h2', snapshotPath: before2, redacted: false },
      after: { kind: 'text', sizeBytes: 6, hash: 'h3', snapshotPath: after2, redacted: false },
      status: 'completed',
      toolReportedError: false,
      createdAt: now,
      completedAt: now,
    })

    // Second run has a missing loose file to verify ENOENT handling stops infinite retries.
    repository.ensureSet({ id: 'run-2', runId: 'run-2', conversationId: 'conversation-1', coverage: 'complete', status: 'completed', fileCount: 1, createdAt: now, updatedAt: now })
    repository.createCapture({
      id: 'cap-missing',
      changeSetId: 'run-2',
      toolCallId: 't3',
      toolName: 'edit',
      relativePath: 'missing.ts',
      directoryGrantId: 'workspace',
      canonicalPath: '/tmp/missing.ts',
      before: { kind: 'text', sizeBytes: 4, hash: 'h4', snapshotPath: pathsA.changeSnapshot('conversation-1', 'run-2', 'cap-missing', 'before'), redacted: false },
      after: { kind: 'missing', sizeBytes: null, hash: null, snapshotPath: null, redacted: false },
      status: 'completed',
      toolReportedError: false,
      createdAt: now,
      completedAt: now,
    })

    const serviceA = new ChangeCaptureService({ paths: pathsA, repository })
    expect(await serviceA.getVisibleDetail('run-1')).toMatchObject({
      files: [{ beforeText: 'alpha\n', afterText: 'gamma\n', preview: 'text' }],
    })

    const summary = await serviceA.packPendingChangeSets()
    expect(summary).toEqual({ checked: 2, packed: 1, removedFiles: 4, deferredFiles: 1, failed: 0 })
    expect(repository.snapshots!.list('', 10)).toEqual(['run-2'])
    expect(repository.listCaptures('run-2')[0]!.before.snapshotPath).toBe(pathsA.changeSnapshot('conversation-1', 'run-2', 'cap-missing', 'before'))
    await expect(access(legacyDir1)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(resolveSnapshotFilePath(repository.listCaptures('run-1')[0]!.before.snapshotPath!))).resolves.toBeUndefined()
    expect(await serviceA.getVisibleDetail('run-1')).toMatchObject({
      files: [{ beforeText: 'alpha\n', afterText: 'gamma\n', preview: 'text' }],
    })
    expect(await serviceA.getVisibleDetail('run-2')).toMatchObject({
      files: [{ beforeText: null, afterText: null, preview: 'unavailable' }],
    })
    const missing = repository.listCaptures('run-2')[0]!.before.snapshotPath!
    await mkdir(pathsA.conversationChangesDirectory('conversation-1', 'run-2'), { recursive: true })
    await writeFile(missing, 'recovered')
    expect((await serviceA.getVisibleDetail('run-2')).files[0]?.beforeText).toBe('recovered')
    expect(await serviceA.packPendingChangeSets()).toMatchObject({ packed: 1, deferredFiles: 0 })
    await serviceA.dispose()

    // Relocate profile directory and verify packed snapshot pointers continue to resolve.
    relocateDatabaseReferences(database, profileA, profileB)
    await rename(profileA, profileB)
    const serviceB = new ChangeCaptureService({ paths: new BuddyDataPaths(join(profileB, 'buddy')), repository })
    expect(await serviceB.getVisibleDetail('run-1')).toMatchObject({
      files: [{ beforeText: 'alpha\n', afterText: 'gamma\n', preview: 'text' }],
    })
    await serviceB.dispose()
  })
})

async function packFixture(texts: string[]) {
  const profile = await mkdtemp(join(tmpdir(), 'buddy-pack-'))
  directories.push(profile)
  const root = join(profile, 'buddy')
  const database = openBuddySqliteDatabase({ databasePath: join(root, 'buddy.sqlite3') })
  databases.push(database)
  seedRun(database)
  database.exec('UPDATE runs SET status = \'completed\' WHERE id = \'run-1\'')
  const paths = new BuddyDataPaths(root)
  const repository = createChangeSetRepository(database)
  const now = '2026-08-28T00:00:00.000Z'
  repository.ensureSet({ id: 'run-1', runId: 'run-1', conversationId: 'conversation-1', coverage: 'complete', status: 'completed', fileCount: texts.length, createdAt: now, updatedAt: now })
  await mkdir(paths.conversationChangesDirectory('conversation-1', 'run-1'), { recursive: true })
  const loose: string[] = []
  for (const [n, text] of texts.entries()) {
    const id = `cap-${n}`
    const path = paths.changeSnapshot('conversation-1', 'run-1', id, 'before')
    await writeFile(path, text)
    loose.push(path)
    repository.createCapture({ id, changeSetId: 'run-1', toolCallId: id, toolName: 'edit', relativePath: `${id}.txt`, directoryGrantId: 'workspace', canonicalPath: join(root, `${id}.txt`), before: { kind: 'text', sizeBytes: text.length, hash: id, snapshotPath: path, redacted: false }, after: { kind: 'missing', sizeBytes: null, hash: null, snapshotPath: null, redacted: false }, status: 'completed', toolReportedError: false, createdAt: now, completedAt: now })
  }
  return { database, paths, repository, loose }
}

function seedRun(database: DatabaseSync, index = 1): void {
  prepareTestTurnRequest(database, {
    attachmentBindings: [],
    branchId: 'branch-1',
    conversationId: 'conversation-1',
    createdAt: '2026-08-28T00:00:00.000Z',
    approvalPolicy: 'policy' as const,
    executionProfile: 'workspace_write',
    model: 'model-1',
    spaceId: null,
    provider: 'provider-1',
    requestFingerprint: 'fingerprint-1',
    requestId: `request-${index}`,
    runId: `run-${index}`,
    runInput: {
      attachmentIds: [],
      contextItems: [],
      prompt: 'hello',
      reasoning: null,
      serviceTier: null,
    },
    title: 'Conversation',
    userMessageContent: { attachmentIds: [], text: 'hello' },
    userMessageId: `message-${index}`,
  })
}
