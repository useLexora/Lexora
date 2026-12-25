import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import nodeRuntime from '../../../apps/buddy/platform/native/nodeRuntime.json' with { type: 'json' }
import { prepareNodeRuntime } from '../../../packaging/buddy/release/node-runtime.mjs'
import { readRunSession } from '../fixtures/session-tree.mjs'
import { createStandaloneService, serviceEnvironment } from '../fixtures/standalone-service.mjs'
import { ROOT } from '../shared.mjs'

const originalInput = 'RECOVERY_ORIGINAL_INPUT'
const continueInput = 'RECOVERY_CONTINUE_SAME_BRANCH'
const answer = 'RECOVERY_FINISHED_ONCE'

function provider(withWrite) {
  const requests = []
  let failure
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers.authorization, 'Bearer process-fixture-key')
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { messages } = JSON.parse(Buffer.concat(chunks).toString())
      const id = requests.push(messages)
      const last = messages.at(-1)
      const call = (name, id, args) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
      let delta
      if (id === 1) {
        assert.ok(JSON.stringify(last).includes(originalInput))
        if (!withWrite)
          return // Hold the first HTTP request until the service is killed.
        delta = call('write', 'write-once', { path: 'recovery.txt', content: 'WRITTEN_ONCE' })
      }
      else if (withWrite && id === 2) {
        assert.equal(last.tool_call_id, 'write-once')
        assert.match(JSON.stringify(last), /Successfully wrote/)
        delta = call('read', 'read-before-crash', { path: 'recovery.txt' })
      }
      else if (id === (withWrite ? 3 : 2)) {
        assert.ok(JSON.stringify(last).includes(continueInput))
        delta = withWrite ? call('read', 'read-after-crash', { path: 'recovery.txt' }) : { content: answer }
      }
      else {
        assert.ok(withWrite && id === 4, 'Unexpected additional provider request')
        assert.equal(last.tool_call_id, 'read-after-crash')
        assert.match(JSON.stringify(last.content), /KEEP/)
        delta = { content: answer }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const common = { id: `recovery-${id}`, model: 'fixture-model', object: 'chat.completion.chunk', created: 1 }
      const send = (delta, finishReason = null) => response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`)
      send({ role: 'assistant', ...delta })
      send({}, delta.tool_calls ? 'tool_calls' : 'stop')
      response.end('data: [DONE]\n\n')
    })().catch((error) => {
      failure ??= error
      response.writeHead(500).end('Fixture failed')
    })
  })
  return {
    server,
    requests,
    check() {
      if (failure)
        throw failure
    },
  }
}

// The native helper owns this separate journal exclusively. Inspect it only
// between service lifetimes, including after its parent exits abruptly.
async function writes(coreHome) {
  let rows
  await expect.poll(() => {
    let db
    try {
      db = new DatabaseSync(path.join(coreHome, 'file-operations/operations.sqlite'), { readOnly: true })
      rows = db.prepare('SELECT record FROM operations').all().map(row => JSON.parse(row.record)).filter(row => row.kind === 'write')
      return true
    }
    catch (error) {
      if (error.errcode !== 5)
        throw error
      return false
    }
    finally { db?.close() }
  }).toBe(true)
  return rows
}

function history(coreHome) {
  const db = new DatabaseSync(path.join(coreHome, 'buddy.sqlite3'), { readOnly: true })
  try {
    return {
      runs: db.prepare(`
        SELECT r.id, r.status, r.error_code, r.conversation_id, r.branch_id, r.thread_id, e.phase, e.cleanup_state
        FROM runs r LEFT JOIN execution_state e ON e.run_id = r.id ORDER BY r.rowid
      `).all(),
      messages: db.prepare('SELECT id, role, content_json FROM messages ORDER BY rowid').all(),
      tools: db.prepare(`
        SELECT event_type, payload_json FROM run_events
        WHERE event_type IN ('tool.started', 'tool.completed') ORDER BY rowid
      `).all().map(({ event_type, payload_json }) => [event_type, JSON.parse(payload_json).toolCallId]),
    }
  }
  finally { db.close() }
}

for (const withWrite of [true, false]) {
  test(withWrite ? 'service recovery keeps a completed write when killed during the next read' : 'service recovery closes a turn killed while awaiting its first model reply', async () => {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lexora-recovery-')))
    const coreHome = path.join(directory, 'buddy')
    const work = path.join(directory, 'work')
    const file = path.join(work, 'recovery.txt')
    const model = provider(withWrite)
    let service
    let gateway
    async function launch(execArgv) {
      const core = service.startCore({ execArgv })
      await core.ready()
      const management = core.connect('management', 'management')
      const product = core.connect('product', 'product')
      gateway = service.connectGateway(product, management)
      return { ...core, management, product }
    }
    async function shutdown(core) {
      gateway.dispose()
      gateway = undefined
      await expect(core.management.request('runtime.shutdown', {})).resolves.toEqual({ accepted: true })
      expect(await core.exited).toMatchObject({ code: 0 })
    }
    try {
      await fs.mkdir(work)
      model.server.listen(0, '127.0.0.1')
      await once(model.server, 'listening')
      const candidate = path.join(ROOT, 'apps/buddy/.output/build/service')
      const runtime = path.join(await prepareNodeRuntime(), nodeRuntime.targets[`${process.platform}-${process.arch}`].binary)
      const source = serviceEnvironment(directory)
      service = await createStandaloneService({ directory, coreHome, work, candidate, runtime, source })
      const first = await launch(withWrite ? ['--import', new URL('../fixtures/pause-service-read.mjs', import.meta.url).href] : [])
      const space = await service.createSpace(first.management, `http://127.0.0.1:${model.server.address().port}`)
      const command = await service.prepareTurn(gateway, originalInput, { spaceId: space.id })
      const accepted = await gateway.request('chat.startTurn', command)
      await expect.poll(async () => {
        model.check()
        const run = await first.product.request('runs.get', { runId: accepted.runId })
        if (!['running', 'queued'].includes(run.status))
          throw new Error(JSON.stringify({ run, requests: model.requests.length, history: history(coreHome) }))
        return withWrite ? first.messages.some(message => message.type === 'fixture-read-open') : model.requests.length === 1
      }, { timeout: 30000 }).toBe(true)
      gateway.dispose()
      gateway = undefined
      expect(first.child.kill('SIGKILL')).toBe(true)
      const crash = await first.exited
      expect(crash.signal === 'SIGKILL' || (process.platform === 'win32' && crash.code !== 0)).toBe(true)
      const before = history(coreHome)
      expect(before.runs).toMatchObject([{ id: accepted.runId, status: 'running' }])
      const original = readRunSession(directory, accepted.runId)
      let operations
      if (withWrite) {
        expect(before.tools).toEqual([['tool.started', 'write-once'], ['tool.completed', 'write-once'], ['tool.started', 'read-before-crash']])
        expect(original.records.filter(row => row.message?.toolCallId === 'write-once')).toMatchObject([{ message: { isError: false } }])
        operations = await writes(coreHome)
        expect(operations).toMatchObject([{ status: 'applied', source: expect.stringMatching(/recovery\.txt$/) }])
        expect(await fs.readFile(file, 'utf8')).toBe('WRITTEN_ONCE')
        await fs.writeFile(file, 'KEEP')
      }
      else {
        expect(before.messages.map(row => row.role)).toEqual(['user'])
        expect(before.tools).toEqual([])
      }

      const recovered = await launch()
      const interrupted = await recovered.product.request('runs.get', { runId: accepted.runId })
      expect(interrupted).toMatchObject({ status: 'failed', errorCode: 'RUNTIME_RESTARTED' })
      // Re-delivering an accepted command must only return the original receipt.
      await expect(gateway.request('chat.startTurn', command)).resolves.toMatchObject({ runId: accepted.runId })
      expect(model.requests).toHaveLength(withWrite ? 2 : 1)
      // Explicit continuation is a new turn on the original conversation branch.
      const resume = await service.prepareTurn(gateway, continueInput, interrupted)
      const next = await gateway.request('chat.startTurn', resume)
      expect(next.runId).not.toBe(accepted.runId)
      await expect.poll(async () => {
        model.check()
        const run = await recovered.product.request('runs.get', { runId: next.runId })
        return run.status
      }, { timeout: 30000 }).toBe('completed')
      model.check()
      const continuation = model.requests[withWrite ? 2 : 1]
      for (const text of [originalInput, continueInput])
        expect(continuation.filter(message => message.role === 'user' && JSON.stringify(message.content).includes(text))).toHaveLength(1)
      if (withWrite) {
        const receipts = continuation.filter(message => message.tool_call_id === 'write-once')
        expect(receipts).toMatchObject([{ role: 'tool', content: expect.stringContaining('Successfully wrote') }])
        const recovery = continuation.find(message => message.role === 'user' && JSON.stringify(message.content).includes('Host recovery record'))
        expect(JSON.stringify(recovery?.content)).toContain('read-before-crash')
        expect(JSON.stringify(recovery?.content)).not.toContain('write-once')
      }
      await shutdown(recovered)

      const after = history(coreHome)
      const { conversation_id, branch_id, thread_id } = before.runs[0]
      expect(after.runs).toMatchObject([
        { id: accepted.runId, status: 'failed', error_code: 'RUNTIME_RESTARTED', phase: 'closed' },
        { id: next.runId, status: 'completed', conversation_id, branch_id, thread_id, phase: 'closed' },
      ])
      expect(after.runs.map(row => row.cleanup_state)).not.toContain('pending')
      const users = after.messages.filter(row => row.role === 'user')
      expect(users.map(row => row.content_json)).toEqual([expect.stringContaining(originalInput), expect.stringContaining(continueInput)])
      expect(users[0]).toEqual(before.messages.find(row => row.role === 'user'))
      const answers = after.messages.filter(row => row.role === 'assistant').map(row => JSON.parse(row.content_json).text).filter(Boolean)
      expect(answers).toEqual([answer])
      const completed = readRunSession(directory, next.runId)
      expect(completed.locator).toBe(original.locator)
      expect(completed.records.filter(row => row.message?.role === 'assistant' && JSON.stringify(row.message.content).includes(answer))).toHaveLength(1)
      if (withWrite) {
        expect(after.tools).toEqual([...before.tools, ['tool.started', 'read-after-crash'], ['tool.completed', 'read-after-crash']])
        expect(await writes(coreHome)).toEqual(operations)
        expect(await fs.readFile(file, 'utf8')).toBe('KEEP')
      }

      const reopened = await launch()
      await expect(gateway.request('chat.startTurn', resume)).resolves.toMatchObject({ runId: next.runId })
      await expect(reopened.product.request('runs.get', { runId: next.runId })).resolves.toMatchObject({ status: 'completed' })
      await shutdown(reopened)
      model.check()
      expect(model.requests).toHaveLength(withWrite ? 4 : 2)
      expect(history(coreHome)).toEqual(after)
      expect(readRunSession(directory, next.runId)).toEqual(completed)
      const finalWrites = withWrite ? await writes(coreHome) : undefined
      const finalContent = withWrite ? await fs.readFile(file, 'utf8') : undefined
      if (withWrite) {
        expect(finalWrites).toEqual(operations)
        expect(finalContent).toBe('KEEP')
      }
      const report = test.info().outputPath('service-recovery.json')
      await fs.writeFile(report, JSON.stringify({
        crash: { signal: crash.signal, code: crash.code, during: withWrite ? 'read' : 'model' },
        modelRequests: model.requests.length,
        runs: after.runs,
        userMessages: users.length,
        answers,
        tools: after.tools,
        writes: finalWrites?.map(({ operationId, status }) => ({ operationId, status })),
        finalContent,
      }, null, 2))
      await test.info().attach('service-recovery.json', { path: report, contentType: 'application/json' })
    }
    finally {
      gateway?.dispose()
      await service?.dispose()
      model.server.closeAllConnections()
      await new Promise(resolve => model.server.close(resolve))
      await fs.rm(directory, { recursive: true, force: true })
    }
  })
}
