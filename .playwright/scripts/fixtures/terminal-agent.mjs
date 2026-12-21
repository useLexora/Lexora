import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import process from 'node:process'
import { expect, useSyntheticCredentialStorage } from './electron.mjs'
import { selectComposerPermission } from './model-controls.mjs'

async function terminalModel() {
  const pending = []
  let sequence = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const id = `terminal-${++sequence}`
    function reply(delta) {
      const common = { id, model: body.model, created: 1, object: 'chat.completion.chunk' }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const choice of [{ delta: { role: 'assistant', ...delta }, finish_reason: null }, { delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }])
        response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, ...choice }] })}\n\n`)
      response.end('data: [DONE]\n\n')
    }
    if (body.tools?.length)
      pending.push({ body, id, reply })
    else reply({ content: 'Terminal fixture' })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  async function next(message) {
    await expect.poll(() => pending.length, { message, timeout: 20000 }).toBe(1)
    return pending.shift()
  }
  return { server, next }
}

export async function withTerminalAgent(buddy, run, { shell = '/bin/bash', sshAgent = false, launch } = {}) {
  const instance = await buddy.createInstance('terminal-agent')
  const desktop = await instance.launch(launch)
  if (shell.endsWith('/zsh'))
    await writeFile(join(instance.home, '.zshrc'), `PS1='local> '\n`)
  await useSyntheticCredentialStorage(desktop)
  const { app, page } = desktop
  await app.evaluate((_electron, options) => {
    process.env.HOME = options.home
    process.env.SHELL = options.shell
    delete process.env.ZDOTDIR
    if (!options.sshAgent)
      delete process.env.SSH_AUTH_SOCK
  }, { home: instance.home, shell, sshAgent })
  const { server, next } = await terminalModel()
  try {
    await page.evaluate(async (baseUrl) => {
      await window.lexoraDesktop.settings.update({ desktop: { contextPanelMode: 'task' }, runtime: { codemode: 'off', modelRetryLimit: 0 } })
      const providers = window.lexoraDesktop.localChat.providers
      const id = 'terminal-fixture'
      await providers.upsertCustom({ id, displayName: id, api: 'openai-completions', baseUrl, enabled: true, models: [{ id, name: id, input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === id && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      await providers.login(id, 'api_key').finally(stop)
      await providers.setDefaultModel({ providerId: id, modelId: id, reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    await page.reload()
    async function send(text) {
      await page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      return next(text)
    }
    const setup = await send('Prepare a task for terminal checks.')
    setup.reply({ content: 'Terminal task ready.' })
    await expect(page.getByText('Terminal task ready.', { exact: true })).toBeVisible()
    await selectComposerPermission(page, '完全访问')
    let turn
    const available = () => turn.body.tools.map(tool => tool.function.name)
    async function invoke(name, args) {
      expect(available()).toContain(name)
      const id = `call-${turn.id}`
      turn.reply({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
      turn = await next(`${name} ${args.action ?? ''}`)
      const result = turn.body.messages.findLast(message => message.role === 'tool')
      expect(result?.tool_call_id).toBe(id)
      return typeof result.content === 'string' ? result.content : result.content[0].text
    }
    const toolNames = ['sessions', 'open', 'read', 'write', 'act'].map(name => `lexora_terminal_${name}`)
    async function begin(text) {
      turn = await send(text)
      if (!toolNames.every(name => available().includes(name)))
        await invoke('lexora_tool_search', { toolNames })
      expect(available()).toEqual(expect.arrayContaining(toolNames))
    }
    async function finish(content) {
      turn.reply({ content })
      await expect(page.getByText(content, { exact: true })).toBeVisible()
    }
    async function call(name, args) {
      return JSON.parse(await invoke(`lexora_terminal_${name}`, args))
    }
    await run({ page, begin, finish, call })
  }
  finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
