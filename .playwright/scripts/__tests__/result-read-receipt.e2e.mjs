import path from 'node:path'
import { expect, test } from '../fixtures/electron.mjs'

const conversation = 'receipt-history'
const historical = 'receipt-A'
const latest = 'receipt-B'
const notice = 'Historical automation result'

// Only the persisted conversation/automation history is synthetic. The renderer,
// transcript pagination, IPC, notification projection and SQLite writes stay real.
async function seedHistory({ app, page, instance, separateBranch = false }) {
  await app.evaluate(({ app }, { file, conversation, historical, latest, notice, separateBranch }) => {
    if (app.getName() !== 'Lexora Buddy Test')
      throw new Error('Refusing to seed anything but the isolated test profile')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(file)
    const start = Date.now() - 3_600_000
    const at = i => new Date(start + i * 1000).toISOString()
    const branch = `branch-${conversation}`
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
      for (const id of [conversation, 'receipt-other']) {
        db.prepare('INSERT INTO conversations(id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, `branch-${id}`, at(0), at(200))
        db.prepare('INSERT INTO conversation_branches(id, conversation_id, created_at) VALUES (?, ?, ?)').run(`branch-${id}`, id, at(0))
      }
      const latestBranch = separateBranch ? 'later-sibling' : branch
      if (separateBranch)
        db.prepare('INSERT INTO conversation_branches(id, conversation_id, created_at) VALUES (?, ?, ?)').run(latestBranch, conversation, at(185))
      const message = db.prepare('INSERT INTO messages(id, conversation_id, branch_id, run_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      function insertMessage(id, role, text, time, runId = null, branchId = branch) {
        message.run(id, conversation, branchId, runId, role, JSON.stringify({ text }), at(time))
      }
      function addResult(id, time, status, branchId = branch) {
        const text = 'A separate paragraph in the original request.\n\n'.repeat(separateBranch ? 1 : 32)
        insertMessage(`prompt-${id}`, 'user', `Trigger ${id}\n\n${text}`, time, null, branchId)
        db.prepare(`INSERT INTO runs(id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at, completed_at, next_event_sequence)
          VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'chat', ?, ?, ?, ?)`).run(id, conversation, branchId, `prompt-${id}`, status, at(time), at(time + 2), status === 'failed' ? 2 : 3)
        const event = db.prepare('INSERT INTO run_events(run_id, sequence, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
        if (status === 'failed') {
          event.run(id, 1, 'run.failed', JSON.stringify({ errorCode: 'MODEL_REQUEST_FAILED' }), at(time + 2))
          return
        }
        const answer = `Final result ${id}`
        insertMessage(`answer-${id}`, 'assistant', answer, time + 1, id, branchId)
        event.run(id, 1, 'message.completed', JSON.stringify({ messageId: `answer-${id}`, role: 'assistant', phase: 'final_answer', content: { text: answer } }), at(time + 1))
        event.run(id, 2, 'run.completed', '{}', at(time + 2))
      }
      addResult(historical, 1, 'completed')
      for (let i = 5; i < 185; i++)
        insertMessage(`filler-${i}`, i % 2 ? 'user' : 'assistant', `Independent history message ${i}`, i)
      addResult(latest, 186, 'failed', latestBranch)
      const schedule = { kind: 'once', runAt: at(1) }
      const snapshot = { name: notice, prompt: 'Fixture scheduled task', spaceId: null, spaceContext: null, model: { mode: 'default' }, timing: { schedule, timezone: 'UTC', activeFrom: null, activeUntil: null } }
      db.prepare(`INSERT INTO automations(id, name, prompt, model_mode, schedule_kind, schedule_json, timezone, status, revision, created_at, updated_at)
        VALUES ('receipt-job', ?, ?, 'default', 'once', ?, 'UTC', 'completed', 1, ?, ?)`).run(notice, snapshot.prompt, JSON.stringify(schedule), at(0), at(3))
      db.prepare(`INSERT INTO automation_occurrences(id, automation_id, dedupe_key, trigger_kind, scheduled_for, automation_revision, execution_snapshot_json, status, queued_at, bound_at, finished_at, conversation_id, run_id)
        VALUES ('receipt-occurrence', 'receipt-job', 'receipt-occurrence', 'scheduled', ?, 1, ?, 'bound', ?, ?, ?, ?, ?)`).run(at(1), JSON.stringify(snapshot), at(1), at(1), at(3), conversation, historical)
      db.exec('COMMIT')
    }
    finally { db.close() }
  }, { file: path.join(instance.home, 'buddy/buddy.sqlite3'), conversation, historical, latest, notice, separateBranch })
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { profile: { userName: 'Receipt fixture' } } }))
  // Direct inserts bypass service change events. Materialize the initial
  // notification projection before mounting a fresh workbench for this fixture.
  await page.evaluate(() => window.lexoraDesktop.localChat.notifications.list())
  await page.reload()
  await expect(page.locator(`[data-task-id="${conversation}"] [data-mark-id="system:unread"]`)).toBeVisible()
}

// Gate replies, not return values: production still performs every lookup and write.
async function gateNavigation(app, stage) {
  await app.evaluate(({ ipcMain }, { stage, historical, conversation }) => {
    const gate = globalThis.receiptLookup = { reached: false, returned: false, olderPages: 0, receipts: [] }
    const acknowledge = 'lexora:buddy:task-marks:acknowledge-run-result'
    const persist = ipcMain._invokeHandlers.get(acknowledge)
    ipcMain.removeHandler(acknowledge)
    ipcMain.handle(acknowledge, async (event, input) => {
      gate.receipts.push(input)
      return persist(event, input)
    })
    const pending = new Promise(resolve => gate.release = resolve)
    for (const [step, channel] of [['lookup', 'lexora:buddy:runs:get'], ['pagination', 'lexora:buddy:conversations:list-timeline']]) {
      const original = ipcMain._invokeHandlers.get(channel)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, input) => {
        const value = await original(event, input)
        const match = step === 'lookup'
          ? input.runId === historical
          : input.conversationId === conversation && (input.cursor || input.anchorMessageId === `prompt-${historical}`)
        if (match && step === 'pagination')
          gate.olderPages++
        if (match && stage === step) {
          gate.reached = true
          await pending
          gate.returned = true
        }
        return value
      })
    }
  }, { stage, historical, conversation })
}

function attention(page) {
  return page.evaluate(async ([id, run]) => {
    const api = window.lexoraDesktop.localChat
    const [state] = await api.taskMarks.states([id])
    const notifications = await api.notifications.list()
    return { latest: state.resultRunId, unread: state.unread, revision: state.readRevision, notice: notifications.items.find(item => item.action.runId === run)?.attention }
  }, [conversation, historical])
}

async function openFixture(buddy, stage = 'pagination') {
  const instance = await buddy.createInstance('result-receipt')
  const { app, page } = await instance.launch({ storageAuthority: 'sqlite' })
  await seedHistory({ app, page, instance })
  const initial = { latest, unread: true, revision: 0, notice: 'unseen' }
  await expect.poll(() => attention(page)).toEqual(initial)
  await gateNavigation(app, stage)
  await expect(page.locator('.n-badge:has(.desktop-app-sidebar__notification-trigger) sup:visible')).toHaveAttribute('title', '1')
  await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
  await page.locator('.desktop-notification-item.is-unseen').filter({ hasText: notice }).click()
  await expect.poll(() => app.evaluate(() => globalThis.receiptLookup.reached)).toBe(true)
  return { app, page, initial }
}

function result(page, id) {
  return page.locator(`[data-task-result-run-id="${id}"]`)
}

async function paintedFrames(page, count = 6) {
  await page.evaluate(n => new Promise((resolve) => {
    const tick = () => --n ? requestAnimationFrame(tick) : resolve()
    requestAnimationFrame(tick)
  }), count)
}

test('automation history reads only its foreground visible result, not the newer unread failure', async ({ buddy }, testInfo) => {
  const { app, page, initial } = await openFixture(buddy)
  const win = await app.browserWindow(page)
  const id = await win.evaluate(w => w.id)
  // Playwright enables focus emulation by default. Restore Chromium's native
  // focus semantics before exercising a second OS window on the test display.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  await expect(result(page, latest).first()).toBeInViewport()
  await expect(result(page, historical)).toHaveCount(0)
  await paintedFrames(page)
  expect(await attention(page)).toEqual(initial)

  // Move native focus to a different window (do not dispatch synthetic blur events).
  await app.evaluate(async ({ BrowserWindow }) => {
    const other = globalThis.receiptFocusWindow = new BrowserWindow({ width: 320, height: 200, show: false, webPreferences: { sandbox: true } })
    await other.loadURL('about:blank')
    other.show()
    other.focus()
  })
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
  await app.evaluate(() => globalThis.receiptLookup.release())
  await expect(result(page, historical).first()).toBeInViewport()
  expect(await attention(page)).toEqual(initial)

  // Keep the native window unfocused and move the user's reading position away
  // from BOTH results. Refocusing alone must not mark either one read.
  const viewport = page.locator('[data-chat-scroll-viewport]:visible')
  const oldTop = await viewport.evaluate((el) => {
    const old = el.scrollTop
    el.scrollTop += 3 * el.clientHeight
    return old
  })
  await expect(result(page, historical).first()).not.toBeInViewport()
  await app.evaluate(({ BrowserWindow }, id) => {
    globalThis.receiptFocusWindow.destroy()
    BrowserWindow.fromId(id).focus()
  }, id)
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
  await paintedFrames(page)
  await expect(result(page, latest).first()).not.toBeInViewport()
  expect(await attention(page)).toEqual(initial)

  await viewport.evaluate((el, top) => el.scrollTop = top, oldTop)
  await expect(result(page, historical).first()).toBeInViewport()
  const finalAnswer = page.locator(`[data-message-id="answer-${historical}"] .buddy-chat-message__body`)
  await expect(finalAnswer).toBeInViewport({ ratio: 1 })
  expect(await finalAnswer.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  })).toBe(true)
  await expect.poll(() => attention(page)).toEqual({ ...initial, notice: 'seen' })
  await expect(page.locator(`[data-task-id="${conversation}"] [data-mark-id="system:unread"]`)).toBeVisible()
  expect(await app.evaluate(() => globalThis.receiptLookup.olderPages)).toBeGreaterThan(0)
  expect(await app.evaluate(() => globalThis.receiptLookup.receipts)).toEqual([{ conversationId: conversation, resultRunId: historical, readRevision: 0 }])
  // The already-mounted notification bell must also update without reopening
  // (and thereby reloading) the notification center.
  await expect(page.locator('.n-badge:has(.desktop-app-sidebar__notification-trigger) sup:visible')).toHaveCount(0)
  const screenshot = testInfo.outputPath('historical-result-with-newer-task-unread.png')
  await page.screenshot({ path: screenshot })
  await testInfo.attach('historical-result-with-newer-task-unread', { path: screenshot, contentType: 'image/png' })
  // Explicit user navigation to the latest failed result now clears the task dot.
  await page.locator('.buddy-chat-return-to-latest:visible').click()
  await expect(result(page, latest).first()).toBeInViewport()
  await expect.poll(() => attention(page)).toEqual({ latest, unread: false, revision: 1, notice: 'seen' })
  expect(await app.evaluate(() => globalThis.receiptLookup.receipts.map(input => input.resultRunId))).toEqual([historical, latest])
})

test('reading ordinary history with the mouse clears the old notification but not the newer result on another branch', async ({ buddy }) => {
  const instance = await buddy.createInstance('passive-result-receipt')
  const { app, page } = await instance.launch({ storageAuthority: 'sqlite' })
  await seedHistory({ app, page, instance, separateBranch: true })
  // Observe, but never block, the normal task-opening path.
  await gateNavigation(app, null)
  await page.locator(`[data-task-id="${conversation}"] .desktop-task-sidebar__task`).click()
  const viewport = page.locator('[data-chat-scroll-viewport]:visible')
  await expect(viewport.getByText('Independent history message 184', { exact: true })).toBeInViewport()
  expect(await attention(page)).toEqual({ latest, unread: true, revision: 0, notice: 'unseen' })
  await expect(result(page, historical)).toHaveCount(0)
  await viewport.hover()
  await expect(async () => {
    await page.mouse.wheel(0, -50_000)
    await expect(result(page, historical).first()).toBeInViewport({ timeout: 500 })
  }).toPass({ timeout: 10_000 })
  expect(await app.evaluate(() => globalThis.receiptLookup.olderPages)).toBeGreaterThan(0)
  await expect.poll(() => attention(page)).toEqual({ latest, unread: true, revision: 0, notice: 'seen' })
  await expect(page.locator(`[data-task-id="${conversation}"] [data-mark-id="system:unread"]`)).toBeVisible()
  expect(await app.evaluate(() => globalThis.receiptLookup.receipts.map(input => input.resultRunId))).toEqual([historical])
})

for (const stage of ['lookup', 'pagination']) {
  test(`switching tasks during delayed notification ${stage} cancels the receipt`, async ({ buddy }) => {
    const { app, page, initial } = await openFixture(buddy, stage)
    await page.locator('[data-task-id="receipt-other"] .desktop-task-sidebar__task').click()
    await expect(page.locator('.workbench-pane-title').filter({ hasText: 'receipt-other' })).toBeVisible()
    await app.evaluate(() => globalThis.receiptLookup.release())
    await expect.poll(() => app.evaluate(() => globalThis.receiptLookup.returned)).toBe(true)
    await paintedFrames(page)
    expect(await attention(page)).toEqual(initial)
    expect(await app.evaluate(() => globalThis.receiptLookup.receipts)).toEqual([])
    await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
    await expect(page.locator('.desktop-notification-item.is-unseen').filter({ hasText: notice })).toBeVisible()
  })
}
