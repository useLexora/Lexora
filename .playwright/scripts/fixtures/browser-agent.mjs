import { Buffer } from 'node:buffer'
import { createPrivateKey, randomBytes, webcrypto, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createRequire } from 'node:module'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, useSyntheticCredentialStorage } from './electron.mjs'
import { selectComposerPermission } from './model-controls.mjs'

async function createSiteCertificate() {
  const requireBuddy = createRequire(new URL('../../../apps/buddy/package.json', import.meta.url))
  requireBuddy('reflect-metadata')
  const { X509CertificateGenerator, SubjectAlternativeNameExtension } = requireBuddy('@peculiar/x509')
  const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const certificate = await X509CertificateGenerator.createSelfSigned({
    serialNumber: randomBytes(16).toString('hex'),
    name: 'CN=Browser fixture',
    keys,
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + 3600_000),
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
    extensions: [new SubjectAlternativeNameExtension([{ type: 'ip', value: '127.0.0.1' }])],
  }, webcrypto)
  const cert = certificate.toString('pem')
  const key = createPrivateKey({ key: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)), format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' })
  return { key, cert }
}

export async function certificateFixture() {
  let tls = await createSiteCertificate()
  let requests = 0
  const server = createHttpsServer(tls, (_, response) => {
    requests++
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
    response.end('<title>Certificate fixture</title><link rel="icon" href="data:,"><h1>Approved connection</h1><input type="password" aria-label="Login password">')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `https://127.0.0.1:${server.address().port}/`,
    get fingerprint() { return new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '') },
    get requests() { return requests },
    async rotate() {
      tls = await createSiteCertificate()
      server.setSecureContext(tls)
      server.closeAllConnections()
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

export async function withBrowserAgent(instance, { get, post, launch, timeout }, run) {
  let count = 0
  const calls = []
  const server = createServer(async (request, response) => {
    if (request.method === 'GET')
      return get ? get(request, response) : response.writeHead(404).end()
    if (post && request.method === 'POST' && request.url.startsWith('http://browser.example.test/'))
      return post(request, response)
    const chunks = []
    for await (const chunk of request)
      chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const entry = { payload, next: Promise.withResolvers() }
    calls.push(entry)
    const { tool, args } = await entry.next.promise
    count++
    const common = { id: `browser-${count}`, model: 'browser-fixture', object: 'chat.completion.chunk', created: 1 }
    const delta = tool
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `browser-call-${count}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'Browser fixture completed.' }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const desktop = await instance.launch(launch)
    await useSyntheticCredentialStorage(desktop)
    await desktop.page.evaluate(async (baseUrl) => {
      const providers = window.lexoraDesktop.localChat.providers
      await providers.upsertCustom({ id: 'browser-fixture', displayName: 'Browser fixture', api: 'openai-completions', baseUrl, enabled: true, models: [{ id: 'browser-fixture', name: 'Browser fixture', input: ['text', 'image'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'browser-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('browser-fixture', 'api_key')
      }
      finally {
        stop()
      }
      await providers.setDefaultModel({ providerId: 'browser-fixture', modelId: 'browser-fixture', reasoning: null })
    }, `http://127.0.0.1:${server.address().port}/v1`)
    const proxy = get ? { mode: 'custom', server: `http://127.0.0.1:${server.address().port}` } : undefined
    await desktop.page.evaluate(proxy => window.lexoraDesktop.settings.update({ ...(proxy && { proxy }), runtime: { codemode: 'off' } }), proxy)
    await desktop.page.reload()
    const send = async (text) => {
      await desktop.page.locator('.desktop-chat-composer__prosemirror:visible').fill(text)
      await desktop.page.getByRole('button', { name: '发送消息', exact: true }).click()
    }
    const completed = () => {
      const db = new DatabaseSync(path.join(instance.home, 'buddy/buddy.sqlite3'), { readOnly: true })
      try {
        return db.prepare('SELECT COUNT(*) AS count FROM runs WHERE status=\'completed\'').get().count
      }
      finally {
        db.close()
      }
    }
    await selectComposerPermission(desktop.page, '完全访问')
    async function current() {
      await expect.poll(() => calls.length, { timeout }).toBe(1)
      return calls[0].payload
    }
    async function call(name, args) {
      const tool = `lexora_browser_${name}`
      const available = payload => payload.tools.some(item => item.function?.name === tool)
      if (!available(await current())) {
        calls.shift().next.resolve({ tool: 'lexora_tool_search', args: { query: tool } })
        expect(available(await current())).toBe(true)
      }
      calls.shift().next.resolve({ tool, args })
      const payload = await current()
      if (name === 'snapshot' && args.mode === 'screenshot') {
        const content = payload.messages.at(-1).content
        const image = Array.isArray(content) && content.find(item => item.type === 'image_url')
        if (image)
          return image.image_url.url.split(',')[1]
        const failure = typeof content === 'string' ? content : content[0].text
        return JSON.parse(failure.split('\n')[0]).screenshotIssue
      }
      const last = payload.messages.at(-1)
      const result = typeof last.content === 'string' ? last.content : last.content[0].text
      return JSON.parse(result.split('\n')[0])
    }
    async function finish(turn) {
      calls.shift().next.resolve({})
      await expect.poll(completed).toBe(turn)
    }
    await run({ ...desktop, call, current, finish, send })
  }
  finally {
    for (const entry of calls)
      entry.next.resolve({})
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}
