import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'
import { prepareMobileDesktopProfile as prepareSqliteProfile } from '../fixtures/mobile-desktop.mjs'

test('agent plugin uses the originating model, persists settings and protects manual titles and cancelled writes', async ({ buddy }) => {
  test.setTimeout(180000)
  const requests = []
  const pending = []
  let hold = false
  let generated = 0
  const server = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const common = { id: `title-${requests.length}`, model: body.model, object: 'chat.completion.chunk', created: 1 }
    function send(delta, reason = 'stop') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: reason }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    }
    if (!body.tools?.length) {
      const finish = () => send({ content: `生成标题 ${++generated}` })
      if (hold)
        pending.push(finish)
      else finish()
      return
    }
    const tool = body.tools.find(tool => tool.function.name.startsWith('lexora_plugin_') && tool.function.description.includes('Generate and save a concise title'))
    const search = body.tools.find(tool => tool.function.name === 'lexora_tool_search')
    const last = body.messages.at(-1)
    const discovered = last.role === 'tool' && String(last.content).includes('alreadyDisclosed')
    if (!tool && search?.function.description.includes('Generate and save a concise title') && last.role !== 'tool') {
      send({ tool_calls: [{ index: 0, id: `search-${requests.length}`, type: 'function', function: { name: search.function.name, arguments: JSON.stringify({ query: '生成标题', limit: 1 }) } }] }, 'tool_calls')
    }
    else if (tool && (last.role !== 'tool' || discovered)) {
      send({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify({ summary: '整理本周项目计划' }) } }] }, 'tool_calls')
    }
    else {
      send({ content: '任务已处理。' })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('agent-title')
  try {
    let { app, page, diagnostics } = await instance.launch()
    await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { featureAnnouncementsEnabled: false } }))
    await expect(page.getByTestId('feature-discovery-reminder')).toHaveCount(0)
    await useSyntheticCredentialStorage({ app, page })
    await page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'title-fixture', displayName: 'Title fixture', api: 'openai-completions', baseUrl, enabled: true, models: ['primary', 'secondary'].map(id => ({ id, name: id, input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 })) })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'title-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('title-fixture', 'api_key')
      }
      finally { stop() }
      await providers.setDefaultModel({ providerId: 'title-fixture', modelId: 'primary', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    const source = path.join(instance.home, 'fixture-plugin')
    const pluginId = 'tests.title'
    await writeFixture(source)
    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
    await app.evaluate(({ dialog }, source) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    }, source)
    await page.getByTestId('extension-install-options').click()
    await page.getByTestId('extension-development').click()
    await expect(page.getByTestId('extension-install-review').getByRole('listitem').filter({ hasText: /^调用$/ })).toBeVisible()
    await page.getByTestId('extension-confirm-install').click()
    await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.extensions.list()).some(plugin => plugin.manifest.id === id), pluginId)).toBe(true)
    const settings = async () => {
      await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
      await page.locator(`[data-extension-id="${pluginId}"]`).getByRole('button', { name: '打开', exact: true }).click()
    }
    const taskPage = () => page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
    await settings()
    const toggle = () => page.locator(`[data-setting-id="${pluginId}.enabled"]`).getByRole('switch')
    await expect(toggle()).toBeChecked()
    await taskPage()
    async function send(text, newTask = false) {
      if (newTask) {
        await page.locator('#desktop-task-history').getByRole('button', { name: '新任务', exact: true }).click()
        await expect(page.locator('.desktop-chat-workspace-header__copy:visible')).toHaveText('新任务')
        await expect(page.locator('.desktop-chat-page.is-empty:not(.is-loading):visible')).toBeVisible()
      }
      const count = rows(instance.home, 'SELECT id FROM runs').length
      await page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => rows(instance.home, 'SELECT id FROM runs').length).toBe(count + 1)
    }
    const settled = async () => {
      await expect.poll(() => rows(instance.home, 'SELECT id FROM runs WHERE status IN (\'queued\', \'running\')').length).toBe(0)
      expect(rows(instance.home, 'SELECT id, error_code FROM runs WHERE status = \'failed\'')).toEqual([])
    }
    const latestTask = () => rows(instance.home, 'SELECT * FROM conversations ORDER BY created_at DESC LIMIT 1')[0]
    await send('整理本周项目计划', true)
    await settled()
    expect(latestTask()).toMatchObject({ title: '生成标题 1', title_source: 'generated' })
    expect(requests.filter(body => !body.tools?.length).map(body => body.model)).toEqual(['primary'])
    expect(JSON.stringify(requests[0].messages)).not.toContain('proactively')
    expect(requests[0].tools.some(tool => tool.function.name.startsWith('lexora_plugin_'))).toBe(false)
    expect(requests[0].tools.find(tool => tool.function.name === 'lexora_tool_search').function.description).toContain('Generate and save a concise title')
    const disclosed = requests.find(body => body.tools?.some(tool => tool.function.name.startsWith('lexora_plugin_')))
    expect(JSON.stringify(disclosed.messages)).toContain('proactively')
    const pluginToolName = disclosed.tools.find(tool => tool.function.description.includes('Generate and save a concise title')).function.name
    await expect(page.getByText('生成标题 1', { exact: true }).first()).toBeVisible()
    await page.getByRole('button', { name: '搜索 1 次 · 工具调用 1 次', exact: true }).click()
    const pluginRow = page.locator('.buddy-chat-tool').filter({ has: page.locator('.buddy-chat-tool__summary', { hasText: '标题自动生成 · 生成标题' }) })
    await expect(pluginRow.locator('.buddy-chat-tool__title')).toHaveText('工具调用')
    await expect(pluginRow.locator('.buddy-chat-tool__summary')).toHaveText('标题自动生成 · 生成标题')
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'plugin-tool-row.png'), animations: 'disabled' })

    await settings()
    const modelField = () => page.locator(`[data-setting-id="${pluginId}.model"]`)
    async function chooseSecondary() {
      await modelField().locator('.plugin-model-setting__select').click()
      await expect(page.locator('.desktop-model-picker__providers')).toContainText('Title fixture')
      await page.locator('.desktop-model-picker__search input').fill('secondary')
      await page.getByRole('menuitemradio', { name: 'secondary secondary', exact: true }).click()
      await expect(modelField()).toContainText('secondary · Title fixture')
    }
    await chooseSecondary()
    await modelField().getByRole('button', { name: '使用本轮模型', exact: true }).click()
    await expect.poll(() => page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)).toMatchObject({ model: null })
    await expect(modelField()).toContainText('使用本轮模型')
    await chooseSecondary()
    await expect.poll(() => page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)).toMatchObject({ model: { providerId: 'title-fixture', modelId: 'secondary' } })
    await taskPage()
    await send('重新整理发布计划', true)
    await settled()
    expect(latestTask()).toMatchObject({ title: '生成标题 2', title_source: 'generated' })
    expect(requests.filter(body => !body.tools?.length).map(body => body.model)).toEqual(['primary', 'secondary'])
    expect(requests.filter(body => body.tools?.length).every(body => body.model === 'primary')).toBe(true)
    expect(rows(instance.home, 'SELECT provider, model, purpose FROM usage_records WHERE source_entry_id LIKE \'plugin:%\'').map(row => row.model)).toEqual(['primary', 'secondary'])

    await page.evaluate(id => window.lexoraDesktop.extensions.configure(id, { model: { providerId: 'title-fixture', modelId: 'unavailable' } }), pluginId)
    await send('指定模型不可用时保留原名', true)
    await settled()
    expect(latestTask()).toMatchObject({ title: '指定模型不可用时保留原名', title_source: 'fallback' })
    expect(requests.filter(body => !body.tools?.length)).toHaveLength(2)
    await settings()
    await expect(modelField()).toContainText('unavailable · Title fixture（不可用）')
    await chooseSecondary()
    await taskPage()

    hold = true
    await send('等待命名时手动改名', true)
    await expect.poll(() => pending.length).toBe(1)
    const original = latestTask()
    await page.evaluate(id => window.lexoraDesktop.localChat.conversations.rename(id, '手动保留'), original.id)
    expect(latestTask()).toMatchObject({ title: '手动保留', updated_at: original.updated_at })
    pending.shift()()
    await settled()
    expect(latestTask()).toMatchObject({ title: '手动保留', title_source: 'manual' })
    const beforeProtected = requests.filter(body => !body.tools?.length).length
    await send('继续同一任务')
    await settled()
    expect(requests.filter(body => !body.tools?.length)).toHaveLength(beforeProtected)

    await instance.stop()
    ;({ app, page, diagnostics } = await instance.launch())
    await useSyntheticCredentialStorage({ app, page })
    await taskPage()
    const resumedRequests = requests.length
    await send('重启后继续同一任务')
    await settled()
    expect(requests[resumedRequests].tools.some(tool => tool.function.name === pluginToolName)).toBe(true)
    expect(requests.filter(body => !body.tools?.length)).toHaveLength(beforeProtected)

    await send('取消任务时不写入迟到标题', true)
    await expect.poll(() => pending.length).toBe(1)
    const beforeCancel = latestTask()
    const activeRun = rows(instance.home, 'SELECT id FROM runs WHERE status = \'running\'')[0]
    await page.evaluate(id => window.lexoraDesktop.localChat.chat.cancel(id), activeRun.id)
    pending.shift()()
    await settled()
    expect(latestTask()).toMatchObject({ title: beforeCancel.title, title_source: 'fallback' })

    hold = false
    const resumedTitle = `生成标题 ${generated + 1}`
    await send('取消后继续同一任务')
    await settled()
    expect(latestTask()).toMatchObject({ id: beforeCancel.id, title: resumedTitle, title_source: 'generated' })

    hold = true
    await send('禁用时不写入迟到标题', true)
    await expect.poll(() => pending.length).toBe(1)
    const beforeDisable = latestTask()
    await page.evaluate(id => window.lexoraDesktop.extensions.configure(id, { enabled: false }), pluginId)
    pending.shift()()
    await settled()
    expect(latestTask()).toMatchObject({ title: beforeDisable.title, title_source: 'fallback' })
    const count = requests.length
    await send('关闭功能后继续任务', true)
    await settled()
    expect(requests.slice(count).every(body => !body.tools?.some(tool => tool.function.name === pluginToolName))).toBe(true)
    await instance.stop()
    ;({ app, page, diagnostics } = await instance.launch())
    await settings()
    await expect(toggle()).not.toBeChecked()
    await expect(modelField()).toContainText('secondary · Title fixture')
    expect(await page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)).toMatchObject({ enabled: false, model: { providerId: 'title-fixture', modelId: 'secondary' } })
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

function rows(home, sql) {
  const database = new DatabaseSync(path.join(home, 'buddy/buddy.sqlite3'), { readOnly: true })
  try {
    return database.prepare(sql).all()
  }
  finally { database.close() }
}

async function writeFixture(directory) {
  const id = 'tests.title'
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, 'extension.json'), JSON.stringify({
    schemaVersion: 1,
    id,
    name: '标题自动生成',
    version: '1.0.0',
    apiVersion: 3,
    engines: { lexora: '*' },
    entry: 'extension.js',
    permissions: { agent: true, models: true, tasks: 'title' },
    contributes: {
      settings: {
        modules: [{ id: `${id}.settings`, title: '标题自动生成' }],
        groups: [{ id: `${id}.group`, module: `${id}.settings`, title: '命名' }],
        items: [
          { id: `${id}.enabled`, key: 'enabled', group: `${id}.group`, type: 'boolean', title: '启用', default: true },
          { id: `${id}.model`, key: 'model', group: `${id}.group`, type: 'model', title: '模型', default: null },
        ],
      },
      agent: { enabledWhen: 'enabled', instructions: `Please proactively call {{${id}.generate}} to name the task.`, tools: [{ id: `${id}.generate`, title: '生成标题', description: 'Generate and save a concise title', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false } }] },
    },
  }))
  await fs.writeFile(path.join(directory, 'extension.js'), `export const activate = ${activate.toString()}`)
}

function activate(context) {
  context.agent.registerTool(`${context.extension.id}.generate`, async (input, invocation) => {
    const task = await invocation.task.get()
    if (task.titleSource === 'manual')
      return { applied: false }
    const configuration = await context.configuration.get()
    const result = await invocation.models.generateText({ prompt: input.summary, model: configuration.model })
    return invocation.task.rename({ title: result.text })
  })
}

test('background plugin actions join their reply flow while preserving protected titles and independent usage', async ({ buddy }, testInfo) => {
  test.setTimeout(180000)
  const requests = []
  const pending = []
  let hold = true
  let fail = false
  let generated = 0
  const server = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const background = !body.tools?.length
    if (background && fail) {
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Fixture title generation failed', type: 'invalid_request_error' } }))
      return
    }
    const content = background ? `后台标题 ${++generated}` : '任务回答已完成。'
    const finish = () => {
      const common = { id: `action-${requests.length}`, model: body.model, object: 'chat.completion.chunk', created: 1 }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (!background)
        response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '检查任务目标和执行步骤。' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    }
    if (background && hold)
      pending.push(finish)
    else finish()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('background-title')
  try {
    await prepareSqliteProfile(instance.home, testInfo.outputPath('profile-preparation'))
    const { app, page, diagnostics } = await instance.launch({ storageAuthority: 'sqlite' })
    await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { featureAnnouncementsEnabled: false } }))
    await expect(page.getByTestId('feature-discovery-reminder')).toHaveCount(0)
    await useSyntheticCredentialStorage({ app, page })
    await page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'title-fixture', displayName: 'Title fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'primary', name: 'primary', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'title-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('title-fixture', 'api_key')
      }
      finally { stop() }
      await providers.setDefaultModel({ providerId: 'title-fixture', modelId: 'primary', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
    await page.locator('#desktop-task-history').getByRole('button', { name: '新任务', exact: true }).click()
    await page.locator('.desktop-chat-composer__prosemirror:visible').fill('安装插件前已有的任务')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => rows(instance.home, 'SELECT COUNT(*) AS count FROM runs WHERE status = \'completed\'')[0].count).toBe(1)
    const existingTask = rows(instance.home, 'SELECT id, title FROM conversations')[0]
    const source = path.join(instance.home, 'action-fixture')
    const pluginId = 'tests.actions'
    await writeActionFixture(source)
    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
    await app.evaluate(({ dialog }, source) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
    }, source)
    await page.getByTestId('extension-install-options').click()
    await page.getByTestId('extension-development').click()
    await expect(page.getByTestId('extension-install-review').getByRole('listitem').filter({ hasText: /^读取消息$/ })).toBeVisible()
    await page.getByTestId('extension-confirm-install').click()
    await expect.poll(() => page.evaluate(async id => (await window.lexoraDesktop.extensions.list()).some(plugin => plugin.manifest.id === id), pluginId)).toBe(true)
    const declaredActions = await page.evaluate(async id => (await window.lexoraDesktop.extensions.list()).find(plugin => plugin.manifest.id === id).manifest.contributes.agent.actions, pluginId)
    const manualAction = declaredActions.find(action => action.triggers.includes('user'))
    await page.locator(`[data-extension-id="${pluginId}"]`).getByRole('button', { name: '打开', exact: true }).click()
    const master = page.locator(`[data-setting-id="${pluginId}.enabled"]`).getByRole('switch')
    const model = page.locator(`[data-setting-id="${pluginId}.model"] .plugin-model-setting__select`)
    const updates = page.locator(`[data-setting-id="${pluginId}.updates"]`).getByRole('switch')
    await page.evaluate(id => window.lexoraDesktop.extensions.configure(id, { updateOnGoalChange: true }), pluginId)
    await expect(updates).toBeChecked()
    const preservedConfiguration = await page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)
    await expect(master).toBeChecked()
    await expect(model).toBeEnabled()
    await master.click()
    await expect(model).toBeDisabled()
    await expect(updates).toBeDisabled()
    await expect(master).toBeEnabled()
    const disabledConfiguration = await page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)
    expect(disabledConfiguration).toEqual({ ...preservedConfiguration, enabled: false })
    await expect(updates).toBeChecked()
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'title-settings-disabled.png'), animations: 'disabled' })
    await page.reload()
    await expect(model).toBeDisabled()
    await master.click()
    await expect(model).toBeEnabled()
    await expect(updates).toBeEnabled()
    expect(await page.evaluate(id => window.lexoraDesktop.extensions.configuration(id), pluginId)).toEqual(preservedConfiguration)
    await page.evaluate(id => window.lexoraDesktop.extensions.configure(id, { updateOnGoalChange: false }), pluginId)

    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
    const latest = () => rows(instance.home, 'SELECT * FROM conversations ORDER BY created_at DESC LIMIT 1')[0]
    async function send(text, fresh = false) {
      if (fresh) {
        await page.locator('#desktop-task-history').getByRole('button', { name: '新任务', exact: true }).click()
        await expect(page.locator('.desktop-chat-workspace-header__copy:visible')).toHaveText('新任务')
        await expect(page.locator('.desktop-chat-page.is-empty:not(.is-loading):visible')).toBeVisible()
      }
      const before = rows(instance.home, 'SELECT id FROM runs').length
      await page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => rows(instance.home, 'SELECT id FROM runs').length).toBe(before + 1)
      await expect.poll(() => rows(instance.home, 'SELECT id FROM runs WHERE status IN (\'queued\', \'running\')').length).toBe(0)
    }
    const settled = () => expect.poll(() => rows(instance.home, 'SELECT id FROM extension_invocations WHERE status = \'running\'').length).toBe(0)
    const backgroundRequests = () => requests.filter(body => !body.tools?.length).length
    const rename = (title) => {
      const { id, title_revision: revision } = latest()
      return page.evaluate(({ id, title, revision }) => window.lexoraDesktop.localChat.conversations.rename(id, title, revision), { id, title, revision })
    }
    async function expectActionInReplyFlow(status, target = page) {
      const invocation = rows(instance.home, `SELECT id FROM extension_invocations WHERE conversation_id = '${latest().id}' AND action_title = '重新生成标题' AND status = '${status}' ORDER BY started_at DESC LIMIT 1`)[0]
      expect(invocation).toBeDefined()
      const run = rows(instance.home, `SELECT id FROM runs WHERE conversation_id = '${latest().id}' ORDER BY started_at DESC LIMIT 1`)[0]
      const flow = target.locator(`[data-chat-row-key="agent-turn:${run.id}"]`)
      await expect(flow).toBeVisible()
      const collapsed = flow.locator('.buddy-chat-activity-group__header[aria-expanded="false"]')
      for (const header of await collapsed.all())
        await header.click()
      const tool = flow.locator(`[data-action-id="${invocation.id}"]`)
      await expect(tool).toBeVisible()
      await expect(tool).toHaveAttribute('data-action-status', status)
      await expect(tool.locator('.buddy-chat-tool__title')).toHaveText('工具调用')
      await expect(tool.locator('.buddy-chat-tool__summary')).toHaveText('重新生成标题')
      await expect(target.locator(`[data-chat-row-key="extension-action:${invocation.id}"]`)).toHaveCount(0)
      await expect.poll(async () => {
        const process = await flow.boundingBox()
        const answer = await target.locator('.buddy-chat-message-list .buddy-chat-message.is-assistant').last().boundingBox()
        return !!process && !!answer && process.y + process.height <= answer.y
      }).toBe(true)
    }
    await send('安装后继续原任务')
    await settled()
    expect(latest()).toMatchObject(existingTask)
    expect(backgroundRequests()).toBe(0)
    await send('整理项目发布计划', true)
    await expect.poll(() => pending.length).toBe(1)
    await expect(page.locator('.buddy-chat-message-list .buddy-chat-message.is-assistant')).toContainText('任务回答已完成。')
    await expectActionInReplyFlow('running')
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'background-title-running.png'), animations: 'disabled' })
    expect(latest().title_source).toBe('fallback')
    expect(rows(instance.home, `SELECT status FROM runs WHERE conversation_id = '${latest().id}'`)).toEqual([{ status: 'completed' }])
    expect(requests.at(-2).tools.length).toBeGreaterThan(0)
    expect(requests.at(-1).tools).toBeUndefined()
    expect(requests.filter(body => body.tools?.length).every(body => !body.tools.some(tool => tool.function.name.startsWith('lexora_plugin_')))).toBe(true)
    pending.shift()()
    await settled()
    expect(latest()).toMatchObject({ title: '后台标题 1', title_source: 'generated' })
    await expectActionInReplyFlow('completed')
    const savedTimeline = await page.evaluate(conversationId => window.lexoraDesktop.localChat.conversations.listTimeline({ conversationId }), latest().id)
    expect(savedTimeline.items.filter(item => item.kind === 'extension-action')).toEqual(expect.arrayContaining([expect.objectContaining({ extensionId: pluginId, title: '重新生成标题', status: 'completed', branchId: latest().active_branch_id })]))
    await page.reload()
    await expect(page.locator('.buddy-chat-message-list .buddy-chat-message.is-assistant')).toContainText('任务回答已完成。')
    await expectActionInReplyFlow('completed')
    const identities = page.locator('.buddy-chat-message-list .buddy-chat-agent-identity')
    await expect(identities).toHaveCount(1)
    const identityBounds = await identities.boundingBox()
    const answerBounds = await page.locator('.buddy-chat-message-list .buddy-chat-message.is-assistant').boundingBox()
    expect(identityBounds.y + identityBounds.height).toBeLessThanOrEqual(answerBounds.y)

    expect(rows(instance.home, 'SELECT run_id, invocation_id, purpose FROM usage_records WHERE purpose = \'extension.action\'')).toEqual([{ run_id: null, invocation_id: expect.any(String), purpose: 'extension.action' }])
    const inputActions = declaredActions.filter(action => action.triggers.includes('task:input:committed')).map(action => action.id).sort()
    expect(rows(instance.home, `SELECT action_id, status FROM extension_invocations WHERE conversation_id = '${latest().id}' AND trigger = 'task:input:committed' ORDER BY action_id`)).toEqual(inputActions.map(action_id => ({ action_id, status: 'completed' })))
    await expect(page.locator('.buddy-chat-agent-turn [data-action-id]')).toHaveCount(inputActions.length + 1)
    const status = await page.evaluate(conversationId => window.lexoraDesktop.localChat.runs.status({ conversationId }), latest().id)
    expect(status.tokens.totals).toMatchObject({ totalTokens: 60, recordCount: 2 })
    expect(status.tokens.byPurpose.find(entry => entry.purpose === 'extension.action')).toMatchObject({ totalTokens: 30, recordCount: 1 })
    expect(status.tokens.byModel).toMatchObject([{ modelId: 'primary', totalTokens: 60, runCount: 1 }])
    expect(status.activity.runs.chat.total).toBe(1)
    await send('补充测试范围')
    await settled()
    expect(backgroundRequests()).toBe(1)
    const [anchor] = rows(instance.home, `SELECT id, run_id FROM messages WHERE conversation_id = '${latest().id}' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1`)

    await rename('手动保留')
    await send('继续完成细节')
    await settled()
    expect(backgroundRequests()).toBe(1)
    const taskId = latest().id
    const database = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'))
    database.prepare('UPDATE conversations SET title_revision = 0 WHERE id = ?').run(taskId)
    database.close()
    await send('历史标题也应保留')
    await settled()
    expect(backgroundRequests()).toBe(1)

    hold = false
    await page.locator('[data-workbench-menu="task.actions"]:visible').click()
    await page.locator('.n-dropdown-menu').getByText(manualAction.title, { exact: true }).click()
    await expect.poll(() => latest().title).toBe('后台标题 2')
    await settled()
    await expectActionInReplyFlow('completed')
    await page.evaluate(id => window.lexoraDesktop.extensions.configure(id, { updateOnGoalChange: true }), pluginId)
    const { active_branch_id: originId, title_revision: revision, title: generatedTitle } = latest()
    const toggle = page.getByTestId('conversation-canvas-toggle').filter({ visible: true })
    await toggle.click()
    const canvas = page.getByTestId('conversation-canvas').filter({ visible: true })
    const answer = canvas.locator(`[data-node-id="answer:${anchor.run_id}"][data-kind="answer"][data-status="completed"]`)
    await canvas.getByTestId('canvas-fit').click()
    await canvas.getByTestId('canvas-reset-zoom').click()
    await answer.hover()
    const forkFromHere = answer.getByRole('button', { name: '从这里分支', exact: true })
    await forkFromHere.hover()
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'historical-answer-fork.png'), animations: 'disabled' })
    await forkFromHere.click()
    await expect(page.getByTestId('followup-source-preview')).toHaveText('任务回答已完成。')
    const beforeSide = backgroundRequests()
    const sidePrompt = '只在副本中核对索引，不改变原任务'
    await send(sidePrompt)
    await expect.poll(backgroundRequests).toBe(beforeSide + 1)
    const sideMessages = JSON.stringify(requests.filter(body => !body.tools?.length).at(-1).messages)
    expect(sideMessages).toContain(sidePrompt)
    expect(sideMessages).toContain('补充测试范围')
    expect(sideMessages).not.toContain('历史标题也应保留')
    const forks = rows(instance.home, `SELECT id, forked_from_message_id FROM conversation_branches WHERE conversation_id = '${taskId}' AND parent_branch_id = '${originId}'`)
    expect(forks).toEqual([{ id: expect.any(String), forked_from_message_id: anchor.id }])
    const sideId = forks[0].id
    await expect.poll(() => rows(instance.home, `SELECT status FROM extension_invocations WHERE branch_id = '${sideId}' AND trigger = 'task:turn:completed' AND action_id = '${manualAction.id}'`)).toEqual([{ status: 'skipped' }])
    expect(latest()).toMatchObject({ title: generatedTitle, title_source: 'generated', title_revision: revision, active_branch_id: originId })
    await expect(page.locator('.desktop-chat-workspace-header__copy:visible')).toHaveText(generatedTitle)
    await toggle.click()
    const transcript = page.locator('.buddy-chat-message-list:visible')
    const sideNavigation = transcript.getByRole('group', { name: '分支 2 / 2', exact: true })
    await transcript.getByText(sidePrompt, { exact: true }).hover()
    await sideNavigation.hover()
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'fork-protected-title.png'), animations: 'disabled' })
    await sideNavigation.getByRole('button', { name: '上一条分支', exact: true }).click()
    await expect(transcript.getByText('历史标题也应保留', { exact: true })).toBeVisible()
    await expect(transcript.getByText(sidePrompt, { exact: true })).toHaveCount(0)
    await send('把主目标调整为插件架构评审')
    await expect.poll(() => latest().title).toBe('后台标题 4')
    await settled()
    await expectActionInReplyFlow('completed')

    hold = true
    await page.locator('[data-workbench-menu="task.actions"]:visible').click()
    await page.locator('.n-dropdown-menu').getByText(manualAction.title, { exact: true }).click()
    await expect.poll(() => pending.length).toBe(1)
    await expectActionInReplyFlow('running')
    await rename('用户最终命名')
    pending.shift()()
    await settled()
    expect(latest().title).toBe('用户最终命名')

    hold = false
    fail = true
    await send('标题生成失败时保留正常回答', true)
    await settled()
    const failedAction = page.locator('[data-action-status="failed"]').filter({ hasText: '重新生成标题' })
    const issue = page.locator('.buddy-chat-message-list').getByRole('button', { name: '1 项异常', exact: true })
    await expect(failedAction.or(issue).first()).toBeVisible()
    if (await issue.isVisible())
      await issue.click()
    await expect(failedAction).toBeVisible()
    await expectActionInReplyFlow('failed')
    expect(latest().title_source).toBe('fallback')
    await page.screenshot({ path: path.join(instance.artifactDirectory, 'title-action-failure.png'), animations: 'disabled' })

    hold = true
    fail = false
    await send('停用插件时保留输入标题', true)
    await expect.poll(() => pending.length).toBe(1)
    const original = latest().title
    const runningIds = new Set(rows(instance.home, 'SELECT id FROM extension_invocations WHERE status = \'running\'').map(action => action.id))
    await page.evaluate(id => window.lexoraDesktop.extensions.enable(id, false), pluginId)
    pending.shift()()
    await settled()
    expect(latest().title).toBe(original)
    const stoppedActions = rows(instance.home, `SELECT id, action_id, status FROM extension_invocations WHERE conversation_id = '${latest().id}'`)
    const stoppedNaming = stoppedActions.filter(action => runningIds.has(action.id))
    expect(stoppedNaming.length).toBeGreaterThan(0)
    expect(stoppedNaming.every(action => action.status === 'cancelled')).toBe(true)
    expect(stoppedActions.every(action => ['cancelled', 'completed', 'skipped'].includes(action.status))).toBe(true)
    await expect(page.locator('[data-workbench-menu="task.actions"]:visible')).toHaveCount(0)
    await expectActionInReplyFlow('cancelled')
    expect(rows(instance.home, 'SELECT id FROM runs WHERE status = \'failed\'')).toEqual([])
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
    const persistedTaskId = latest().id
    const beforeRestart = await page.evaluate(conversationId => window.lexoraDesktop.localChat.conversations.listTimeline({ conversationId }), persistedTaskId)
    await instance.stop()
    const restarted = await instance.launch({ storageAuthority: 'sqlite' })
    await expect(restarted.page.locator('.buddy-chat-message-list .buddy-chat-message.is-assistant')).toContainText('任务回答已完成。')
    await expectActionInReplyFlow('cancelled', restarted.page)
    const afterRestart = await restarted.page.evaluate(conversationId => window.lexoraDesktop.localChat.conversations.listTimeline({ conversationId }), persistedTaskId)
    expect(afterRestart.items.filter(item => item.kind === 'extension-action')).toEqual(beforeRestart.items.filter(item => item.kind === 'extension-action'))
    expect(afterRestart.runs).toEqual(beforeRestart.runs)
    expect(restarted.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

async function writeActionFixture(directory) {
  const id = 'tests.actions'
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, 'extension.json'), JSON.stringify({
    schemaVersion: 1,
    id,
    name: '后台动作测试',
    version: '1.0.0',
    apiVersion: 3,
    engines: { lexora: '*' },
    entry: 'extension.js',
    permissions: { agent: true, models: true, tasks: 'title', taskMessages: true },
    contributes: {
      conditions: [{ id: `${id}.available`, inputs: ['configuration', 'form'] }],
      settings: { items: [
        { id: `${id}.enabled`, key: 'enabled', group: 'settings.general.general', type: 'boolean', title: '启用', default: true },
        { id: `${id}.updates`, key: 'updateOnGoalChange', group: 'settings.general.general', type: 'boolean', title: '允许更新', default: false, enabledWhen: { condition: `${id}.available` } },
        { id: `${id}.model`, key: 'model', group: 'settings.general.general', type: 'model', title: '模型', default: null, enabledWhen: { condition: `${id}.available` } },
      ] },
      agent: { enabledWhen: 'enabled', actions: [
        { id: `${id}.generate`, title: '重新生成标题', triggers: ['task:created', 'task:reply:started', 'task:turn:completed', 'user'], execution: 'background' },
        ...Array.from({ length: 15 }, (_, index) => ({ id: `${id}.read${index}`, title: `Read ${index}`, triggers: ['task:input:committed'] })),
      ] },
    },
  }))
  await fs.writeFile(path.join(directory, 'extension.js'), `export const activate = ${activateActionFixture.toString()}`)
}

async function activateActionFixture(context) {
  context.conditions.register(`${context.extension.id}.available`, ctx => ctx.configuration.status === 'available' && ctx.configuration.values.enabled === true)
  for (let index = 0; index < 15; index++) {
    context.agent.registerAction(`${context.extension.id}.read${index}`, async (invocation) => {
      await invocation.task.messages()
      return { status: 'completed' }
    })
  }
  const stored = await context.storage.get()
  const pending = new Set(stored?.pendingTasks ?? [])
  const save = () => context.storage.set({ pendingTasks: [...pending] })
  context.agent.registerAction(`${context.extension.id}.generate`, async (invocation) => {
    const config = await context.configuration.get()
    const task = await invocation.task.get()
    const cause = invocation.cause.type
    if (cause !== 'user' && ['manual', 'legacy'].includes(task.titleSource))
      return { status: 'skipped' }
    if (cause === 'task:created') {
      pending.add(task.id)
      await save()
      return { status: 'skipped' }
    }
    if (cause === 'task:reply:started' && (task.titleSource !== 'fallback' || !pending.has(task.id)))
      return { status: 'skipped' }
    const messages = await invocation.task.messages()
    if (cause === 'task:turn:completed' && (!config.updateOnGoalChange || task.titleSource !== 'generated' || messages.filter(message => message.role === 'user').length < 2))
      return { status: 'skipped' }
    const result = await invocation.models.generateText({ prompt: JSON.stringify(messages) })
    const saved = await invocation.task.rename({ title: result.text })
    pending.delete(task.id)
    await save()
    return { status: saved.applied ? 'completed' : 'skipped' }
  })
}
