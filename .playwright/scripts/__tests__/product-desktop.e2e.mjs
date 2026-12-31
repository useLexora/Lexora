import fs from 'node:fs/promises'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, test } from '../fixtures/electron.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const requireBuddy = createRequire(path.join(root, 'apps/buddy/package.json'))

async function prepareProfile(home) {
  const output = test.info().outputPath('profile-preparation')
  const { build } = await import(pathToFileURL(requireBuddy.resolve('vite')).href)
  await build({ configFile: false, logLevel: 'error', build: {
    ssr: path.join(root, '.playwright/scripts/__tests__/prepareProductProfile.ts'),
    outDir: output,
    target: 'node26',
    rolldownOptions: { external: isBuiltin, output: { entryFileNames: 'prepare.mjs', format: 'es' } },
  } })
  const profile = await import(pathToFileURL(path.join(output, 'prepare.mjs')).href)
  profile.prepareProductProfile(home)
  return profile
}

test('candidate Desktop persists inputs and recovers stale saves through the product protocol', async ({ buddy }) => {
  const instance = await buddy.createInstance('product-desktop')
  await prepareProfile(instance.home)
  let { page } = await instance.launch({ storageAuthority: 'sqlite' })
  const editor = page.locator('.desktop-workbench-area__tasks .tiptap:visible').first()
  await expect(editor).toBeVisible()
  await editor.fill('Persist the candidate input 中文 🚀')
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.composerDrafts.list()).map(draft => JSON.stringify(draft.content)).join('\n'))).toContain('Persist the candidate input')
  const proof = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    const draft = (await api.composerDrafts.list()).find(draft => JSON.stringify(draft.content).includes('Persist the candidate input'))
    if (draft.revision < 1)
      throw new Error('Expected the edited draft to have a committed revision')
    const textContent = text => ({ version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text }] }], panelResourceIds: [] })
    for (const content of [draft.content, ...Array.from({ length: 5 }, () => textContent('Recover unconfirmed desktop input')), textContent('Second unconfirmed input')]) {
      const rejected = await api.composerDrafts.save({
        draftId: draft.draftId,
        expectedRevision: draft.revision - 1,
        content,
        modelSelection: draft.modelSelection,
        executionConfig: draft.executionConfig,
        participants: draft.participants,
      }, draft.scope).then(() => false, () => true)
      if (!rejected)
        throw new Error('Unexpectedly saved a stale draft')
    }
    return { originalDraftId: draft.draftId }
  })
  const badge = () => page.locator('.desktop-navigation-controls .n-badge-sup:visible')
  const notificationButton = () => page.locator('.desktop-app-sidebar__notification-trigger:visible')
  const recoveryEntries = () => page.locator('.desktop-notification-center').getByRole('button', { name: /草稿未保存/ })
  await expect(badge()).toBeVisible()
  await notificationButton().click()
  await page.getByRole('button', { name: /未读/ }).click()
  await expect(recoveryEntries()).toHaveCount(2)
  await expect(recoveryEntries().first()).toContainText('新任务')
  await expect(recoveryEntries().first()).toContainText('Second unconfirmed input')
  await recoveryEntries().first().click()
  await expect(page.getByText('Second unconfirmed input', { exact: true })).toBeVisible()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).unseenCount)).toBe(1)
  await page.keyboard.press('Escape')
  await notificationButton().click()
  await page.getByRole('button', { name: /未读/ }).click()
  await expect(recoveryEntries()).toHaveCount(1)
  await page.getByRole('button', { name: '全部标为已读' }).click()
  await expect(recoveryEntries()).toHaveCount(0)
  await expect(badge()).toHaveCount(0)
  await instance.stop()
  page = (await instance.launch({ storageAuthority: 'sqlite' })).page
  await expect(page.locator('.desktop-workbench-area__tasks .tiptap:visible').first()).toContainText('Persist the candidate input')
  await expect.poll(() => page.evaluate(async () => {
    const notices = await window.lexoraDesktop.localChat.notifications.list()
    return notices.items.filter(item => item.kind === 'operation.recovery').map(item => item.attention)
  })).toEqual(['seen', 'seen'])
  await expect(badge()).toHaveCount(0)
  const titleBar = await page.locator('.desktop-title-bar').boundingBox()
  const body = await page.locator('.desktop-shell__body').boundingBox()
  expect(body.y).toBeCloseTo(titleBar.y + titleBar.height)
  await notificationButton().click()
  await expect(recoveryEntries()).toHaveCount(2)
  await page.screenshot({ path: test.info().outputPath('recovery-notification.png'), animations: 'disabled' })
  await recoveryEntries().first().click()
  await expect(page.getByText('Second unconfirmed input', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '另存为新任务草稿', exact: true }).click()
  await expect(page.locator('.tiptap:visible').filter({ hasText: 'Second unconfirmed input' })).toBeVisible()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).items.filter(item => item.kind === 'operation.recovery').map(item => item.presentation.preview))).toEqual(['Recover unconfirmed desktop input'])
  await notificationButton().click()
  await expect(recoveryEntries()).toHaveCount(1)
  await recoveryEntries().click()
  await expect(page.getByText('Recover unconfirmed desktop input', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '另存为新任务草稿', exact: true }).click()
  await expect(page.locator('.tiptap:visible').filter({ hasText: 'Recover unconfirmed desktop input' })).toBeVisible()
  const result = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    return { drafts: (await api.composerDrafts.list()).map(draft => ({ draftId: draft.draftId, content: draft.content })), recovery: await api.runtime.listRecovery() }
  })
  expect(result.recovery).toEqual([])
  for (const text of ['Second unconfirmed input', 'Recover unconfirmed desktop input'])
    expect(result.drafts.filter(draft => draft.content.body[0]?.content[0]?.text === text)).toHaveLength(1)
  await notificationButton().click()
  await expect(page.locator('.desktop-notification-center')).toBeVisible()
  await expect(recoveryEntries()).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(result.drafts.find(draft => draft.draftId === proof.originalDraftId)?.content.body[0].content[0].text).toContain('Persist the candidate input')
  await fs.writeFile(test.info().outputPath('product-desktop.json'), JSON.stringify({ ...proof, ...result }, null, 2))
  await page.screenshot({ path: test.info().outputPath('product-desktop.png') })
})

async function holdDraftReply(app, kind) {
  await app.evaluate(({ ipcMain }, kind) => {
    const branchLookup = kind === 'conversation_branch'
    const channel = branchLookup ? 'lexora:buddy:composer-drafts:lookup-branch' : 'lexora:buddy:composer-drafts:open'
    const original = ipcMain._invokeHandlers.get(channel)
    const gate = globalThis.draftReply = { draftId: null, release: Promise.withResolvers() }
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, input) => {
      if (!branchLookup && input.scope.kind !== kind)
        return original(event, input)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, original)
      const draft = await original(event, input)
      gate.draftId = draft?.draftId ?? input.branchId
      if (!await gate.release.promise)
        throw new Error('Draft reply unavailable in this isolated test')
      return draft
    })
  }, kind)
  return {
    held: () => app.evaluate(() => globalThis.draftReply.draftId),
    release: (success = true) => app.evaluate((_electron, success) => globalThis.draftReply.release.resolve(success), success),
  }
}

test('a fresh task accepts early input before its draft reply and persists it to the same target', async ({ buddy }) => {
  const { app, page } = await launchDraftTask(buddy, 'fresh-draft-input')
  await page.locator('[data-task-id="draft-task"] .desktop-task-sidebar__task').click()
  await expect(page.locator('.workbench__view[data-resource-id="draft-task"] .desktop-chat-composer__prosemirror')).toBeEditable()
  const reply = await holdDraftReply(app, 'task')
  const text = '新任务的第一行输入不应被迟到的草稿覆盖。'
  let id
  try {
    await page.locator('.desktop-task-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
    const view = page.locator('.workbench__view[data-resource-id]:not([data-resource-id="draft-task"]):visible').filter({ has: page.locator('.desktop-chat-composer__prosemirror') })
    await expect(view).toBeVisible()
    id = await view.getAttribute('data-resource-id')
    await expect.poll(reply.held).toBe(id)
    const editor = view.locator('.desktop-chat-composer__prosemirror')
    await editor.fill(text)
    await expect(editor).toHaveText(text)
    await expect(view.locator('.desktop-draft-restoration')).toHaveCount(0)
  }
  finally { await reply.release() }
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.localChat.composerDrafts.get(id)).content.body, id)).toEqual([{ type: 'paragraph', content: [{ type: 'text', text }] }])
  await expect(page.locator(`.workbench__view[data-resource-id="${id}"] .desktop-chat-composer__prosemirror`)).toHaveText(text)
})

async function launchDraftTask(buddy, label) {
  const instance = await buddy.createInstance(label)
  await prepareProfile(instance.home)
  const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'))
  try {
    const at = new Date().toISOString()
    for (const [id, branch, title, text] of [['draft-task', 'draft-branch', '草稿来源测试', '请继续整理上次的讨论。'], ['next-task', 'next-branch', '会议记录', '请核对今天的会议记录。']]) {
      db.prepare('INSERT INTO conversations (id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, title, branch, at, at)
      db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run(branch, id, at)
      db.prepare('INSERT INTO messages (id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(`${id}-message`, id, branch, 'user', JSON.stringify({ text }), at)
    }
  }
  finally { db.close() }
  return { instance, ...await instance.launch({ storageAuthority: 'sqlite' }) }
}

function draftHistory(page, id = 'draft-task') {
  const view = page.locator(`.workbench__view[data-resource-id="${id}"]`)
  return {
    open: () => page.locator(`[data-task-id="${id}"] .desktop-task-sidebar__task`).click(),
    loading: view.getByTestId('task-loading'),
    message: view.locator(`[data-message-id="${id}-message"]`),
    editor: view.locator('.desktop-chat-composer__prosemirror'),
    frame: view.locator('footer .desktop-draft-restoration'),
  }
}

async function readBranchDraft(page, instance, conversationId, branchId) {
  const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
  let id
  try {
    id = db.prepare('SELECT id FROM composer_drafts WHERE conversation_id = ? AND branch_id = ? AND scope_kind = ?').get(conversationId, branchId, 'conversation_branch')?.id
  }
  finally { db.close() }
  return id ? page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), id) : null
}

async function captureHistory(page, testInfo, name) {
  const file = testInfo.outputPath(`${name}.png`)
  await page.screenshot({ path: file, animations: 'disabled' })
  await testInfo.attach(name, { path: file, contentType: 'image/png' })
}

for (const fails of [false, true]) {
  test(`history opening ${fails ? 'keeps the transcript after a draft failure and retries silently' : 'reveals the transcript with its saved editable draft'}`, async ({ buddy }, testInfo) => {
    const { app, page } = await launchDraftTask(buddy, 'history-draft-opening')
    const task = draftHistory(page)
    const text = '下次接着核对第二项。'
    const saved = await page.evaluate(text => window.lexoraDesktop.localChat.composerDrafts.open({
      draftId: crypto.randomUUID(),
      scope: { kind: 'conversation_branch', conversationId: 'draft-task', branchId: 'draft-branch' },
      initialContent: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text }] }], panelResourceIds: [] },
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'read_only' },
      initialModelSelection: null,
    }), text)
    const reply = await holdDraftReply(app, 'conversation_branch')
    let firstVisibleDraft
    try {
      await task.open()
      await expect.poll(reply.held).toBe(saved.draftId)
      await expect(task.loading.getByRole('status')).toBeVisible()
      await expect(task.message).toBeHidden()
      await expect(task.editor).toBeHidden()
      await expect(task.frame).toBeHidden()
      if (!fails) {
        await captureHistory(page, testInfo, '01-history-loading')
        firstVisibleDraft = page.waitForFunction(() => {
          const view = document.querySelector('.workbench__view[data-resource-id="draft-task"]')
          const message = view?.querySelector('[data-message-id="draft-task-message"]')
          if (!message?.checkVisibility({ visibilityProperty: true }) || message.closest('[inert], [aria-hidden="true"]'))
            return false
          const editor = view.querySelector('.desktop-chat-composer__prosemirror')
          return { editable: !!editor?.isContentEditable && editor.checkVisibility({ visibilityProperty: true }), text: editor?.textContent }
        }, undefined, { polling: 'raf' })
      }
    }
    finally { await reply.release(!fails) }
    if (firstVisibleDraft)
      expect(await (await firstVisibleDraft).jsonValue()).toEqual({ editable: true, text })
    await expect(task.message).toBeInViewport()
    await expect(task.loading).toBeHidden()
    if (fails) {
      await expect(task.frame.getByRole('alert')).toHaveText('草稿未载入，暂时无法保存或发送。')
      await expect(task.editor).toBeHidden()
      await expect(page.getByRole('dialog')).toBeHidden()
      const duplicate = page.locator('.n-message').filter({ hasText: '本地任务操作失败' })
      expect(await duplicate.count()).toBe(0)
      const retry = await holdDraftReply(app, 'conversation_branch')
      try {
        await task.frame.getByRole('button', { name: '重试恢复', exact: true }).click()
        await expect.poll(retry.held).toBe(saved.draftId)
        await expect(task.frame).toHaveAttribute('aria-busy', 'true')
        await expect(task.frame).toHaveText('')
        await expect(task.frame.locator('button, [contenteditable="true"]')).toHaveCount(0)
        await expect(task.loading).toBeHidden()
        await expect(task.message).toBeInViewport()
      }
      finally { await retry.release() }
      expect(await duplicate.count()).toBe(0)
    }
    await expect(task.editor).toBeEditable()
    await expect(task.editor).toHaveText(text)
    await expect(task.frame).toBeHidden()
    expect((await page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), saved.draftId)).content).toEqual(saved.content)
    if (!fails)
      await captureHistory(page, testInfo, '02-history-ready')
  })
}

test('a failed transcript reload after runtime restart can retry without losing the draft', async ({ buddy }, testInfo) => {
  const { app, page } = await launchDraftTask(buddy, 'history-restart-retry')
  const task = draftHistory(page)
  await task.open()
  await expect(task.message).toBeInViewport()
  const input = '尚未发送的内容'
  await task.editor.fill(input)
  await expect.poll(() => page.evaluate(async () => {
    const draft = await window.lexoraDesktop.localChat.composerDrafts.lookupBranch({ conversationId: 'draft-task', branchId: 'draft-branch' })
    return JSON.stringify(draft?.content)
  })).toContain(input)
  await app.evaluate(({ ipcMain }) => {
    const channel = 'lexora:buddy:conversations:list-timeline'
    const original = ipcMain._invokeHandlers.get(channel)
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, input) => {
      if (input.conversationId !== 'draft-task')
        return original(event, input)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, original)
      throw new Error('Simulated unavailable timeline')
    })
  })
  await page.evaluate(() => window.lexoraDesktop.localChat.runtime.restart())
  const failure = page.locator('.workbench__view[data-resource-id="draft-task"]').getByRole('alert').filter({ hasText: '暂时无法加载' })
  await expect(failure).toBeVisible({ timeout: 45000 })
  await expect(task.editor).toHaveText(input)
  expect(await task.editor.evaluate(element => !!element.closest('[inert]'))).toBe(true)
  await captureHistory(page, testInfo, 'restart-read-failed')
  await failure.getByRole('button', { name: '重试', exact: true }).click()
  await expect(failure).toBeHidden()
  await expect(task.message).toBeInViewport()
  await expect(task.editor).toBeEditable()
  await expect(task.editor).toHaveText(input)
  await captureHistory(page, testInfo, 'restart-recovered')
})

test('a late draft reply cannot replace the next history task or steal its input', async ({ buddy }) => {
  const { app, page, instance } = await launchDraftTask(buddy, 'history-draft-switch')
  const a = draftHistory(page)
  const b = draftHistory(page, 'next-task')
  const reply = await holdDraftReply(app, 'conversation_branch')
  try {
    await a.open()
    await expect.poll(reply.held).not.toBeNull()
    await expect(a.loading).toBeVisible()
    await b.open()
    await expect(b.message).toBeInViewport()
    await expect(b.editor).toBeEditable()
  }
  finally { await reply.release() }
  const text = '这段补充只属于会议记录。'
  await b.editor.fill(text)
  await expect.poll(async () => (await readBranchDraft(page, instance, 'next-task', 'next-branch'))?.content.body).toEqual([{ type: 'paragraph', content: [{ type: 'text', text }] }])
  await expect(a.message).toBeHidden()
  await expect(b.message).toBeInViewport()
  await expect(b.editor).toHaveText(text)
})

test('draft recovery uses the source task conflict dialog and withdraws the matching reminder from either entry point', async ({ buddy }) => {
  const { page, instance } = await launchDraftTask(buddy, 'task-draft-conflict')
  await page.locator('[data-task-id="draft-task"] .desktop-task-sidebar__task').click()
  const editor = page.locator('.workbench__view[data-resource-id="draft-task"] .desktop-chat-composer__prosemirror')
  await editor.fill('Initial input')
  const readDraft = () => readBranchDraft(page, instance, 'draft-task', 'draft-branch')
  await expect.poll(async () => (await readDraft())?.content.body).toContainEqual({ type: 'paragraph', content: [{ type: 'text', text: 'Initial input' }] })
  const reminders = () => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).items.filter(item => item.kind === 'operation.recovery'))
  for (const entry of ['notification', 'task']) {
    const remoteText = `Saved by another editor (${entry})`
    const localText = `Unsent local input (${entry})`
    await page.evaluate(async ({ draft, remoteText }) => {
      await window.lexoraDesktop.localChat.composerDrafts.save({ draftId: draft.draftId, expectedRevision: draft.revision, executionConfig: draft.executionConfig, modelSelection: draft.modelSelection, participants: draft.participants, content: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: remoteText }] }], panelResourceIds: [] } }, draft.scope)
    }, { draft: await readDraft(), remoteText })
    await editor.fill(localText)
    const conflict = page.locator('.workbench__view[data-resource-id="draft-task"] footer .desktop-draft-restoration')
    const review = conflict.getByRole('button', { name: '查看并选择', exact: true })
    await expect(review).toBeVisible()
    await expect(conflict.getByRole('alert')).toContainText('有两份不同的草稿')
    await expect(editor).toHaveCount(0)
    await expect(page.getByRole('dialog').filter({ hasText: '草稿恢复冲突' })).toHaveCount(0)
    await expect.poll(reminders).toHaveLength(1)
    if (entry === 'notification') {
      await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
      const source = page.locator('.desktop-notification-center').getByRole('button', { name: /草稿未保存/ })
      await expect(source).toContainText('草稿来源测试')
      await expect(source).toContainText(localText)
      await source.click()
    }
    else {
      await page.evaluate(() => window.lexoraDesktop.localChat.runtime.restart())
      const task = draftHistory(page)
      await expect(task.message).toBeInViewport({ timeout: 45000 })
      await expect(review).toBeVisible()
      await review.click()
      const dialog = page.getByRole('dialog').filter({ hasText: '草稿恢复冲突' })
      await expect(dialog).toContainText(localText)
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(review).toBeVisible()
      expect((await readDraft()).content.body).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: remoteText }] }])
      await review.click()
    }
    const dialog = page.getByRole('dialog').filter({ hasText: '草稿恢复冲突' })
    await expect(dialog).toContainText(localText)
    await expect(dialog).toContainText(remoteText)
    if (entry === 'notification')
      await page.screenshot({ path: test.info().outputPath('draft-conflict.png'), animations: 'disabled' })
    await dialog.getByRole('button', { name: /已保存的草稿/ }).click()
    await expect(editor).toHaveText(remoteText)
    await expect.poll(reminders).toHaveLength(0)
  }
})

test('the existing version arrows reach an edited input from a branch ending at a hidden cancelled reply', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('empty-branch')
  await prepareProfile(instance.home)
  const file = path.join(instance.home, 'buddy/buddy.sqlite3')
  const db = new DatabaseSync(file)
  const id = 'branch-history'
  const start = Date.now() - 60_000
  const at = second => new Date(start + second * 1000).toISOString()
  const draft = '只在空分支保留的草稿'
  const reply = '第二版的完整回复。'
  try {
    db.prepare('INSERT INTO conversations(id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, '分支历史', 'empty', at(0), at(10))
    const branch = db.prepare('INSERT INTO conversation_branches(id, conversation_id, parent_branch_id, forked_from_message_id, created_at) VALUES (?, ?, ?, ?, ?)')
    const message = db.prepare('INSERT INTO messages(id, conversation_id, branch_id, run_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const run = db.prepare(`INSERT INTO runs(id, conversation_id, branch_id, triggering_message_id, provider, model, purpose, status, started_at, completed_at, next_event_sequence)
      VALUES (?, ?, ?, ?, 'fixture', 'fixture', 'chat', ?, ?, ?, ?)`)
    const event = db.prepare('INSERT INTO run_events(run_id, sequence, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
    branch.run('source', id, null, null, at(0))
    message.run('first', id, 'source', null, 'user', JSON.stringify({ text: '请检查当前布局。' }), at(1))
    run.run('stopped', id, 'source', 'first', 'cancelled', at(1), at(3), 2)
    message.run('hidden', id, 'source', 'stopped', 'assistant', JSON.stringify({ text: '' }), at(2))
    event.run('stopped', 1, 'run.cancelled', '{}', at(3))
    message.run('original', id, 'source', null, 'user', JSON.stringify({ text: '第一版问题' }), at(4))
    branch.run('empty', id, 'source', 'hidden', at(5))
    branch.run('edited', id, 'source', 'hidden', at(6))
    message.run('edited-question', id, 'edited', null, 'user', JSON.stringify({ text: '第二版问题' }), at(6))
    run.run('finished', id, 'edited', 'edited-question', 'completed', at(7), at(9), 3)
    message.run('answer', id, 'edited', 'finished', 'assistant', JSON.stringify({ text: reply }), at(8))
    event.run('finished', 1, 'message.completed', JSON.stringify({ messageId: 'answer', role: 'assistant', phase: 'final_answer', content: { text: reply } }), at(8))
    event.run('finished', 2, 'run.completed', '{}', at(9))
  }
  finally { db.close() }

  const { page } = await instance.launch({ storageAuthority: 'sqlite' })
  const view = branch => page.locator(`.workbench__view[data-resource-id="${id}"][data-resource-branch-id="${branch}"]:visible`)
  const editor = branch => view(branch).locator('.desktop-chat-composer__prosemirror:visible')
  await draftHistory(page, id).open()
  await editor('empty').fill(draft)
  const stopped = view('empty').locator('[data-task-result-run-id="stopped"]')
  await stopped.hover()
  const inheritedVersions = view('empty').getByRole('group', { name: '分支 1 / 2' })
  await expect(inheritedVersions).toBeVisible()
  await captureHistory(page, testInfo, '01-inherited-versions')
  await inheritedVersions.getByRole('button', { name: '下一条分支' }).click()
  await expect(view('edited')).toContainText(reply)
  await expect(editor('edited')).toBeEmpty()
  await view('edited').getByText('第二版问题', { exact: true }).hover()
  await expect(view('edited').getByRole('group', { name: '分支 2 / 2' })).toBeVisible()
  await captureHistory(page, testInfo, '02-edited-branch')
  await view('edited').getByRole('button', { name: '上一条分支' }).click()
  await expect(editor('source')).toBeEmpty()
  await view('source').getByText('第一版问题', { exact: true }).hover()
  await view('source').getByRole('group', { name: '分支 1 / 2' }).getByRole('button', { name: '下一条分支' }).click()
  await expect(view('edited')).toContainText(reply)
  await expect.poll(async () => (await readBranchDraft(page, instance, id, 'empty'))?.content.body).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: draft }] }])
  const check = new DatabaseSync(file, { readOnly: true })
  try {
    for (const [table, count] of [['conversation_branches', 3], ['runs', 2], ['messages', 5]])
      expect(check.prepare(`SELECT count(*) AS n FROM ${table} WHERE conversation_id = ?`).get(id).n).toBe(count)
  }
  finally { check.close() }
})

test('edit recovery settles accepted and saved edits without moving focus and preserves a separate unsaved copy', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('edit-recovery')
  const { ProductOutboxStore } = await prepareProfile(instance.home)
  const conversationId = 'edit-recovery-task'
  const parent = 'original-branch'
  const child = 'accepted-branch'
  const userMessageId = 'original-question'
  const original = '历史原消息：保留第一版。'
  const accepted = '已受理分支：这是第二版。'
  const unsent = '等待恢复的修订：第三版，尚未提交。'
  const newer = '打开原编辑器后保存的第四版。'
  const unique = '未保存的独立修订，不能覆盖当前编辑。'
  const at = new Date().toISOString()
  const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'))
  try {
    db.prepare('INSERT INTO conversations(id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(conversationId, '历史编辑恢复', parent, at, at)
    const branch = db.prepare('INSERT INTO conversation_branches(id, conversation_id, parent_branch_id, forked_from_message_id, created_at) VALUES (?, ?, ?, ?, ?)')
    branch.run(parent, conversationId, null, null, at)
    const message = db.prepare('INSERT INTO messages(id, conversation_id, branch_id, role, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    message.run('shared-question', conversationId, parent, 'user', JSON.stringify({ text: '共同历史：请校对任务描述。' }), new Date(Date.parse(at) - 1000).toISOString())
    message.run(userMessageId, conversationId, parent, 'user', JSON.stringify({ text: original }), at)
    branch.run(child, conversationId, parent, 'shared-question', at)
    message.run('accepted-question', conversationId, child, 'user', JSON.stringify({ text: accepted }), at)
  }
  finally { db.close() }

  let { page } = await instance.launch({ storageAuthority: 'sqlite' })
  const taskView = branch => page.locator(`.workbench__view[data-resource-id="${conversationId}"][data-resource-branch-id="${branch}"]:visible`)
  const editor = view => view.locator('.desktop-chat-composer__prosemirror:visible')
  await page.locator(`[data-task-id="${conversationId}"] .desktop-task-sidebar__task`).click()
  await expect(taskView(parent).locator(`[data-message-id="${userMessageId}"]`)).toContainText(original)
  await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.workbench.read())?.layout.auxiliary.taskBranches?.[id], conversationId)).toBe(parent)
  const { draft, owner } = await page.evaluate(async ({ conversationId, parent, userMessageId, unsent }) => {
    const api = window.lexoraDesktop.localChat
    const draft = await api.composerDrafts.open({
      draftId: crypto.randomUUID(),
      scope: { kind: 'message_edit', conversationId, branchId: parent, userMessageId },
      initialContent: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: unsent }] }], panelResourceIds: [] },
      initialModelSelection: null,
      initialExecutionConfig: { approvalPolicy: 'policy', executionProfile: 'read_only' },
    })
    return { draft, owner: (await api.draftRecovery.load()).owner }
  }, { conversationId, parent, userMessageId, unsent })
  await instance.stop()

  // Only the historical messages and lost edit submissions are synthetic; nothing is sent to a model.
  const store = new ProductOutboxStore(path.join(instance.home, 'device/product-outbox'))
  const identity = { ...owner, serviceInstanceId: 'previous-instance', clientSessionId: 'previous-session', connectionId: 'previous-connection' }
  for (const decision of ['accepted', 'uncertain', 'unsaved']) {
    const method = 'chat.editUserMessage'
    const commandId = `fixture-edit-${decision}`
    const draftId = decision === 'accepted' ? 'consumed-edit-draft' : decision === 'unsaved' ? 'missing-edit-draft' : draft.draftId
    const intent = { draftId, expectedRevision: String(draft.revision), conversationId, userMessageId }
    const content = decision === 'uncertain' ? draft.content : { ...draft.content, body: [{ type: 'paragraph', content: [{ type: 'text', text: decision === 'accepted' ? accepted : unique }] }] }
    const { record } = await store.create({ identity, method, envelope: { commandId, expectedServiceInstanceId: identity.serviceInstanceId, dataGeneration: owner.dataGeneration, intent }, recovery: { draftId, scope: draft.scope, editSequence: intent.expectedRevision, content, modelSelection: draft.modelSelection, executionConfig: draft.executionConfig } })
    if (decision === 'accepted')
      await store.decide(record, { method, commandId, dataGeneration: owner.dataGeneration, decision, decidedAt: at, target: { conversationId, branchId: child, runId: 'accepted-run' }, result: { draftReceipt: { draftId, committedRevision: String(draft.revision + 1) } } })
    else
      await store.markUncertain(record)
  }
  page = (await instance.launch({ storageAuthority: 'sqlite' })).page
  await expect(taskView(parent)).toBeVisible()
  const capture = async (name) => {
    const path = testInfo.outputPath(`${name}.png`)
    await page.screenshot({ path, animations: 'disabled' })
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const reminders = () => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).items.filter(item => item.kind === 'operation.recovery').map(item => item.presentation.preview))
  await expect.poll(reminders).toEqual([unique])
  await expect.poll(async () => (await store.list()).map(record => record.commandId)).toEqual(['fixture-edit-unsaved'])
  const source = taskView(parent)
  const originalMessage = source.locator(`[data-message-id="${userMessageId}"]`)
  await expect(originalMessage).toContainText(original)
  await originalMessage.hover()
  await source.getByRole('group', { name: '分支 1 / 2' }).getByRole('button', { name: '下一条分支' }).click()
  await expect(taskView(child).locator('[data-message-id="accepted-question"]')).toContainText(accepted)
  await expect(taskView(child).locator(`[data-message-id="${userMessageId}"]`)).toHaveCount(0)
  await capture('01-accepted-branch')
  await taskView(child).getByText(accepted, { exact: true }).hover()
  await taskView(child).getByRole('button', { name: '上一条分支' }).click()
  await originalMessage.hover()
  await originalMessage.getByRole('button', { name: '编辑输入' }).click()
  await expect(source.locator(`[data-message-id="${userMessageId}"]`)).toContainText('正在编辑此消息')
  await expect(editor(source)).toHaveText(unsent)
  await capture('02-original-edit-draft')
  await editor(source).fill(newer)
  const readEdit = () => page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), draft.draftId)
  await expect.poll(async () => (await readEdit()).content.body[0].content[0].text).toBe(newer)
  const saved = await readEdit()
  expect(saved.revision).toBeGreaterThan(draft.revision)

  await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
  await page.locator('.desktop-notification-center').getByRole('button').filter({ hasText: unique }).click()
  await expect(page.getByText('历史消息编辑', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '另存为新任务草稿' }).click()
  const copy = page.locator('.workbench__view:visible').filter({ has: page.locator('.desktop-chat-composer__prosemirror', { hasText: unique }) })
  await expect(editor(copy)).toHaveText(unique)
  const copiedId = await copy.getAttribute('data-resource-id')
  expect(copiedId).not.toBe(draft.draftId)
  await expect.poll(reminders).toEqual([])
  expect(await page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), copiedId)).toMatchObject({ scope: { kind: 'task', draftId: copiedId }, content: { body: [{ type: 'paragraph', content: [{ type: 'text', text: unique }] }] } })
  await expect.poll(async () => (await store.list()).map(record => record.commandId)).toEqual([])
  const check = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
  try {
    for (const [table, count] of [['conversation_branches', 2], ['messages', 3], ['runs', 0]])
      expect(check.prepare(`SELECT count(*) AS n FROM ${table} WHERE conversation_id = ?`).get(conversationId).n).toBe(count)
  }
  finally { check.close() }
  expect(await readEdit()).toEqual(saved)
  await expect(editor(source)).toHaveText(newer)
  await capture('03-recovered-copy-and-source')
})
