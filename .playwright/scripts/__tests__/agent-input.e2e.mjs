import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'
import { readRunSession } from '../fixtures/session-tree.mjs'

const { PhotonImage } = createRequire(new URL('../../../apps/buddy/package.json', import.meta.url))('@silvia-odwyer/photon-node')

for (const [dimensions, daemon] of [[[2, 1], false], [[2400, 1200], false], [[80, 48], true]]) {
  test(`image ${dimensions.join('x')} keeps its preview, original and stable model input across ${daemon ? 'daemon' : 'desktop'} restart`, async ({ buddy }) => {
    test.skip(daemon && process.platform !== 'linux', 'The daemon Desktop fixture requires Linux')
    const launchOptions = daemon ? { serviceMode: 'daemon', storageAuthority: 'sqlite' } : undefined
    const requests = []
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end()
        return
      }
      const chunks = []
      for await (const chunk of request)
        chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      const common = { id: `image-${requests.length}`, model: 'image-fixture', object: 'chat.completion.chunk', created: 1 }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', content: 'Image reference received.' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const instance = await buddy.createInstance('image-input')
    try {
      if (daemon) {
        await instance.launch({ storageAuthority: 'sqlite' })
        await instance.stop()
      }
      let application = await instance.launch(launchOptions)
      await useSyntheticCredentialStorage(application)
      await application.page.evaluate(async (baseUrl) => {
        const providers = window.lexoraDesktop.localChat.providers
        await providers.upsertCustom({
          id: 'image-fixture',
          displayName: 'Image fixture',
          api: 'openai-completions',
          baseUrl,
          enabled: true,
          models: [{ id: 'image-fixture', name: 'Image fixture', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }],
        })
        const stop = providers.onAuthChallenge((challenge) => {
          if (challenge.providerId === 'image-fixture' && challenge.type === 'secret')
            void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
        })
        try {
          await providers.login('image-fixture', 'api_key')
        }
        finally {
          stop()
        }
        await providers.setDefaultModel({ providerId: 'image-fixture', modelId: 'image-fixture', reasoning: null })
      }, `http://127.0.0.1:${server.address().port}/v1`)
      await application.page.reload()
      const editor = application.page.locator('.desktop-chat-composer__prosemirror:visible')
      await expect(editor).toBeVisible()
      const pixels = new PhotonImage(new Uint8Array(dimensions[0] * dimensions[1] * 4).fill(255), ...dimensions)
      let image
      try {
        image = Buffer.from(pixels.get_bytes()).toString('base64')
      }
      finally {
        pixels.free()
      }
      await application.page.evaluate((data) => {
        const transfer = new DataTransfer()
        transfer.items.add(new File([Uint8Array.from(atob(data), character => character.charCodeAt(0))], 'image-fixture.png', { type: 'image/png' }))
        document.querySelector('.desktop-chat-composer-wrap').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      }, image)
      const card = application.page.locator('.composer-resource-strip__card')
      await expect(card.locator('img')).toHaveJSProperty('naturalWidth', dimensions[0])
      await card.getByRole('button').first().click()
      await expect(application.page.getByRole('dialog').getByText(`${dimensions[0]} × ${dimensions[1]}`, { exact: true })).toBeVisible()
      await application.page.keyboard.press('Escape')
      await editor.fill('Inspect the attached image.')
      await application.page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => completedRuns(instance.home)).toBe(1)
      expect(requests).toHaveLength(1)
      const sentImages = imageUrls(requests[0])
      expect(sentImages).toHaveLength(1)
      const sentData = sentImages[0].split(',')[1]
      const decoded = PhotonImage.new_from_byteslice(Buffer.from(sentData, 'base64'))
      try {
        expect(decoded.get_width()).toBe(Math.min(dimensions[0], 2000))
        expect(decoded.get_height()).toBe(dimensions[1] * Math.min(1, 2000 / dimensions[0]))
      }
      finally {
        decoded.free()
      }
      const originalPath = readDatabase(instance.home, database => database.prepare('SELECT stored_path FROM attachments WHERE message_id IS NOT NULL LIMIT 1').get().stored_path)
      expect((await fs.readFile(originalPath)).toString('base64')).toBe(image)
      const first = readRunSession(instance.home)
      const firstJournal = JSON.stringify(first.records)
      expect(firstJournal).toContain('"buddyInput"')
      expect(firstJournal).not.toContain(image)
      expect(firstJournal).not.toContain(sentData)
      expect(firstJournal).not.toContain('[Image omitted:')

      await expect(application.page.locator('.buddy-chat-message-content__attachment img')).toHaveJSProperty('naturalWidth', dimensions[0])
      await instance.stop()
      application = await instance.launch(launchOptions)
      await useSyntheticCredentialStorage(application)
      await application.page.reload()
      await expect(application.page.locator('.buddy-chat-message-content__attachment img')).toHaveJSProperty('naturalWidth', dimensions[0])
      const resumed = application.page.locator('.desktop-chat-composer__prosemirror:visible')
      await expect(resumed).toBeVisible()
      await resumed.fill('Describe the same image again.')
      await application.page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => completedRuns(instance.home)).toBe(2)
      expect(requests).toHaveLength(2)
      expect(imageUrls(requests[1])).toEqual(sentImages)
      expect((await fs.readFile(originalPath)).toString('base64')).toBe(image)
      const resumedTree = readRunSession(instance.home)
      expect(resumedTree.locator).toBe(first.locator)
      expect(resumedTree.records.slice(0, first.records.length)).toEqual(first.records)
      expect(resumedTree.records.length).toBeGreaterThan(first.records.length)
      const journal = JSON.stringify(resumedTree.records)
      expect(journal).not.toContain(image)
      expect(journal).not.toContain(sentData)
      expect(journal).not.toContain('[Image omitted:')
      const references = resumedTree.records.filter(entry => entry.type === 'message' && entry.message.buddyInput)
      expect(references).toHaveLength(2)
      expect(new Set(references.map(entry => entry.message.buddyInput.messageId)).size).toBe(2)
      expect(application.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
    }
    finally {
      await instance.stop()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
}

test('codemode defaults on, executes native sandbox tools and stays disabled after opting out and restarting', async ({ buddy }) => {
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push(payload)
    const enabled = payload.tools?.some(tool => tool.function?.name === 'codemode')
    const execute = enabled && payload.messages.findLastIndex(message => message.role === 'user') > payload.messages.findLastIndex(message => message.role === 'tool')
    const input = JSON.stringify(payload.messages.findLast(message => message.role === 'user')?.content)
    const code = input.includes('deadline')
      ? '// @options: {"timeout_ms": 50}\nwhile (true) {}'
      : input.includes('cancel-worker')
        ? 'await tools.write({ path: "worker-ready.txt", content: "worker-ready" }); while (true) {}'
        : 'await tools.write({ path: "codemode-result.txt", content: "codemode verified" }); text(await tools.read({ path: "codemode-result.txt" }));'
    const common = { id: `codemode-${requests.length}`, model: 'codemode-fixture', object: 'chat.completion.chunk', created: 1 }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const delta = execute
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `script-${requests.length}`, type: 'function', function: { name: 'codemode', arguments: JSON.stringify({ code }) } }] }
      : { role: 'assistant', content: 'Codemode preference verified.' }
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: execute ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('codemode-native')
  try {
    let desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    await desktop.page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'codemode-fixture', displayName: 'Codemode fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'codemode-fixture', name: 'Codemode fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'codemode-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('codemode-fixture', 'api_key')
      }
      finally {
        stop()
      }
      await providers.setDefaultModel({ providerId: 'codemode-fixture', modelId: 'codemode-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await desktop.page.reload()
    const send = async (text, count) => {
      await desktop.page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await desktop.page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect.poll(() => completedRuns(instance.home)).toBe(count)
    }
    await send('Verify the default tools.', 1)
    expect(requests.at(-1).tools.map(tool => tool.function?.name)).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'codemode']))
    const scriptResult = requests.at(-1).messages.findLast(message => message.role === 'tool' && message.content.includes('Script completed'))
    expect(scriptResult?.content).toContain('codemode verified')
    const journal = JSON.stringify(readRunSession(instance.home).records)
    expect(journal).toContain('"nestedCalls"')
    expect(journal).toContain('codemode-result.txt')
    await send('Exercise the deadline.', 2)
    expect(requests.at(-1).messages.findLast(message => message.role === 'tool')?.content).toContain('timed out')
    await desktop.page.locator('.desktop-chat-composer__prosemirror:visible').fill('Run cancel-worker until stopped.')
    await desktop.page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(async () => {
      const row = readDatabase(instance.home, db => db.prepare('SELECT conversation_id FROM runs WHERE status=\'running\'').get())
      expect(row).toBeDefined()
      expect(await fs.readFile(path.join(instance.home, 'buddy/conversations', row.conversation_id, 'workspace/worker-ready.txt'), 'utf8')).toBe('worker-ready')
    }).toPass({ timeout: 10000 })
    await desktop.page.getByRole('button', { name: '停止运行', exact: true }).click()
    await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status=\'cancelled\'').get().count)).toBe(1)
    await send('Run another script after cancellation.', 3)
    expect(requests.at(-1).messages.findLast(message => message.role === 'tool')?.content).toContain('codemode verified')
    await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { codemode: 'only' } }))
    await send('Verify code-only tools.', 4)
    expect(requests.at(-1).tools.some(tool => tool.function?.name === 'read')).toBe(false)
    expect(requests.at(-1).tools.some(tool => tool.function?.name === 'codemode')).toBe(true)
    await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { codemode: 'on' } }))
    await send('Verify mixed tools again.', 5)
    expect(requests.at(-1).tools.map(tool => tool.function?.name)).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'codemode']))
    await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { codemode: 'off' } }))
    await send('Verify ordinary tools again.', 6)
    expect(requests.at(-1).tools.some(tool => tool.function?.name === 'codemode')).toBe(false)
    await instance.stop()
    desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    await desktop.page.reload()
    await send('Verify tools after restart.', 7)
    expect(requests.at(-1).tools.some(tool => tool.function?.name === 'codemode')).toBe(false)
    expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('model retries retain their run budget, expose progress and allow cancelling unlimited backoff', async ({ buddy }) => {
  const requests = []
  const finishThinking = Promise.withResolvers()
  let recover = true
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    if (!recover || requests.length < 3) {
      response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'Service temporarily unavailable', type: 'server_error' } }))
      return
    }
    const common = { id: 'recovered', model: 'retry-fixture', object: 'chat.completion.chunk', created: 1 }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Inspecting the recovered request.' }, finish_reason: null }] })}\n\n`)
    await finishThinking.promise
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: 'assistant', content: 'Recovered after retry.' }, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('model-retry-progress')
  try {
    const application = await instance.launch()
    await useSyntheticCredentialStorage(application)
    const { page } = application
    await page.evaluate(async (baseUrl) => {
      await window.lexoraDesktop.settings.update({ runtime: { modelRetryLimit: 2 } })
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'retry-fixture', displayName: 'Retry fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'retry-fixture', name: 'Retry fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'retry-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('retry-fixture', 'api_key')
      }
      finally {
        stop()
      }
      await providers.setDefaultModel({ providerId: 'retry-fixture', modelId: 'retry-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.reload()
    const editor = page.locator('.desktop-chat-composer__prosemirror:visible')
    const activity = page.locator('.buddy-chat-run-activity')
    await editor.fill('Recover from the transient error.')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(activity).toContainText(/重试 1\s*\/\s*2/)
    await page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { modelRetryLimit: 0 } }))
    await expect(activity).toContainText(/重试 2\s*\/\s*2/)
    await expect(activity).toContainText('秒后重试')
    await expect(activity).toContainText('已用')
    await expect(activity).toContainText('正在思考')
    await expect(activity).not.toContainText('重试')
    await page.locator('.buddy-chat-reasoning-entry__header').click()
    await expect(page.locator('.buddy-chat-reasoning-entry__body')).toContainText('Inspecting the recovered request.')
    finishThinking.resolve()
    await expect.poll(() => completedRuns(instance.home)).toBe(1)
    expect(requests).toHaveLength(3)
    for (const body of requests)
      expect(body.messages.filter(message => message.role === 'user')).toHaveLength(1)
    await expect(activity).toHaveCount(0)

    recover = false
    await editor.fill('This next run has automatic retry disabled.')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status = \'failed\'').get().count)).toBe(1)
    expect(requests).toHaveLength(4)
    await expect(activity).toHaveCount(0)

    await page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { modelRetryLimit: 'unlimited' } }))
    await editor.fill('Keep retrying until I stop this run.')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect.poll(() => readDatabase(instance.home, (db) => {
      const row = db.prepare('SELECT payload_json FROM run_events JOIN runs ON runs.id = run_events.run_id WHERE runs.status = ? AND event_type = ? ORDER BY sequence DESC LIMIT 1').get('running', 'run.progress')
      return row ? JSON.parse(row.payload_json) : null
    })).toMatchObject({ retry: { attempt: 1, maxAttempts: 'unlimited' } })
    await expect(activity).toContainText(/重试 1\s*\//)
    await expect(activity.locator('.buddy-chat-run-activity__unlimited svg')).toBeVisible()
    await page.reload()
    await expect(activity.locator('.buddy-chat-run-activity__unlimited svg')).toBeVisible()
    await page.getByRole('button', { name: '停止运行', exact: true }).click()
    await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status = \'cancelled\'').get().count)).toBe(1)
    await expect(activity).toHaveCount(0)
    expect(application.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    finishThinking.resolve()
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('activity groups retain open reasoning across streamed tool input, execution and canvas replay', async ({ buddy }, testInfo) => {
  const gates = Object.fromEntries(['tools', 'arguments', 'grow', 'execute', 'thinking', 'reply', 'finish'].map(name => [name, Promise.withResolvers()]))
  const requests = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    const common = { id: `activity-${requests.length}`, model: 'activity-fixture', object: 'chat.completion.chunk', created: 1 }
    const send = (delta, finishReason = null) => response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    send({ role: 'assistant' })
    if (requests.length === 1) {
      send({ reasoning_content: '先检查工作目录，再确认文件是否可读。' })
      await gates.tools.promise
      send({ tool_calls: [{ index: 0, id: 'list-workspace', type: 'function', function: { name: 'ls', arguments: '{' } }] })
      await gates.arguments.promise
      send({ tool_calls: [
        { index: 0, function: { arguments: '"path":"."}' } },
        { index: 1, id: 'read-missing', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'activity-fixture-missing.txt' }) } },
        { index: 2, id: 'write-notes', type: 'function', function: { name: 'write', arguments: '{"path":"activity-notes.txt","content":"' } },
      ] })
      await gates.grow.promise
      const stream = setInterval(() => send({ tool_calls: [{ index: 2, function: { arguments: 'x'.repeat(512) } }] }), 150)
      try {
        await gates.execute.promise
      }
      finally {
        clearInterval(stream)
      }
      send({ tool_calls: [{ index: 2, function: { arguments: '"}' } }] })
      send({}, 'tool_calls')
    }
    else {
      await gates.thinking.promise
      send({ reasoning_content: '目录检查已完成，文件不存在。保留异常信息，继续整理结果。' })
      await gates.reply.promise
      send({ content: '检查完成：工作目录可访问，指定文件不存在。' })
      await gates.finish.promise
      send({}, 'stop')
    }
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const instance = await buddy.createInstance('activity-groups')
  try {
    const application = await instance.launch()
    await useSyntheticCredentialStorage(application)
    const { page } = application
    await page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'activity-fixture', displayName: 'Activity fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'activity-fixture', name: 'Activity fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'activity-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('activity-fixture', 'api_key')
      }
      finally {
        stop()
      }
      await providers.setDefaultModel({ providerId: 'activity-fixture', modelId: 'activity-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.reload()
    await page.locator('.desktop-chat-composer__prosemirror:visible').fill('检查工作目录和指定文件，并说明结果。')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    const activity = page.locator('.buddy-chat-run-activity')
    const group = page.locator('.buddy-chat-activity-group')
    const reasoning = group.locator('.buddy-chat-reasoning-entry__header')
    await expect(activity).toContainText('正在思考')
    await expect(reasoning.locator('.buddy-chat-activity-spinner')).toBeVisible()
    await reasoning.click()
    const expandedReasoning = group.locator('.buddy-chat-reasoning-entry__body').first()
    await expect(expandedReasoning).toContainText('先检查工作目录')

    gates.tools.resolve()
    await expect(activity).toContainText('正在生成参数')
    await expect(group.locator('[data-tool-call-id="list-workspace"]')).toHaveCount(0)
    await expect(expandedReasoning).toBeVisible()
    gates.arguments.resolve()
    const groupHeader = group.locator('.buddy-chat-activity-group__header')
    const draft = group.locator('[data-tool-call-id="write-notes"]')
    await expect(draft).toContainText('activity-notes.txt')
    await expect(draft).toContainText('正在生成参数')
    await groupHeader.click()
    await expect(groupHeader).toHaveAttribute('aria-expanded', 'false')
    await expect(groupHeader).toContainText('1 项待调用')
    await expect(groupHeader).not.toContainText('创建')
    await expect(draft).toBeVisible()
    await expect(draft).toContainText('activity-notes.txt')
    gates.grow.resolve()
    await expect.poll(() => readDatabase(instance.home, db => db.prepare('SELECT MAX(json_extract(payload_json, \'$.toolInput.argumentChars\')) AS chars FROM run_events WHERE event_type = \'run.progress\'').get().chars)).toBeGreaterThan(512)
    await expect(draft.getByText(/[\d,]{3,} 字符/)).toBeVisible()
    await expect(activity.getByRole('status')).toContainText(/正在生成参数\s*已用/)
    await expect(activity).not.toContainText(/activity-notes\.txt|字符/)
    expect(readDatabase(instance.home, db => db.prepare('SELECT COUNT(*) AS n FROM run_events WHERE event_type = \'tool.started\' AND json_extract(payload_json, \'$.toolCallId\') = \'write-notes\'').get().n)).toBe(0)
    await testInfo.attach('streaming-write-input', { body: await page.screenshot(), contentType: 'image/png' })
    await groupHeader.click()
    gates.execute.resolve()
    await expect.poll(() => requests.length).toBe(2)
    await expect(draft).toHaveCount(1)
    await expect(draft).not.toContainText(/字符/)
    await expect(groupHeader).toContainText('思考 · 创建 1 个文件 · 读取 1 个文件 · 搜索 1 次')
    await expect(groupHeader).toHaveAttribute('aria-expanded', 'true')
    await expect(group.locator('.buddy-chat-activity-spinner')).toHaveCount(0)
    await expect(group.locator('.buddy-chat-activity-group__issues')).toContainText('1 项异常')
    await expect(expandedReasoning).toBeVisible()

    gates.thinking.resolve()
    await expect(group).toHaveAttribute('data-status', 'running')
    await expect(groupHeader).toHaveAttribute('aria-label', /运行中/)
    await expect(reasoning.last().locator('.buddy-chat-activity-spinner')).toBeVisible()
    gates.reply.resolve()
    await expect(activity).toContainText('正在回复')
    await expect(group).toHaveAttribute('data-status', 'completed')
    await expect(group.locator('.buddy-chat-activity-spinner')).toHaveCount(0)
    gates.finish.resolve()
    await expect.poll(() => completedRuns(instance.home)).toBe(1)
    await expect(activity).toHaveCount(0)
    await expect(expandedReasoning).toBeVisible()

    await page.getByTestId('conversation-canvas-toggle').click()
    await page.locator('.conversation-node[data-kind="answer"]').click()
    const detail = page.getByTestId('canvas-node-detail')
    await expect(detail.locator('.buddy-chat-activity-group__header')).toContainText('思考 · 创建 1 个文件 · 读取 1 个文件 · 搜索 1 次')
    await expect(detail).not.toContainText(/正在生成参数|[\d,]{3,} 字符/)
    await detail.locator('.buddy-chat-activity-group__header').click()
    await expect(detail.locator('.buddy-chat-activity-spinner')).toHaveCount(0)
    await detail.locator('.buddy-chat-reasoning-entry__header').first().click()
    await expect(detail.locator('.buddy-chat-reasoning-entry__body')).toContainText('先检查工作目录')
    expect(application.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  }
  finally {
    for (const gate of Object.values(gates))
      gate.resolve()
    await instance.stop()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

function readDatabase(home, read) {
  const database = new DatabaseSync(path.join(home, 'buddy/buddy.sqlite3'), { readOnly: true })
  try {
    return read(database)
  }
  finally {
    database.close()
  }
}

function completedRuns(home) {
  return readDatabase(home, database => database.prepare('SELECT COUNT(*) AS count FROM runs WHERE status = ?').get('completed').count)
}

function imageUrls(request) {
  return request.messages.filter(message => message.role === 'user')
    .flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'image_url').map(block => block.image_url.url) : [])
}
