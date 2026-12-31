import type { ApplicationLogRecord } from '../../../../shared/diagnostics/applicationLog'
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { observeInferenceDiagnostics } from '../../../../platform/extensions/inferenceDiagnostics'
import { DesktopDiagnosticLogger } from '../../desktopDiagnostics'
import { createApplicationDiagnosticBundle } from '../applicationDiagnosticBundle'
import { ApplicationLogReader } from '../ApplicationLogReader'

function record(sequence: number, overrides: Partial<ApplicationLogRecord> = {}): ApplicationLogRecord {
  return { schemaVersion: 1, timestamp: '2026-09-24T00:00:00.000Z', elapsedMs: sequence, sequence, launchId: 'launch-current', appVersion: '0.8.7', platform: 'win32', collectorPid: 42, scope: 'local-service', level: 'error', event: 'run.failed', runId: 'run-fixture', errorCode: 'MODEL_STREAM_INCOMPLETE', ...overrides }
}

async function fixture(records: ApplicationLogRecord[]) {
  const directory = await createTemporaryDirectory('lexora-diagnostic-bundle-')
  const file = join(directory, 'application.jsonl')
  await writeFile(file, `${records.map(record => JSON.stringify(record)).join('\n')}\n`)
  return { file, reader: new ApplicationLogReader(directory, 'launch-current', '/home/fixture') }
}

function unpack(bytes: Uint8Array) {
  const files = unzipSync(bytes)
  const records = (name: string) => strFromU8(files[name]!).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { manifest: JSON.parse(strFromU8(files['manifest.json']!)), errors: records('errors.jsonl'), context: records('context.jsonl'), files }
}

describe('application diagnostic bundles', () => {
  it('keeps the startup summary if a later page is unreadable without silently changing normal exports', async () => {
    const hostLaunchId = crypto.randomUUID()
    const { reader } = await fixture(Array.from({ length: 102 }, (_, index) => record(index + 1, { launchId: hostLaunchId })))
    const query = reader.query.bind(reader)
    reader.query = async (input) => {
      if (input.page === 2)
        throw new Error('private log path')
      return query(input)
    }
    const summary = { stage: 'open_desktop', outcome: 'startup_failed', parentOperationId: crypto.randomUUID(), hostLaunchId, failure: { code: 'ERR_SQLITE_ERROR', sqliteCode: 776 } } as const
    const bundle = await createApplicationDiagnosticBundle(reader, hostLaunchId, undefined, summary)
    const { manifest, files } = unpack(bundle!.bytes)
    expect(JSON.parse(strFromU8(files['startup.json']!))).toEqual(summary)
    expect(manifest.coverage).toEqual({ limited: true, reasons: ['host_logs_unavailable'] })
    await expect(createApplicationDiagnosticBundle(reader, hostLaunchId)).rejects.toThrow('private log path')
  })

  it('retains platform host disconnect metadata in the application log and export', async () => {
    const directory = await createTemporaryDirectory('lexora-host-disconnect-')
    const logger = new DesktopDiagnosticLogger({ directory, appVersion: '0.22.0', userHome: '/fixture' })
    const fact = {
      scope: 'desktop',
      level: 'error',
      event: 'platform_host.connection_closed',
      component: 'desktop.platform_host',
      generation: crypto.randomUUID(),
      rpcDisconnect: { reason: 'SERVICE_WRITE_QUEUE_LIMIT', frameBytes: 65536, pendingWriteBytes: 4136960, pendingBinaryBytes: 0, lastSentMethod: 'host.sandbox.output' },
    } as const
    expect(logger.record(fact)).toBe(true)
    expect(logger.record({ ...fact, rpcDisconnect: { ...fact.rpcDisconnect, lastSentMethod: '/fixture/private' } })).toBe(false)
    await logger.close()
    const reader = new ApplicationLogReader(directory, logger.launchId, '/fixture')
    const bundle = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(bundle.errors).toContainEqual(expect.objectContaining(fact))
  })

  it('makes native inference facts available to log queries and exports without raw stderr or private data', async () => {
    const directory = await createTemporaryDirectory('lexora-inference-diagnostic-bundle-')
    const logger = new DesktopDiagnosticLogger({ directory, appVersion: '0.21.0', userHome: '/fixture' })
    const stderr = new PassThrough()
    const operationId = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    observeInferenceDiagnostics(stderr, 'fixture.inference', operationId, event => logger.record({ ...event, scope: 'desktop' }))
    const facts = { engine: { name: 'llama.cpp', version: 'b9999' }, backend: { requested: 'cuda', observed: ['cuda'] }, device: [{ backend: 'cuda', index: 0 }], architecture: 'llama', offload: { layers: 32, total: 33 }, timings: { prompt: { tokens: 12, ms: 30 }, decode: { tokens: 4, ms: 40, tokensPerSecond: 100 } } }
    stderr.write('private stderr /fixture/private-model Bearer fixture-secret\n')
    stderr.write(`${JSON.stringify({ event: 'chat.gpu.done', id: requestId, ...facts, usage: { input: 12, output: 4 }, reason: 'stop', ms: 70, input: 'fixture-private-prompt' })}\n`)
    stderr.write(`${JSON.stringify({ event: 'chat.gpu.error', id: requestId, code: 'EXTENSION_INFERENCE_ENGINE_TOO_OLD', ...facts, path: '/fixture/private-model' })}\n`)
    stderr.end()
    await logger.close()
    const reader = new ApplicationLogReader(directory, logger.launchId, '/fixture')
    const page = await reader.query({ search: 'chat.gpu' })
    expect(page.skippedRecords).toBe(0)
    expect(page.records).toHaveLength(2)
    expect(page.records[0]).toMatchObject({ event: 'chat.gpu.error', operationId, requestId, extensionId: 'fixture.inference', errorCode: 'EXTENSION_INFERENCE_ENGINE_TOO_OLD', inference: facts })
    const bundle = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(bundle.errors).toHaveLength(1)
    expect(bundle.errors[0]).toMatchObject({ event: 'chat.gpu.error', inference: facts })
    expect(bundle.context.map(record => record.event)).toEqual(['chat.gpu.done', 'chat.gpu.error'])
    expect(bundle.context[0]).toMatchObject({ requestId, inference: { ...facts, usage: { input: 12, output: 4 }, reason: 'stop', ms: 70 } })
    expect(JSON.stringify({ page, errors: bundle.errors, context: bundle.context })).not.toMatch(/fixture-private|fixture-secret|\/fixture\//)
  })

  it('preserves space and directory identities through encoding, reading and export without admitting file details', async () => {
    const directory = await createTemporaryDirectory('lexora-space-diagnostic-bundle-')
    const logger = new DesktopDiagnosticLogger({ directory, appVersion: '0.9.2', userHome: '/fixture' })
    const identity = { spaceId: crypto.randomUUID(), directoryId: crypto.randomUUID(), operationId: crypto.randomUUID(), revision: 3 }
    const fact = { ...identity, scope: 'local-service', level: 'error', event: 'space.file.response_denied', sourceId: 'fixture-private-source', message: 'fixture-private-local-detail', payload: { text: 'fixture-private-body', path: '/fixture/private-file' } } as const
    expect(logger.record(fact)).toBe(true)
    expect(logger.record({ ...fact, spaceId: '/fixture/private-space' })).toBe(false)
    expect(logger.record({ ...fact, directoryId: '/fixture/private-directory' })).toBe(false)
    await logger.close()
    const reader = new ApplicationLogReader(directory, logger.launchId, '/fixture')
    const page = await reader.query({})
    expect(page.skippedRecords).toBe(0)
    const queried = page.records.find(record => record.event === fact.event)
    expect(queried).toMatchObject(identity)
    expect(queried).not.toHaveProperty('payload')
    const bundle = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(bundle.errors.find(record => record.event === fact.event)).toMatchObject(identity)
    expect(bundle.context.find(record => record.event === fact.event)).toMatchObject(identity)
    expect(JSON.stringify({ errors: bundle.errors, context: bundle.context })).not.toContain('fixture-private')
  })

  it('preserves safe renderer identities and version facts through encoding, reading and export alongside older rows', async () => {
    const directory = await createTemporaryDirectory('lexora-renderer-diagnostic-bundle-')
    const logger = new DesktopDiagnosticLogger({ directory, appVersion: '0.9.2', userHome: '/fixture' })
    const workingCopyId = crypto.randomUUID()
    const firstProducer = crypto.randomUUID()
    const secondProducer = crypto.randomUUID()
    const fact = { scope: 'desktop', level: 'error', event: 'workbench.copy.save_failed', workingCopyId, contentVersion: 3, savedVersion: 1, dirty: true, revision: 5, sourceSequence: 1, occurredAt: '2026-09-28T00:00:00.000Z' } as const
    expect(logger.record({ ...fact, producerInstanceId: firstProducer, sourceId: 'fixture-private-renderer' })).toBe(true)
    expect(logger.record({ ...fact, producerInstanceId: secondProducer })).toBe(true)
    expect(logger.record({ scope: 'desktop', level: 'info', event: 'app.ready' })).toBe(true)
    await logger.close()
    const reader = new ApplicationLogReader(directory, logger.launchId, '/fixture')
    const page = await reader.query({})
    expect(page.skippedRecords).toBe(0)
    expect(page.records).toHaveLength(3)
    const bundle = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(bundle.context.filter(record => record.workingCopyId === workingCopyId)).toMatchObject([
      { producerInstanceId: firstProducer, sourceSequence: 1, contentVersion: 3, savedVersion: 1, dirty: true, revision: 5 },
      { producerInstanceId: secondProducer, sourceSequence: 1, contentVersion: 3, savedVersion: 1, dirty: true, revision: 5 },
    ])
    expect(bundle.context.at(-1)).toMatchObject({ event: 'app.ready' })
    expect(JSON.stringify(bundle.context)).not.toContain('fixture-private')
    expect(bundle.context.some(record => 'sourceId' in record)).toBe(false)
  })

  it('keeps successful startup steps and the launch network failure when exporting a later incident', async () => {
    const { reader } = await fixture([
      record(1, { event: 'network.start_failed', runId: undefined, level: 'warn', errorCode: 'NETWORK_START_FAILED', failure: { kind: 'network_startup', operation: 'listen', systemCode: 'UNKNOWN', errno: -4094 } }),
      record(2, { timestamp: '2026-09-24T00:02:00.000Z', event: 'component.ready', component: 'runtime.database', level: 'info', runId: undefined, operationId: 'database-setup', errorCode: undefined }),
      record(3, { timestamp: '2026-09-24T00:02:01.000Z', event: 'run.failed' }),
    ])
    const { context } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 3 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2, 3])
    expect(context[0].failure).toEqual({ kind: 'network_startup', operation: 'listen', systemCode: 'UNKNOWN', errno: -4094 })
  })

  it('keeps upgrade checkpoint evidence in the diagnostic export', async () => {
    const failure = {
      kind: 'storage_history',
      step: 'checkpoints',
      reason: 'maintenance_pending',
      identityChanges: ['fileId', 'creationTime'],
      runId: '09f11898-9ca1-402b-bd38-a71d5fa85cc8',
      checkpointVersion: 3,
      checkpointLastSequence: 5,
      sourceEventCount: 4,
      projectedEventCount: 4,
      sourceLastSequence: 5,
      projectedLastSequence: 5,
      firstUnverifiedSequence: 3,
    } as const satisfies NonNullable<ApplicationLogRecord['failure']>
    const { reader } = await fixture([
      record(1, { runId: undefined, scope: 'desktop', operationId: 'upgrade-fixture', event: 'storage.migration.worker_failed', errorCode: 'MIGRATION_EVENT_GAP_UNVERIFIED', failure: { ...failure, identityChanges: [...failure.identityChanges] } }),
    ])
    const { errors, context } = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(errors[0]).toMatchObject({ errorCode: 'MIGRATION_EVENT_GAP_UNVERIFIED', failure })
    expect(context[0].failure).toEqual(failure)
  })

  it('exports related activity before and after errors without free-form content or unrelated user files', async () => {
    const { reader } = await fixture([
      record(1, { launchId: 'launch-history' }),
      record(1, { level: 'info', event: 'run.started' }),
      record(2, { sourceId: 'private-source', message: 'private message', error: { name: 'Error', message: 'private error', stack: 'private stack' } }),
      record(3, { level: 'info', event: 'run.started' }),
    ])
    const bundle = await createApplicationDiagnosticBundle(reader, 'current')
    const { manifest, errors, context, files } = unpack(bundle!.bytes)
    expect(Object.keys(files).sort()).toEqual(['context.jsonl', 'errors.jsonl', 'manifest.json', 'summary.txt'])
    expect(manifest).toMatchObject({ scope: { launch: 'launch-current' }, errors: { observed: 1, exported: 1, truncated: false } })
    expect(errors).toEqual([record(2)])
    expect(context.map(record => record.sequence)).toEqual([1, 2, 3])
    expect(context[0]).toMatchObject({ event: 'run.started', runId: 'run-fixture' })
    expect(JSON.stringify({ manifest, errors, context })).not.toContain('private')
    const history = unpack((await createApplicationDiagnosticBundle(reader, 'launch-history'))!.bytes)
    expect(history.manifest.scope.launch).toBe('launch-history')
    expect(history.errors).toHaveLength(1)
    expect(history.context.every(record => record.launchId === 'launch-history')).toBe(true)
  })

  it('bounds both collections and reports truncation and corrupt records, ignoring later appended events', async () => {
    const { reader, file } = await fixture(Array.from({ length: 240 }, (_, index) => record(index + 1)))
    await appendFile(file, 'invalid\n')
    let queried = false
    const bundle = await createApplicationDiagnosticBundle({ query: async (input) => {
      const page = await reader.query(input)
      if (!queried) {
        queried = true
        await appendFile(file, `${JSON.stringify(record(241))}\n`)
      }
      return page
    } }, 'all')
    const { manifest, errors, context } = unpack(bundle!.bytes)
    expect(manifest.errors).toMatchObject({ observed: 240, exported: 100, truncated: true })
    expect(manifest.snapshot).toMatchObject({ available: 240, scanned: 240, skippedRecords: 1, anchor: { sequence: 240 } })
    expect(manifest.context).toMatchObject({ matched: 240, exported: 240, truncated: false })
    expect(manifest.coverage).toEqual({ limited: true, reasons: ['error_limit', 'records_skipped'] })
    expect(errors).toHaveLength(100)
    expect(context).toHaveLength(240)
    expect(context.at(-1).sequence).toBe(240)
  })

  it('reports an expired context anchor without substituting unrelated recent events', async () => {
    const { reader, file } = await fixture(Array.from({ length: 101 }, (_, index) => record(index + 1)))
    const bundle = await createApplicationDiagnosticBundle({ query: async (input) => {
      const page = await reader.query(input)
      if (!input.anchor)
        await writeFile(file, `${JSON.stringify(record(102))}\n`)
      return page
    } }, 'current')
    const { manifest, context } = unpack(bundle!.bytes)
    expect(manifest.snapshot.anchorExpired).toBe(true)
    expect(manifest.snapshot.truncated).toBe(true)
    expect(context).toHaveLength(100)
    expect(context.some(record => record.sequence === 102)).toBe(false)
  })

  it('does not generate an empty diagnostic archive', async () => {
    const { reader } = await fixture([])
    expect(await createApplicationDiagnosticBundle(reader, 'current')).toBeNull()
  })

  it('exports recent activity even without errors', async () => {
    const { reader } = await fixture([record(1, { level: 'info', event: 'run.started', errorCode: undefined })])
    const bundle = await createApplicationDiagnosticBundle(reader, 'current')
    expect(bundle).toMatchObject({ errorCount: 0, contextCount: 1 })
    expect(unpack(bundle!.bytes).manifest.context.mode).toBe('recent-activity')
  })

  it('selects the full run across polling noise, including retries and recovery, without an unrelated run', async () => {
    const { reader } = await fixture([
      record(1, { level: 'info', event: 'run.started' }),
      ...Array.from({ length: 120 }, (_, index) => record(index + 2, { level: 'info', event: 'rpc.request.completed', method: 'chat.queue.list', runId: undefined })),
      record(122, { event: 'provider.request.failed', providerRequest: { operation: 'completion', api: 'openai-completions', responseObserved: true, status: 200, responseType: 'html' } }),
      record(123, { level: 'info', event: 'run.retry.started' }),
      record(124, { level: 'info', event: 'run.completed' }),
      record(125, { runId: 'run-other' }),
    ])
    const { context, errors, manifest } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 122 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 122, 123, 124])
    expect(errors).toHaveLength(1)
    expect(manifest.incidents[0]).toMatchObject({ runStartObserved: true, runEndObserved: true })
    expect(manifest.snapshot.omittedRoutineRecords).toBe(120)
    expect(JSON.stringify(context)).not.toContain('run-other')
    const missing = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 999 }))!.bytes)
    expect(missing.manifest.scope.selectedFound).toBe(false)
    expect(missing.context).toEqual([])
  })

  it('bounds large incidents while preserving both ends and declaring gaps', async () => {
    const { reader } = await fixture(Array.from({ length: 2100 }, (_, index) => record(index + 1, { level: index === 1000 ? 'error' : 'info' })))
    const { context, manifest } = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(context).toHaveLength(2000)
    expect(context[0].sequence).toBe(1)
    expect(context.at(-1).sequence).toBe(2100)
    expect(context.some(record => record.sequence === 1001)).toBe(true)
    expect(manifest.context.truncated).toBe(true)
    expect(manifest.coverage.reasons).toContain('context_limit')
  })

  it('centers the bounded scan around an older selected event instead of replacing it with recent incidents', async () => {
    const { reader } = await fixture(Array.from({ length: 6200 }, (_, index) => record(index + 1, { runId: index < 3 ? 'run-old' : 'run-new', level: index === 1 ? 'error' : 'info' })))
    const { context, manifest } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 2 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2, 3])
    expect(manifest.scope.selectedFound).toBe(true)
    expect(manifest.snapshot).toMatchObject({ truncated: true, available: 6200 })
    expect(manifest.snapshot.scanOffset).toBeGreaterThan(0)
  })

  it('caps recent distinct incident groups at ten and declares the internal limit only in the archive', async () => {
    const { reader } = await fixture(Array.from({ length: 12 }, (_, index) => record(index + 1, { runId: `run-${index}` })))
    const { manifest, files } = unpack((await createApplicationDiagnosticBundle(reader, 'current'))!.bytes)
    expect(manifest.incidents).toHaveLength(10)
    expect(manifest.limits.incidents).toBe(10)
    expect(manifest.incidentSelection).toEqual({ observed: 12, exported: 10, truncated: true })
    expect(manifest.coverage).toEqual({ limited: true, reasons: ['incident_limit'] })
    expect(strFromU8(files['summary.txt']!)).toContain('Limited coverage: yes - incident_limit')
  })

  it('resolves a selected RPC operation back to its run without including other runs or launches', async () => {
    const { reader } = await fixture([
      record(1, { level: 'info', event: 'run.started' }),
      record(2, { level: 'info', event: 'provider.request.started', operationId: 'operation-fixture' }),
      record(3, { event: 'provider.request.failed', operationId: 'operation-fixture' }),
      record(4, { event: 'run.failed' }),
      record(5, { event: 'rpc.request.failed', operationId: 'operation-fixture', runId: undefined }),
      record(6, { runId: 'run-other' }),
      record(7, { launchId: 'launch-history', operationId: 'operation-fixture' }),
    ])
    const { context, manifest } = unpack((await createApplicationDiagnosticBundle(reader, 'all', { launchId: 'launch-current', sequence: 5 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2, 3, 4, 5])
    expect(manifest.incidents[0]).toMatchObject({ runStartObserved: true, runEndObserved: true })
    expect(context.every(record => record.launchId === 'launch-current')).toBe(true)
  })

  it('joins sandbox host cleanup with the originating run through request identity', async () => {
    const { reader } = await fixture([
      record(1, { event: 'sandbox.requested', level: 'info', requestId: 'request-fixture', runId: 'run-fixture', errorCode: undefined }),
      record(2, { event: 'sandbox.supervisor.cleanup_failed', level: 'error', requestId: 'request-fixture', runId: undefined, operationId: undefined }),
    ])
    const { context } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 2 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2])
  })

  it('joins performance evidence to activity at sample time, preserving run and sandbox context without asserting causation', async () => {
    const activity = { level: 'info', errorCode: undefined } as const
    const performance = { ...activity, runId: undefined, operationId: 'performance-fixture', timestamp: '2026-09-24T00:10:00.000Z' }
    const { reader } = await fixture([
      record(1, { ...activity, event: 'run.started', timestamp: '2026-09-24T00:01:00.000Z' }),
      record(2, { ...activity, event: 'sandbox.requested', requestId: 'request-fixture', timestamp: '2026-09-24T00:02:00.000Z' }),
      record(3, { ...activity, event: 'run.completed', timestamp: '2026-09-24T00:05:10.000Z' }),
      record(4, { ...activity, event: 'sandbox.supervisor.released', runId: undefined, requestId: 'request-fixture', timestamp: '2026-09-24T00:05:11.000Z' }),
      record(5, { ...performance, event: 'performance.sample', performanceSample: { sampledAt: '2026-09-24T00:05:00.000Z', elapsedMs: 300000, collectionMs: 1, intervalMs: 5000, logicalCpuCount: 32, truncated: false, processes: [], proxy: { accepted: 0, reportedFailures: 0, opened: 0, closed: 0, active: 0 } } }),
      record(6, { ...performance, level: 'warn', event: 'performance.sustained_cpu' }),
      record(7, { ...activity, event: 'run.completed', runId: 'run-earlier', timestamp: '2026-09-24T00:02:00.000Z' }),
      record(8, { ...activity, event: 'run.started', runId: 'run-later', timestamp: '2026-09-24T00:14:00.000Z' }),
    ])
    const { context, errors, manifest } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 6 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2, 3, 4, 5, 6])
    expect(errors).toEqual([])
    expect(manifest.incidents[0]).toMatchObject({ association: 'identities-and-observation-window', runStartObserved: true, runEndObserved: true })
  })

  it('retains cumulative recorder losses per launch while keeping legacy counts unknown', async () => {
    const loss = { event: 'recorder.loss', level: 'warn', runId: undefined, errorCode: undefined } as const
    const { reader } = await fixture([
      record(1, { ...loss, recorderLoss: { dropped: 7, failed: 4 } }),
      record(2, { ...loss, recorderLoss: { dropped: 9, failed: 4 } }),
      record(3, { ...loss, producerInstanceId: 'b3827615-1bd4-4c61-8c1b-f15e6b648c73', recorderLoss: { dropped: 5, failed: 1 } }),
      record(1, { ...loss, launchId: 'launch-other', recorderLoss: { dropped: 3, failed: 2 } }),
      record(1, { ...loss, launchId: 'launch-legacy', message: 'private loss details' }),
    ])
    const { manifest, context, files } = unpack((await createApplicationDiagnosticBundle(reader, 'all'))!.bytes)
    expect(manifest.recorder).toMatchObject({ scope: 'scanned-records', lossObserved: true })
    expect(manifest.recorder.launches).toEqual(expect.arrayContaining([
      { launchId: 'launch-current', dropped: 9, failed: 4 },
      { launchId: 'launch-current', producerInstanceId: 'b3827615-1bd4-4c61-8c1b-f15e6b648c73', dropped: 5, failed: 1 },
      { launchId: 'launch-other', dropped: 3, failed: 2 },
      { launchId: 'launch-legacy', dropped: null, failed: null },
    ]))
    expect(context.find(record => record.launchId === 'launch-current' && record.sequence === 2).recorderLoss).toEqual({ dropped: 9, failed: 4 })
    expect(manifest.coverage).toEqual({ limited: true, reasons: ['recorder_loss'] })
    expect(strFromU8(files['summary.txt']!)).toContain('Limited coverage: yes - recorder_loss')
    expect(Object.values(files).map(bytes => strFromU8(bytes)).join('')).not.toContain('private')
  })

  it('keeps an explicitly selected run isolated from another run sharing its parent operation', async () => {
    const { reader } = await fixture([
      record(1, { level: 'info', event: 'run.started' }),
      record(2, { event: 'provider.request.failed', operationId: 'operation-shared' }),
      record(3, { event: 'provider.request.failed', operationId: 'operation-shared', runId: 'run-other' }),
      record(4, { event: 'run.failed' }),
    ])
    const { context } = unpack((await createApplicationDiagnosticBundle(reader, 'current', { launchId: 'launch-current', sequence: 2 }))!.bytes)
    expect(context.map(record => record.sequence)).toEqual([1, 2, 4])
  })

  it('exports only approved metadata even when the reader supplies additional local fields', async () => {
    const { reader } = await fixture([record(1)])
    const bundle = await createApplicationDiagnosticBundle({ query: async (input) => {
      const page = await reader.query(input)
      return { ...page, records: page.records.map(record => ({ ...record, message: 'private message', sourceId: 'private source', error: { name: 'Error', message: 'private error' }, localState: { path: '/private/path', credential: 'private credential' } })) }
    } }, 'current')
    const { errors, context, files } = unpack(bundle!.bytes)
    expect(errors).toEqual([record(1)])
    expect(context).toEqual([record(1)])
    expect(Object.values(files).map(bytes => strFromU8(bytes)).join('')).not.toContain('private')
  })
})
