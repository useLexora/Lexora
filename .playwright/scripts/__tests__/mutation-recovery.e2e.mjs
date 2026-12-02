import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

const oldOperation = '11111111-1111-4111-8111-111111111111'
const deletedOperation = '22222222-2222-4222-8222-222222222222'
const unrelatedOperation = '33333333-3333-4333-8333-333333333333'

function seedRecovery(databasePath, { linkHistory = true, claim } = {}) {
  const database = new DatabaseSync(databasePath)
  const now = '2026-10-15T00:00:00.000Z'
  try {
    database.exec('PRAGMA foreign_keys = ON')
    for (const [id, title] of [['source', '此前的整理任务'], ['blocked', '新的写入任务'], ['unrelated', '其他任务']]) {
      database.prepare('INSERT INTO conversations (id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, title, `branch-${id}`, now, now)
      database.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, now)
      database.prepare(`INSERT INTO runs (id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at, completed_at)
        VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'chat', 'failed', ?, ?)`).run(`run-${id}`, id, `branch-${id}`, `input-${id}`, now, now)
      database.prepare('UPDATE execution_state SET cleanup_state = ? WHERE run_id = ?').run(id === 'blocked' ? 'clean' : 'degraded', `run-${id}`)
    }
    for (const [id, runId, resource] of [
      [oldOperation, 'run-source', '/example/shared/report.md'],
      [deletedOperation, 'deleted-run', '/example/shared/notes.md'],
      [unrelatedOperation, 'run-unrelated', '/example/shared/report.md'],
    ]) {
      database.prepare(`INSERT INTO run_mutation_leases (invocation_id, run_id, segment_id, claims_json, status, reason, created_at, updated_at, lifetime)
        VALUES (?, ?, ?, ?, 'hazard', 'MUTATION_INTERRUPTED', ?, ?, 'external')`).run(id, runId, `segment-${id}`, JSON.stringify([id === oldOperation && claim ? claim : { kind: 'file', canonicalPath: resource }]), now, now)
      database.prepare('INSERT INTO run_mutation_processes (invocation_id, process_id, settlement, updated_at) VALUES (?, ?, \'unknown\', ?)')
        .run(id, JSON.stringify({ kind: 'legacy-process', pid: 123456, job: 'not-user-facing', checkpoint: 'not-user-facing' }), now)
      if (linkHistory && id !== unrelatedOperation) {
        database.prepare(`INSERT INTO run_mutation_evidence (invocation_id, kind, outcome, reason, actor, related_run_id, created_at)
          VALUES (?, 'observed', 'unknown', 'WRITE_BLOCKED', 'system', 'run-blocked', ?)`).run(id, now)
      }
    }
  }
  finally { database.close() }
}

function readRecovery(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return {
      leases: database.prepare('SELECT invocation_id, status, reason FROM run_mutation_leases ORDER BY invocation_id').all(),
      decisions: database.prepare('SELECT invocation_id, kind, outcome, actor FROM run_mutation_evidence WHERE kind = \'waived\' ORDER BY sequence').all(),
      runs: database.prepare('SELECT id, conversation_id, status FROM runs ORDER BY id').all(),
      associations: database.prepare('SELECT invocation_id, related_run_id, reason FROM run_mutation_evidence WHERE related_run_id IS NOT NULL ORDER BY sequence').all(),
      processes: database.prepare('SELECT invocation_id, settlement FROM run_mutation_processes ORDER BY invocation_id').all(),
    }
  }
  finally { database.close() }
}

async function openTask(page, id) {
  const task = page.locator(`[data-task-id="${id}"]`)
  await task.locator('.desktop-task-sidebar__task').click()
  await expect(task).toHaveClass(/is-active/)
  await expect(page.locator('.desktop-chat-composer__prosemirror:visible')).toBeVisible()
}

async function expectNoMutationReview(page) {
  const task = page.locator('.desktop-chat-page:visible')
  await expect(task).not.toContainText(/此前操作有待核对|此前部分操作的收尾情况尚未确认|标记已核对并接受风险/)
  await expect(page.getByRole('dialog').filter({ hasText: '接受风险' })).toHaveCount(0)
}

test('opening tasks linked by legacy evidence preserves history without creating a review or resolving the old operation', async ({ buddy }) => {
  const instance = await buddy.createInstance('mutation-recovery')
  const databasePath = path.join(instance.home, 'buddy/buddy.sqlite3')
  await instance.launch()
  await instance.stop()
  seedRecovery(databasePath)
  const before = readRecovery(databasePath)
  expect(before.associations).toHaveLength(2)
  for (let start = 0; start < 2; start++) {
    const { page, diagnostics } = await instance.launch()
    if (!start) {
      await page.evaluate(async () => {
        const api = window.lexoraDesktop.localChat
        const { defaultBuddyId } = await api.buddies.list()
        for (const id of ['source', 'blocked', 'unrelated']) {
          await api.conversations.addMember(id, defaultBuddyId)
          await api.conversations.setBuddy(id, defaultBuddyId)
        }
      })
    }
    for (const id of ['blocked', 'source', 'unrelated']) {
      await openTask(page, id)
      await expectNoMutationReview(page)
    }
    expect(readRecovery(databasePath)).toEqual(before)
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
    await instance.stop()
  }
})

for (const claimKind of ['file', 'host']) {
  test(`new writes overlapping an old ${claimKind} resource finish without cross-task review, release or replay after restart`, async ({ buddy }, testInfo) => {
    test.setTimeout(180_000)
    const requests = []
    const serverErrors = []
    const server = createServer((request, response) => {
      void (async () => {
        if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
          response.writeHead(404).end()
          return
        }
        const chunks = []
        for await (const chunk of request)
          chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        requests.push(body)
        const current = body.messages.slice(body.messages.findLastIndex(message => message.role === 'user') + 1)
        const completedWrite = current.some(message => message.tool_calls?.some(call => call.function.name === 'write'))
        const shouldWrite = body.tools?.some(tool => tool.function.name === 'write') && !completedWrite
        const content = JSON.stringify(body.messages.findLast(message => message.role === 'user')).includes('second-write')
          ? 'second-write\n'
          : 'first-write\n'
        const delta = shouldWrite
          ? { tool_calls: [{ index: 0, id: `write-${requests.length}`, type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'report.md', content }) } }] }
          : { content: '本次写入已完成。' }
        const common = { id: `recovery-${requests.length}`, model: body.model, object: 'chat.completion.chunk', created: 1 }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: shouldWrite ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 12, total_tokens: 44 } })}\n\n`)
        response.end('data: [DONE]\n\n')
      })().catch((error) => {
        serverErrors.push(String(error))
        response.writeHead(500).end('Local Provider scenario failed')
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const instance = await buddy.createInstance(`mutation-overlap-${claimKind}`)
    const databasePath = path.join(instance.home, 'buddy/buddy.sqlite3')
    const workspace = path.join(instance.home, 'buddy/conversations/blocked/workspace')
    const target = path.join(workspace, 'report.md')
    try {
      await instance.launch()
      await instance.stop()
      await fs.mkdir(workspace, { recursive: true })
      seedRecovery(databasePath, {
        linkHistory: false,
        claim: claimKind === 'host' ? { kind: 'host' } : { kind: 'file', canonicalPath: target },
      })
      let desktop = await instance.launch()
      await useSyntheticCredentialStorage(desktop)
      let page = desktop.page
      await page.evaluate(async (baseUrl) => {
        const api = window.lexoraDesktop.localChat
        const providers = api.providers
        await providers.upsertCustom({ id: 'recovery-fixture', displayName: 'Recovery fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'recovery-fixture', name: 'Recovery fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
        const stop = providers.onAuthChallenge((challenge) => {
          if (challenge.providerId === 'recovery-fixture' && challenge.type === 'secret')
            void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
        })
        try {
          await providers.login('recovery-fixture', 'api_key')
        }
        finally { stop() }
        await providers.setDefaultModel({ providerId: 'recovery-fixture', modelId: 'recovery-fixture', reasoning: null })
        const { defaultBuddyId } = await api.buddies.list()
        await api.conversations.addMember('blocked', defaultBuddyId)
        await api.conversations.setBuddy('blocked', defaultBuddyId)
      }, `http://127.0.0.1:${server.address().port}/v1`)
      await openTask(page, 'blocked')
      expect(readRecovery(databasePath).associations).toEqual([])
      await expectNoMutationReview(page)

      async function send(content) {
        await page.locator('.desktop-chat-composer__prosemirror:visible').fill(`请将 report.md 写为 ${content}。`)
        const button = page.getByRole('button', { name: '发送消息', exact: true })
        await expect(button).toBeEnabled()
        await button.click()
      }
      async function settled(count, content) {
        await expect.poll(() => readRecovery(databasePath).runs.filter(run => run.conversation_id === 'blocked' && run.id !== 'run-blocked').map(run => run.status)).toEqual(Array.from({ length: count }).fill('completed'))
        expect(await fs.readFile(target, 'utf8')).toBe(content)
      }
      await send('first-write')
      await settled(1, 'first-write\n')
      await expectNoMutationReview(page)
      await send('second-write')
      await settled(2, 'second-write\n')
      await expectNoMutationReview(page)
      const completed = readRecovery(databasePath)
      expect(completed.decisions).toEqual([])
      expect(completed.leases.find(lease => lease.invocation_id === oldOperation)).toMatchObject({ status: 'hazard', reason: 'MUTATION_INTERRUPTED' })
      expect(completed.processes.find(process => process.invocation_id === oldOperation).settlement).toBe('unknown')
      expect(completed.associations).toEqual([])
      expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
      const requestCount = requests.length
      await instance.stop()
      desktop = await instance.launch()
      await useSyntheticCredentialStorage(desktop)
      page = desktop.page
      await openTask(page, 'blocked')
      await expect(page.locator('.buddy-chat-message.is-assistant').filter({ hasText: '本次写入已完成。' }).last()).toBeVisible()
      await expectNoMutationReview(page)
      expect(readRecovery(databasePath)).toEqual(completed)
      expect(requests).toHaveLength(requestCount)
      expect(await fs.readFile(target, 'utf8')).toBe('second-write\n')
      expect(serverErrors).toEqual([])
      expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
      await page.screenshot({ path: path.join(instance.artifactDirectory, 'overlap-restarted.png'), animations: 'disabled' })
      await testInfo.attach('overlap-audit', { body: JSON.stringify({ claimKind, completed }, null, 2), contentType: 'application/json' })
    }
    finally {
      await instance.stop()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
}
