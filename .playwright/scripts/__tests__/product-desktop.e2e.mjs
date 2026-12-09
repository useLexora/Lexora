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
  await page.getByRole('button', { name: '已核对，移除此恢复项' }).click()
  await notificationButton().click()
  await expect(recoveryEntries()).toHaveCount(1)
  await recoveryEntries().click()
  await expect(page.getByText('Recover unconfirmed desktop input', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '保存为新草稿', exact: true }).click()
  await expect(page.locator('.tiptap:visible').filter({ hasText: 'Recover unconfirmed desktop input' })).toBeVisible()
  const result = await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat
    return { drafts: (await api.composerDrafts.list()).map(draft => ({ draftId: draft.draftId, content: draft.content })), recovery: await api.runtime.listRecovery() }
  })
  expect(result.recovery).toEqual([])
  await notificationButton().click()
  await expect(page.locator('.desktop-notification-center')).toBeVisible()
  await expect(recoveryEntries()).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(result.drafts.find(draft => draft.draftId === proof.originalDraftId)?.content.body[0].content[0].text).toContain('Persist the candidate input')
  await fs.writeFile(test.info().outputPath('product-desktop.json'), JSON.stringify({ ...proof, ...result }, null, 2))
  await page.screenshot({ path: test.info().outputPath('product-desktop.png') })
})

test('draft recovery uses the source task conflict dialog and withdraws the matching reminder from either entry point', async ({ buddy }) => {
  const instance = await buddy.createInstance('task-draft-conflict')
  await prepareProfile(instance.home)
  const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'))
  try {
    const at = new Date().toISOString()
    db.prepare('INSERT INTO conversations (id, title, active_branch_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('draft-task', '草稿来源测试', 'draft-branch', at, at)
    db.prepare('INSERT INTO conversation_branches (id, conversation_id, created_at) VALUES (?, ?, ?)').run('draft-branch', 'draft-task', at)
  }
  finally { db.close() }
  const { page } = await instance.launch({ storageAuthority: 'sqlite' })
  await page.locator('[data-task-id="draft-task"] .desktop-task-sidebar__task').click()
  const editor = page.locator('.desktop-workbench-area__tasks .tiptap:visible').first()
  await editor.fill('Initial input')
  const readDraft = async () => {
    const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
    let id
    try {
      id = db.prepare('SELECT id FROM composer_drafts WHERE conversation_id = ? AND branch_id = ? AND scope_kind = ?').get('draft-task', 'draft-branch', 'conversation_branch')?.id
    }
    finally { db.close() }
    return id ? page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), id) : null
  }
  await expect.poll(async () => (await readDraft())?.content.body).toContainEqual({ type: 'paragraph', content: [{ type: 'text', text: 'Initial input' }] })
  const reminders = () => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).items.filter(item => item.kind === 'operation.recovery'))
  for (const entry of ['notification', 'task']) {
    const remoteText = `Saved by another editor (${entry})`
    const localText = `Unsent local input (${entry})`
    await page.evaluate(async ({ draft, remoteText }) => {
      await window.lexoraDesktop.localChat.composerDrafts.save({ draftId: draft.draftId, expectedRevision: draft.revision, executionConfig: draft.executionConfig, modelSelection: draft.modelSelection, participants: draft.participants, content: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: remoteText }] }], panelResourceIds: [] } }, draft.scope)
    }, { draft: await readDraft(), remoteText })
    await editor.fill(localText)
    const review = page.getByRole('button', { name: '选择输入', exact: true })
    await expect(review).toBeVisible()
    await expect.poll(reminders).toHaveLength(1)
    if (entry === 'notification') {
      await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
      const source = page.locator('.desktop-notification-center').getByRole('button', { name: /草稿未保存/ })
      await expect(source).toContainText('草稿来源测试')
      await expect(source).toContainText(localText)
      await source.click()
    }
    else { await review.click() }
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

test('edit recovery opens the accepted branch despite the remembered tab, resumes the exact editor and copies without overwriting it', async ({ buddy }, testInfo) => {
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
  for (const decision of ['accepted', 'uncertain']) {
    const method = 'chat.editUserMessage'
    const commandId = `fixture-edit-${decision}`
    const draftId = decision === 'accepted' ? 'consumed-edit-draft' : draft.draftId
    const intent = { draftId, expectedRevision: String(draft.revision), conversationId, userMessageId }
    const content = decision === 'accepted' ? { ...draft.content, body: [{ type: 'paragraph', content: [{ type: 'text', text: accepted }] }] } : draft.content
    const { record } = await store.create({ identity, method, envelope: { commandId, expectedServiceInstanceId: identity.serviceInstanceId, dataGeneration: owner.dataGeneration, intent }, recovery: { draftId, scope: draft.scope, editSequence: intent.expectedRevision, content, modelSelection: draft.modelSelection, executionConfig: draft.executionConfig } })
    if (decision === 'accepted')
      await store.decide(record, { method, commandId, dataGeneration: owner.dataGeneration, decision, decidedAt: at, target: { conversationId, branchId: child }, result: {} })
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
  const review = async (state) => {
    await page.locator('.desktop-app-sidebar__notification-trigger:visible').click()
    await page.locator('.desktop-notification-center').getByRole('button', { name: new RegExp(state) }).click()
    await expect(page.getByText('历史消息编辑', { exact: true })).toBeVisible()
  }
  await review('已确认受理')
  await page.getByRole('button', { name: '打开已受理的编辑分支' }).click()
  await expect(taskView(child).locator('[data-message-id="accepted-question"]')).toContainText(accepted)
  await expect(taskView(child).locator(`[data-message-id="${userMessageId}"]`)).toHaveCount(0)
  await expect(page.getByText('历史消息编辑', { exact: true })).toHaveCount(0)
  await capture('01-accepted-branch')

  await review('已确认未受理')
  await page.getByRole('button', { name: '打开编辑草稿' }).click()
  const source = taskView(parent)
  await expect(source.locator(`[data-message-id="${userMessageId}"]`)).toContainText('正在编辑此消息')
  await expect(editor(source)).toHaveText(unsent)
  await capture('02-original-edit-draft')
  await editor(source).fill(newer)
  const readEdit = () => page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), draft.draftId)
  await expect.poll(async () => (await readEdit()).content.body[0].content[0].text).toBe(newer)
  const saved = await readEdit()
  expect(saved.revision).toBeGreaterThan(draft.revision)

  await review('已确认未受理')
  await expect(page.getByRole('button', { name: '打开编辑草稿' })).toHaveCount(0)
  await page.getByRole('button', { name: '打开恢复草稿' }).click()
  const copy = page.locator('.workbench__view:visible').filter({ has: page.locator('.desktop-chat-composer__prosemirror', { hasText: unsent }) })
  await expect(editor(copy)).toHaveText(unsent)
  const copiedId = await copy.getAttribute('data-resource-id')
  expect(copiedId).not.toBe(draft.draftId)
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.notifications.list()).items.filter(item => item.kind === 'operation.recovery').map(item => item.revision))).toEqual(['accepted'])
  expect(await page.evaluate(id => window.lexoraDesktop.localChat.composerDrafts.get(id), copiedId)).toMatchObject({ scope: { kind: 'task', draftId: copiedId }, content: draft.content })
  expect(await readEdit()).toEqual(saved)
  await expect(editor(source)).toHaveText(newer)
  await capture('03-recovered-copy-and-source')
})
