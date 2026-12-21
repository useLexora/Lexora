import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test as base, expect, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

const assistantMarkdown = '已收到完整文本。\n\n```md\n[示例](artifact:demo)\n\n保留空行。\n```'

const test = base.extend({ pasteChat: async ({ buddy }, use) => {
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    const common = { id: `text-${requests.length}`, model: 'paste-fixture', object: 'chat.completion.chunk', created: 1 }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', content: assistantMarkdown }, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('pasted-text')
  try {
    const application = await instance.launch()
    await useSyntheticCredentialStorage(application)
    await application.page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'paste-fixture', displayName: 'Paste fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'paste-fixture', name: 'Paste fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'paste-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('paste-fixture', 'api_key')
      }
      finally { stop() }
      await providers.setDefaultModel({ providerId: 'paste-fixture', modelId: 'paste-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await application.page.reload()
    await use({ application, instance, requests })
  }
  finally {
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
} })

test('long pasted text survives restart, reaches the model in full and remains readable in history', async ({ pasteChat }) => {
  const { instance, requests } = pasteChat
  let { application } = pasteChat
  const text = `  // 原始文本：保留缩进、空行与末尾换行\n\n${Array.from({ length: 24 }, (_, index) => `\tconst line${index} = "中文 <tag> & spaces  ";`).join('\n')}\n\n`
  let editor = application.page.locator('.desktop-chat-composer__prosemirror:visible')
  await expect(editor).toBeVisible()
  await editor.fill('请检查这段代码：')
  await editor.press('ControlOrMeta+End')
  await paste(application, text)
  await expect(editor.locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
  const stored = readDatabase(instance.home, db => db.prepare('SELECT id, name, stored_path FROM attachments WHERE name_source = ? LIMIT 1').get('clipboard'))
  expect(await fs.readFile(stored.stored_path, 'utf8')).toBe(text)

  await instance.stop()
  application = await instance.launch()
  await useSyntheticCredentialStorage(application)
  await application.page.reload()
  editor = application.page.locator('.desktop-chat-composer__prosemirror:visible')
  const material = application.page.locator('.desktop-chat-composer-wrap:visible [data-resource-card]')
  await expect(editor.locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
  await application.page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status = ?').get('completed').count)).toBe(1)
  expect(requests).toHaveLength(1)
  const content = requests[0].messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')).join('\n')
  expect(content).toContain('请检查这段代码：')
  expect(content).toContain(text)
  const sent = readDatabase(instance.home, db => db.prepare('SELECT stored_path FROM attachments WHERE id = ?').get(stored.id))
  expect(await fs.readFile(sent.stored_path, 'utf8')).toBe(text)
  await application.page.locator('.buddy-chat-message.is-user').hover()
  await application.page.getByRole('button', { name: '编辑输入', exact: true }).click()
  await expect(editor.locator('[data-type="chat-resource-reference"]')).toHaveCount(1)
  await expect(material).toHaveCount(1)
  await material.getByRole('button', { name: stored.name }).click()
  await expect(application.page.locator('.composer-text-preview')).toContainText('原始文本：保留缩进、空行与末尾换行')
  expect(application.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('copying a panel-only historical message pastes the attachment into the current draft and undoes in one step', async ({ pasteChat }) => {
  const { application: { app, page, diagnostics }, instance } = pasteChat
  const name = 'panel-only.txt'
  const bytes = '仅在面板中的附件。\r\n\t保留原始字节。\n'
  const composer = page.locator('.desktop-chat-composer-wrap:visible')
  const editor = composer.locator('.desktop-chat-composer__prosemirror')
  const cards = composer.locator('[data-resource-card]')
  await composer.evaluate((element, { name, bytes }) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], name, { type: 'text/plain' }))
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, { name, bytes })
  await expect(cards).toContainText(name)
  await expect(editor).toHaveText('')
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?').get('completed').n)).toBe(1)
  const history = page.locator('.buddy-chat-message.is-user')
  await expect(history.locator('[data-resource-card]')).toContainText(name)
  const messageId = await history.getAttribute('data-message-id')
  const readSource = () => readDatabase(instance.home, db => db.prepare(`SELECT m.content_json, a.id, a.stored_path FROM messages m
    JOIN attachments a ON a.message_id = m.id WHERE m.id = ? AND a.name = ?`).get(messageId, name))
  const original = readSource()
  expect(original).toBeTruthy()
  await expect(cards).toHaveCount(0)
  const draftText = '保留当前草稿：'
  await editor.fill(draftText)
  await app.evaluate(({ clipboard }) => clipboard.clear())
  await history.hover()
  await history.getByRole('button', { name: '复制', exact: true }).click()
  const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
  await expect.poll(readClipboard).toContain(name)
  await editor.press('ControlOrMeta+End')
  await editor.press('ControlOrMeta+v')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(name)
  await expect(editor).toContainText(draftText)
  await editor.press('ControlOrMeta+z')
  await expect(cards).toHaveCount(0)
  await expect(editor).toHaveText(draftText)
  await expect(history.locator('[data-resource-card]')).toContainText(name)
  expect(readSource()).toEqual(original)
  expect(await fs.readFile(original.stored_path, 'utf8')).toBe(bytes)

  await page.evaluate(() => {
    const text = '@panel-only.txt'
    return window.lexoraDesktop.clipboard.writeText(text, `<span data-lexora-user-input="00000000-0000-4000-8000-000000000000">${text}</span>`)
  })
  await editor.press('ControlOrMeta+v')
  await expect(editor).toContainText(name)
  await expect(composer.getByRole('status').filter({ hasText: '已粘贴为文本' })).toBeVisible()
  await expect(cards).toHaveCount(0)

  const answer = page.locator('[data-message-id]').filter({ has: page.getByText('已收到完整文本。', { exact: true }) })
  await answer.hover()
  await answer.locator('.buddy-chat-action-toolbar').getByRole('button', { name: '复制', exact: true }).click()
  await expect.poll(readClipboard).toBe(assistantMarkdown)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

async function paste(application, text) {
  await application.app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text)
  await application.page.locator('.desktop-chat-composer__prosemirror:visible').press('ControlOrMeta+v')
}

function readDatabase(home, read) {
  const database = new DatabaseSync(path.join(home, 'buddy/buddy.sqlite3'), { readOnly: true })
  try {
    return read(database)
  }
  finally {
    database.close()
  }
}
