import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { taskHosts, windows, withoutDragPlacement } from '../fixtures/chrome-tab-drag.mjs'
import { test as base, expect, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'
import { selectComposerPermission } from '../fixtures/model-controls.mjs'

const question = 'Which window owns this question?'
const answer = 'Answered in the detached task.'
const askMarker = 'Ask from the detached task.'
const mainMarker = 'Send only from the main task.'
const approvalMarker = 'Request the isolated approval check.'
const attachment = Array.from({ length: 24 }, (_, index) => `Attachment line ${index}: only the detached task should receive this.`).join('\n')
const model = 'window-fixture'
const view = (doc, id) => doc.locator(`.workbench__view[data-view-id="${id}"]`)
const resource = (doc, id) => doc.locator(`.workbench__view[data-resource-id="${id}"]`)
const editor = scope => scope.locator('.desktop-chat-composer__prosemirror:visible')
const history = (doc, id) => doc.locator(`[data-task-id="${id}"]`)
const send = scope => scope.getByRole('button', { name: '发送消息', exact: true }).click()
const limit = { timeout: 45000 }

function respond(body) {
  const serialized = JSON.stringify(body.messages)
  const tool = (name, args) => ({ tool_calls: [{ index: 0, id: `window-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
  if (serialized.includes(approvalMarker)) {
    const shell = body.tools?.map(tool => tool.function?.name).find(name => name === 'bash' || name === 'powershell')
    if (shell) {
      const call = body.messages.flatMap(message => message.tool_calls ?? []).find(call => call.function.name === shell)
      return call ? { content: 'Approval check finished.' } : tool(shell, { command: 'echo isolated-window-check' })
    }
  }
  if (body.tools?.some(tool => tool.function?.name === 'lexora_ask_user') && serialized.includes(askMarker)) {
    const calls = body.messages.flatMap(message => message.tool_calls ?? [])
    const ask = calls.find(call => call.function.name === 'lexora_ask_user')
    if (!ask)
      return tool('lexora_ask_user', { questions: [{ id: 'owner', question, kind: 'text', options: [] }] })
    if (!calls.some(call => call.function.name === 'lexora_wait_user')) {
      const output = body.messages.find(message => message.role === 'tool' && message.tool_call_id === ask.id)?.content
      const text = typeof output === 'string' ? output : output?.map(part => part.text ?? '').join('')
      const requestId = text?.match(/"requestId"\s*:\s*"([^"]+)"/)?.[1]
      if (!requestId)
        throw new Error('Missing actual question receipt from Core')
      return tool('lexora_wait_user', { requestId })
    }
    return { content: serialized.includes(answer) ? 'Detached answer received.' : 'No answer delivered.' }
  }
  return { content: serialized.includes(mainMarker) ? 'Main task completed.' : 'History fixture completed.' }
}

const test = base.extend({
  chat: async ({ buddy }, use) => {
    const requests = []
    const failures = []
    await using server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end()
        return
      }
      try {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        requests.push(body)
        const delta = respond(body)
        const common = { id: `response-${requests.length}`, model, created: 1, object: 'chat.completion.chunk' }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const choice of [{ delta: { role: 'assistant', ...delta }, finish_reason: null }, { delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }])
          response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, ...choice }] })}\n\n`)
        response.end('data: [DONE]\n\n')
      }
      catch (error) {
        failures.push(String(error))
        response.destroy(error)
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const instance = await buddy.createInstance('task-window-chat')
    const desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    const { page } = desktop
    await page.evaluate(async ({ baseUrl, id }) => {
      await window.lexoraDesktop.settings.update({ runtime: { codemode: 'off', modelRetryLimit: 0 } })
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id, displayName: 'Window fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id, name: 'Window fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === id && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      await providers.login(id, 'api_key').finally(stop)
      await providers.setDefaultModel({ providerId: id, modelId: id, reasoning: null })
    }, { id: model, baseUrl: `http://127.0.0.1:${server.address().port}/v1` })
    await page.reload()
    await expect(editor(page)).toBeVisible()
    const read = (sql, ...args) => {
      const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
      try {
        return db.prepare(sql).all(...args)
      }
      finally { db.close() }
    }
    try {
      await use({ ...desktop, read, requests })
    }
    finally {
      server.closeAllConnections()
      expect(failures).toEqual([])
    }
  },
})

async function clickAndClose(page, action) {
  await action.click().catch((error) => {
    if (!page.isClosed())
      throw error
  })
  await expect.poll(() => page.isClosed()).toBe(true)
}

async function menu(page, id, action) {
  await view(page, id).getByTestId('pane-layout-menu').click()
  const item = page.locator('.n-dropdown-menu:visible').getByText(action, { exact: true })
  if (action === '移回主窗口')
    await clickAndClose(page, item)
  else await item.click()
}

async function detach({ app, page }, action) {
  const [child] = await Promise.all([app.waitForEvent('window'), action()])
  await expect(child.locator('[data-content-window="task"][data-content-window-id]')).toBeVisible()
  const native = await app.browserWindow(child)
  const nativeId = await native.evaluate(win => win.id)
  expect(await native.evaluate(win => ({ visible: win.isVisible(), modal: win.isModal(), url: win.webContents.getURL() }))).toEqual({ visible: true, modal: false, url: 'about:blank' })
  expect(await (await app.browserWindow(page)).evaluate(win => win.id)).not.toBe(nativeId)
  return { child, native, nativeId }
}

async function oneOwner(main, child, id, resourceId, inChild) {
  const owner = inChild ? child : main
  const other = inChild ? main : child
  await expect(resource(owner, resourceId)).toHaveCount(1)
  await expect(resource(owner, resourceId)).toHaveAttribute('data-view-id', id)
  await expect(editor(view(owner, id))).toBeEditable()
  if (!other.isClosed()) {
    await expect(resource(other, resourceId)).toHaveCount(0)
    await expect(view(other, id)).toHaveCount(0)
  }
  await expect.poll(() => main.evaluate(async resourceId => Object.values((await window.lexoraDesktop.workbench.read())?.layout.views ?? {}).filter(view => view.resource.id === resourceId).map(view => view.id), resourceId)).toEqual([id])
}

async function pasteAttachment(app, input) {
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), attachment)
  await input.press('ControlOrMeta+End')
  await input.press('ControlOrMeta+v')
  await expect(input.locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
}

test('native close can be cancelled or discard only its unsent draft; explicit return preserves the draft and attachment', async ({ buddy }) => {
  const instance = await buddy.createInstance('task-window-draft-return')
  const desktop = await instance.launch()
  const { app, page } = desktop
  const draft = page.locator('.workbench__view:visible').filter({ has: editor(page) })
  await editor(draft).fill('Draft before detach.')
  const id = await draft.getAttribute('data-view-id')
  const resourceId = await draft.getAttribute('data-resource-id')
  await draft.locator('.workbench-pane-title').hover()
  await expect(draft.getByRole('button', { name: '新窗口打开', exact: true })).toHaveCount(0)
  const opened = () => detach(desktop, () => menu(page, id, '移至独立窗口'))
  let { child, native } = await opened()
  await oneOwner(page, child, id, resourceId, true)
  await expect(editor(view(child, id))).toHaveText('Draft before detach.')
  await editor(view(child, id)).fill('Draft edited in native window.')
  await pasteAttachment(app, editor(view(child, id)))
  await page.locator('.desktop-task-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  await editor(page).fill('Keep the new main draft.')
  const other = await page.locator('.workbench__view:visible').filter({ has: editor(page) }).getAttribute('data-view-id')
  expect(other).not.toBe(id)
  await native.evaluate(win => win.close())
  await expect(child.getByText('当前任务尚未发送', { exact: true })).toBeVisible()
  await expect(page.getByText('当前任务尚未发送', { exact: true })).toHaveCount(0)
  await child.getByRole('button', { name: '取消', exact: true }).click()
  await oneOwner(page, child, id, resourceId, true)
  await expect(editor(view(child, id)).locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
  await view(child, id).locator('.workbench-pane-title').hover()
  await expect(view(child, id).getByRole('button', { name: '移回主窗口', exact: true })).toHaveCount(0)
  await menu(child, id, '移回主窗口')
  await expect.poll(() => child.isClosed()).toBe(true)
  await oneOwner(page, child, id, resourceId, false)
  await expect(editor(view(page, id))).toContainText('Draft edited in native window.')
  await expect(editor(view(page, id)).locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
  await expect(editor(view(page, other))).toHaveText('Keep the new main draft.')
  ;({ child, native } = await opened())
  await native.evaluate(win => win.close())
  await clickAndClose(child, child.getByRole('button', { name: '放弃内容', exact: true }))
  await expect(view(page, id)).toHaveCount(0)
  await expect(editor(view(page, other))).toHaveText('Keep the new main draft.')
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.localChat.composerDrafts.list()).some(draft => draft.draftId === id), resourceId)).toBe(false)
})

test('native close preserves the adopted task, its branch draft and its pending run, which history can reopen and finish', async ({ chat }) => {
  const { app, page, requests, read } = chat
  const draft = page.locator('.workbench__view:visible').filter({ has: editor(page) })
  const id = await draft.getAttribute('data-view-id')
  const draftId = await draft.getAttribute('data-resource-id')
  const { child, native } = await detach(chat, () => menu(page, id, '移至独立窗口'))
  const detached = view(child, id)
  await editor(detached).fill(askMarker)
  await pasteAttachment(app, editor(detached))
  await send(detached)
  const card = detached.locator('.buddy-user-question-card[data-status="pending"]')
  await expect(card).toContainText(question, limit)
  const ownerId = await detached.getAttribute('data-resource-id')
  expect(ownerId).not.toBe(draftId)
  await oneOwner(page, child, id, ownerId, true)
  await expect(resource(page, draftId)).toHaveCount(0)
  await expect(resource(child, draftId)).toHaveCount(0)
  const [owned] = read('SELECT id, branch_id, triggering_message_id, status FROM runs WHERE conversation_id = ?', ownerId)
  expect(owned.status).toBe('running')
  await expect(detached).toHaveAttribute('data-resource-branch-id', owned.branch_id)
  const [file] = read('SELECT stored_path FROM attachments WHERE message_id = ?', owned.triggering_message_id)
  expect(await fs.readFile(file.stored_path, 'utf8')).toBe(attachment)
  expect(requests.some(body => body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(attachment.split('\n').at(-1))))).toBe(true)
  await page.locator('.desktop-task-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  await editor(page).fill(mainMarker)
  await send(page)
  await expect(page.getByText('Main task completed.', { exact: true })).toBeVisible(limit)
  await expect(page.locator('.buddy-user-question-card')).toHaveCount(0)
  await expect(detached.getByText(mainMarker, { exact: true })).toHaveCount(0)
  await history(page, ownerId).locator('.desktop-task-sidebar__task').click()
  await expect.poll(() => native.evaluate(win => win.isFocused())).toBe(true)
  await oneOwner(page, child, id, ownerId, true)
  const unsent = 'Keep this branch input while waiting.'
  await editor(detached).fill(unsent)
  await native.evaluate(win => win.close())
  await expect.poll(() => child.isClosed()).toBe(true)
  await expect(view(page, id)).toHaveCount(0)
  await expect(resource(page, ownerId)).toHaveCount(0)
  await expect(page.getByText('Main task completed.', { exact: true })).toBeVisible()
  expect(read('SELECT status FROM runs WHERE id = ?', owned.id)).toEqual([{ status: 'running' }])
  await history(page, ownerId).click({ button: 'right' })
  const again = await detach(chat, () => page.locator('.n-dropdown-menu:visible').getByText('移至独立窗口', { exact: true }).click())
  const reopened = resource(again.child, ownerId)
  await expect(reopened).toHaveAttribute('data-resource-branch-id', owned.branch_id)
  await expect(editor(reopened)).toHaveText(unsent)
  const pending = reopened.locator('.buddy-user-question-card[data-status="pending"]')
  await expect(pending).toContainText(question)
  if (await pending.locator('.question-heading').getAttribute('aria-expanded') === 'false')
    await pending.locator('.question-heading').click()
  await pending.getByRole('textbox').fill(answer)
  await pending.getByRole('button', { name: '提交回答', exact: true }).click()
  await expect(reopened.getByText('Detached answer received.', { exact: true })).toBeVisible(limit)
  await expect.poll(() => read('SELECT status FROM runs WHERE id = ?', owned.id)).toEqual([{ status: 'completed' }])
  const scope = { conversationId: ownerId, branchId: owned.branch_id }
  await expect.poll(() => page.evaluate(input => window.lexoraDesktop.localChat.questions.list(input), scope)).toMatchObject([{ status: 'answered', runId: owned.id, response: { answers: [{ text: answer }] } }])
  const runs = read('SELECT conversation_id, branch_id, status FROM runs ORDER BY rowid')
  expect(runs).toHaveLength(2)
  expect(runs[1]).toMatchObject({ status: 'completed' })
  expect(runs[1].conversation_id).not.toBe(ownerId)
  expect(requests.filter(body => JSON.stringify(body.messages).includes(mainMarker)).every(body => !JSON.stringify(body.messages).includes(askMarker))).toBe(true)
})

test('a detached task alone shows its real approval and rejecting it resolves the original run', async ({ chat }) => {
  const { page, read } = chat
  await selectComposerPermission(page, '人工审批')
  const id = await page.locator('.workbench__view:visible').filter({ has: editor(page) }).getAttribute('data-view-id')
  const { child } = await detach(chat, () => menu(page, id, '移至独立窗口'))
  const detached = view(child, id)
  await editor(detached).fill(approvalMarker)
  await send(detached)
  const card = detached.locator('.desktop-approval-card').filter({ has: child.getByRole('button', { name: '拒绝', exact: true }) })
  await expect(card).toContainText('echo isolated-window-check', limit)
  const conversationId = await detached.getAttribute('data-resource-id')
  const [pending] = read('SELECT a.id, a.run_id, r.branch_id FROM approvals a JOIN runs r ON a.run_id = r.id WHERE r.conversation_id = ? AND a.status = ?', conversationId, 'pending')
  await expect(detached).toHaveAttribute('data-resource-branch-id', pending.branch_id)
  await page.locator('.desktop-task-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  await editor(page).fill('Unrelated draft while approval waits.')
  await expect(page.locator('.desktop-approval-card')).toHaveCount(0)
  await card.getByRole('button', { name: '拒绝', exact: true }).click()
  await expect(detached.getByText('Approval check finished.', { exact: true })).toBeVisible(limit)
  await expect.poll(() => read('SELECT a.status AS approval, r.status AS run FROM approvals a JOIN runs r ON a.run_id = r.id WHERE a.id = ? AND r.id = ?', pending.id, pending.run_id)).toEqual([{ approval: 'denied', run: 'completed' }])
  const events = type => read('SELECT payload_json FROM run_events WHERE run_id = ? AND event_type = ?', pending.run_id, type).map(event => JSON.parse(event.payload_json))
  expect(events('approval.resolved')).toMatchObject([{ id: pending.id, resolution: 'denied' }])
  expect(events('tool.denied')).toMatchObject([{ denialCode: 'APPROVAL_DENIED' }])
  await expect(card).toHaveCount(0)
  await expect(editor(page)).toHaveText('Unrelated draft while approval waits.')
})

test('without screen placement an unaccepted history drag does not detach; the menu and notifications preserve branch owners and drafts', async ({ chat }) => {
  const { app, page, read } = chat
  await withoutDragPlacement(chat)
  const seed = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    const draftId = crypto.randomUUID()
    const draft = await api.composerDrafts.open({ draftId, scope: { kind: 'task', draftId, spaceId: null }, initialContent: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original window branch' }] }], panelResourceIds: [] }, initialModelSelection: null, initialExecutionConfig: { executionProfile: 'read_only', approvalPolicy: 'policy' } })
    return api.chat.startTurn({ draftId, expectedRevision: draft.revision, requestId: crypto.randomUUID() })
  })
  const { conversationId, branchId: branchA } = seed
  await expect.poll(() => read('SELECT status FROM runs WHERE id = ?', seed.runId), limit).toEqual([{ status: 'completed' }])
  await history(page, conversationId).hover()
  await expect(history(page, conversationId).getByRole('button', { name: '更多操作' })).toBeVisible()
  await expect(history(page, conversationId).getByRole('button', { name: '新窗口打开' })).toHaveCount(0)
  await expect(resource(page, conversationId)).toHaveCount(0)
  const handle = history(page, conversationId).locator('.desktop-task-sidebar__task')
  const before = await windows(app)
  await handle.dragTo(page.locator('.desktop-task-sidebar__section-heading').last())
  await expect.poll(() => windows(app)).toEqual(before)
  expect(await taskHosts(app)).toEqual([])
  await expect(resource(page, conversationId)).toHaveCount(0)
  const open = () => detach(chat, async () => {
    await history(page, conversationId).click({ button: 'right' })
    await page.locator('.n-dropdown-menu:visible').getByText('移至独立窗口', { exact: true }).click()
  })
  let { child } = await open()
  const id = await resource(child, conversationId).getAttribute('data-view-id')
  await oneOwner(page, child, id, conversationId, true)
  const layout = await child.evaluate(() => {
    const scrollbar = document.querySelector('.desktop-chat-composer__editor-scrollbar')
    const composer = document.querySelector('.desktop-chat-composer')
    const toolbar = document.querySelector('.desktop-chat-composer__toolbar')
    return {
      compatMode: document.compatMode,
      innerHeight: window.innerHeight,
      scrollbarHeight: scrollbar?.getBoundingClientRect().height ?? 0,
      composerBottom: composer?.getBoundingClientRect().bottom ?? 0,
      toolbarBottom: toolbar?.getBoundingClientRect().bottom ?? 0,
    }
  })
  expect(layout.compatMode).toBe('CSS1Compat')
  expect(layout.scrollbarHeight).toBeGreaterThan(50)
  expect(layout.scrollbarHeight).toBeLessThan(120)
  expect(layout.toolbarBottom).toBeLessThanOrEqual(layout.innerHeight)
  expect(layout.composerBottom).toBeLessThanOrEqual(layout.innerHeight)
  await expect(view(child, id)).toHaveAttribute('data-resource-branch-id', branchA)
  await history(page, conversationId).click({ button: 'right' })
  await page.locator('.n-dropdown-menu:visible').getByText('移回主窗口', { exact: true }).click()
  await expect.poll(() => child.isClosed()).toBe(true)
  await expect(page.locator('.n-dropdown-menu:visible')).toHaveCount(0)
  await editor(view(page, id)).fill('Draft only on branch A.')
  ;({ child } = await open())
  await oneOwner(page, child, id, conversationId, true)
  await expect(editor(view(child, id))).toHaveText('Draft only on branch A.')
  const userMessageId = read('SELECT triggering_message_id FROM runs WHERE id = ?', seed.runId)[0].triggering_message_id
  const fork = await page.evaluate(async ({ conversationId, branchId, userMessageId }) => {
    const api = window.lexoraDesktop.localChat
    const current = await api.conversations.get(conversationId)
    const draft = await api.composerDrafts.open({ draftId: crypto.randomUUID(), scope: { kind: 'message_edit', conversationId, branchId, userMessageId }, initialContent: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited window branch' }] }], panelResourceIds: [] }, initialExecutionConfig: { executionProfile: current.executionProfile, approvalPolicy: current.approvalPolicy }, initialModelSelection: null })
    return api.chat.editUserMessage({ conversationId, userMessageId, draftId: draft.draftId, expectedRevision: draft.revision, requestId: crypto.randomUUID() })
  }, { conversationId, branchId: branchA, userMessageId })
  expect(fork.branchId).not.toBe(branchA)
  await expect.poll(() => read('SELECT status FROM runs WHERE id = ?', fork.runId), limit).toEqual([{ status: 'completed' }])
  const main = await app.browserWindow(page)
  const notify = runId => main.evaluate((win, target) => win.webContents.send('lexora:app:open-target', target), { conversationId, runId })
  await notify(fork.runId)
  const b = resource(page, conversationId)
  await expect(b).toHaveAttribute('data-resource-branch-id', fork.branchId)
  await expect(b.locator('[data-message-id]').getByText('Edited window branch', { exact: true })).toBeInViewport()
  await expect(b.locator(`[data-message-id="${userMessageId}"]`)).toHaveCount(0)
  const bId = await b.getAttribute('data-view-id')
  expect(bId).not.toBe(id)
  await editor(b).fill('Draft only on branch B.')
  await notify(seed.runId)
  const a = resource(child, conversationId)
  await expect.poll(async () => (await app.browserWindow(child)).evaluate(win => win.isFocused())).toBe(true)
  await expect(a).toHaveAttribute('data-view-id', id)
  await expect(a).toHaveAttribute('data-resource-branch-id', branchA)
  await expect(a.locator(`[data-message-id="${userMessageId}"]`)).toBeInViewport()
  await expect(a.locator('[data-message-id]').getByText('Edited window branch', { exact: true })).toHaveCount(0)
  await expect(editor(a)).toHaveText('Draft only on branch A.')
  await expect(editor(b)).toHaveText('Draft only on branch B.')
  await expect(view(child, bId)).toHaveCount(0)
  await expect(view(page, id)).toHaveCount(0)
  const branchViews = () => page.evaluate(async id => Object.values((await window.lexoraDesktop.workbench.read()).layout.views).filter(view => view.resource.id === id).map(view => [view.id, view.resource.data.branchId]).sort(), conversationId)
  await expect.poll(branchViews).toEqual([[id, branchA], [bId, fork.branchId]].sort())
  await editor(b).click()
  await (await app.browserWindow(child)).evaluate(win => win.close())
  await expect.poll(() => child.isClosed()).toBe(true)
  await expect.poll(branchViews).toEqual([[bId, fork.branchId]])
  await expect(editor(b)).toHaveText('Draft only on branch B.')
  expect(read('SELECT content_json FROM composer_drafts WHERE conversation_id = ? AND branch_id = ? AND scope_kind = ?', conversationId, branchA, 'conversation_branch')[0].content_json).toContain('Draft only on branch A.')
})
