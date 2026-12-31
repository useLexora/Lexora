import type { BrowserAction, BrowserObservation } from '../../../../../shared/browser'
import type { NetworkAuthorizer } from '../../../../../shared/network/networkAuthorization'
import { once } from 'node:events'
import { createServer } from 'node:http'
import process from 'node:process'
import { expect, it, vi } from 'vitest'
import { BrowserHost } from '../../BrowserHost'
import { createChromiumBackend } from '../createChromiumBackend'

const authorizeBrowser = vi.hoisted(() => vi.fn<() => Promise<{ response: number }>>())
vi.mock('electron', () => ({
  app: { getLocale: () => 'en', getAppPath: () => process.cwd(), isPackaged: false },
  dialog: { showMessageBox: authorizeBrowser },
}))

const scope = { conversationId: 'isolated', owner: { runId: 'run', buddyId: 'agent', turn: { branchId: 'main', generation: 1 } } }
const owner = { ...scope.owner, tabId: 't100000000001' }
const browser = { source: 'chromium' } as const

it.skipIf(process.platform !== 'linux')('does not start a temporary instance after refusal or as a substitute for a personal browser', async () => {
  const host = new BrowserHost({ backends: { chromium: () => createChromiumBackend(() => Promise.reject(new Error('Unexpected request'))) } })
  const authorize = vi.fn(async () => {})
  try {
    authorizeBrowser.mockResolvedValueOnce({ response: 0 })
    await host.runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true }, authorize)
    const target = { kind: 'url', url: 'https://fixture.invalid/' } as const
    await expect(host.runtime.open({ ...scope, owner, browser: { ...browser, instanceId: 'missing' }, target }, { authorize })).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(authorizeBrowser).not.toHaveBeenCalled()
    await expect(host.runtime.open({ ...scope, owner, browser, target }, { authorize })).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(authorize).not.toHaveBeenCalled()
    expect(host.runtime.externalUsage.count).toBe(0)
  }
  finally {
    host.dispose()
    await host.whenIdle()
  }
})

it.skipIf(process.platform !== 'linux' || process.env.LEXORA_TEST_MANAGED_CHROMIUM !== '1')('runs the production temporary browser through the host, including trusted input and teardown', async () => {
  const served: string[] = []
  const approvals: string[] = []
  const interrupted = vi.fn()
  let visits = 0
  const server = createServer((request, response) => {
    served.push(`${request.method} ${request.url}`)
    if (request.url === '/start')
      return response.writeHead(302, { location: '/form' }).end()
    if (request.url === '/saved')
      return response.end('Saved')
    if (request.url === '/pending')
      return response.once('close', interrupted)
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (request.url === '/next') {
      return response.end(++visits === 1
        ? '<title>Next &amp;   ready</title><button>Continue</button>'
        : '<title>token=fixture</title><button>Updated</button>')
    }
    if (request.url === '/untitled')
      return response.end('<svg><title>Icon</title></svg><button onclick="window.open(\'/popup\')">Popup</button>')
    response.end(`<!doctype html><title>Isolated form</title><link rel="icon" href="data:,">
      <form id="editor"><label>Name<input id="draft"></label><button id="save">Save</button></form>
      <output id="result"></output>
      <script>
      let edits=0, clicks=0;
      draft.oninput = e => { if (e.isTrusted) edits++; };
      save.onclick = e => { if (e.isTrusted) clicks++; };
      editor.onsubmit = async e => {
        e.preventDefault();
        const text = await (await fetch('/saved')).text();
        result.textContent = [text,draft.value,edits,clicks,e.isTrusted].join(' ');
        fetch('/forbidden').catch(()=>{});
        fetch('/post',{method:'POST', body:'unavailable'}).catch(()=>{});
      };
      </script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('Expected local test server')
  const origin = `http://127.0.0.1:${address.port}`
  const authorize: NetworkAuthorizer = async (url, _operation, signal) => {
    signal?.throwIfAborted()
    approvals.push(url)
    if (new URL(url).origin !== origin || url === `${origin}/forbidden`)
      throw new Error('Denied')
  }
  const host = new BrowserHost({ backends: {
    chromium: () => createChromiumBackend((url, init) => {
      if (new URL(url).origin !== origin)
        throw new Error('External HTTP not allowed by this fixture')
      return fetch(url, { ...init, credentials: 'omit', redirect: 'manual' })
    }),
  } })
  const { runtime } = host
  try {
    const request = { authorize }
    const target = { kind: 'url', url: `${origin}/start` } as const
    const start = async (pageOwner = owner) => {
      authorizeBrowser.mockResolvedValueOnce({ response: 1 })
      const { state } = await runtime.open({ conversationId: scope.conversationId, owner: pageOwner, browser, target }, request)
      expect(state).toMatchObject({ status: 'ready', title: 'Isolated form', visible: false, url: `${origin}/form`, browser: { source: 'chromium', ephemeral: true } })
      expect(state.browser!.capabilities).toEqual(expect.arrayContaining(['click', 'fill', 'close']))
      for (const capability of ['show', 'release', 'authenticate', 'upload', 'download', 'fillPassword'])
        expect(state.browser!.capabilities).not.toContain(capability)
      return { owner: pageOwner, sessionId: state.sessionId, pageId: state.pageId }
    }
    await runtime.workspace({ ...scope, action: 'begin', allowUserTabs: true }, authorize)
    let identity = await start()
    await expect(runtime.workspace({ ...scope, action: 'release', tabId: owner.tabId })).rejects.toMatchObject({ code: 'BROWSER_CAPABILITY_UNAVAILABLE' })
    expect(approvals).toContain(`${origin}/form`)
    const act = async (observation: BrowserObservation, action: BrowserAction, frameId?: string, signal?: AbortSignal) => {
      const { documentRevision, observationId } = observation
      const input = { ...identity, documentRevision, observationId, action, frameId }
      await runtime.validateAction(input)
      const lease = await runtime.acquireControl(identity)
      try {
        return await runtime.act({ ...input, controlEpoch: lease.controlEpoch }, { ...request, signal })
      }
      finally {
        if (runtime.externalUsage.count && !runtime.externalUsage.retiring)
          await runtime.releaseControl(lease)
      }
    }
    const initial = await runtime.observe(identity, request)
    expect(initial).toMatchObject({ status: 'ready', title: 'Isolated form', url: `${origin}/form` })
    const field = initial.elements.find(item => item.name === 'Name' && item.actions.includes('fill'))!
    expect(field).toBeDefined()
    const edit = await act(initial, { kind: 'fill', ref: field.ref, text: 'Public draft' }, field.frameId)
    expect(edit.receipt).toMatchObject({ effect: 'confirmed', evidence: ['value-matched'] })
    const save = edit.observation.elements.find(item => item.name === 'Save')!
    const click = await act(edit.observation, { kind: 'click', ref: save.ref }, save.frameId)
    expect(['dispatched', 'confirmed']).toContain(click.receipt.effect)
    expect(click.observation.title).toBe('Isolated form')
    await vi.waitFor(() => expect(approvals).toContain(`${origin}/forbidden`))
    const saved = await runtime.read({ ...identity, mode: 'text' }, request)
    expect(saved.title).toBe('Isolated form')
    expect(saved.items).toContainEqual({ kind: 'text', text: 'Saved Public draft 1 1 true' })
    await expect(act(edit.observation, { kind: 'click', ref: save.ref }, save.frameId)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    expect(served.filter(path => path === 'GET /saved')).toHaveLength(1)
    expect(served).not.toContain('GET /forbidden')
    expect(served).not.toContain('POST /post')
    const anchor = await act(click.observation, { kind: 'navigate', url: `${origin}/form#editor` })
    expect(anchor.observation.title).toBe('Isolated form')
    expect(served.filter(path => path === 'GET /form')).toHaveLength(1)
    const next = await act(anchor.observation, { kind: 'navigate', url: `${origin}/next` })
    expect(next.observation.documentRevision).toBeGreaterThan(anchor.observation.documentRevision)
    expect(next.observation).toMatchObject({ status: 'ready', title: 'Next & ready', url: `${origin}/next` })
    expect(next.observation.elements).toContainEqual(expect.objectContaining({ name: 'Continue' }))
    const reload = await act(next.observation, { kind: 'navigate', url: `${origin}/next` })
    expect(reload.observation.documentRevision).toBeGreaterThan(next.observation.documentRevision)
    expect(reload.observation.title).toBe('[redacted]')
    expect(reload.observation.elements).toContainEqual(expect.objectContaining({ name: 'Updated' }))
    expect(reload.observation.elements).not.toContainEqual(expect.objectContaining({ name: 'Continue' }))
    expect(runtime.getState(identity).title).toBe('[redacted]')
    expect((await runtime.read({ ...identity, mode: 'text' }, request)).title).toBe('[redacted]')
    const untitled = await act(reload.observation, { kind: 'navigate', url: `${origin}/untitled` })
    expect(untitled.observation.title).toBe('')
    const popup = untitled.observation.elements.find(item => item.name === 'Popup')!
    await expect(act(untitled.observation, { kind: 'click', ref: popup.ref }, popup.frameId)).rejects.toMatchObject({ receipt: { effect: 'unknown' } })
    await vi.waitFor(() => expect(runtime.externalUsage.count).toBe(0), { timeout: 3_000 })
    expect(served).not.toContain('GET /popup')
    identity = await start()
    const abort = new AbortController()
    const before = await runtime.observe(identity, request)
    const pending = act(before, { kind: 'navigate', url: `${origin}/pending` }, undefined, abort.signal)
    const unknown = expect(pending).rejects.toMatchObject({ receipt: { effect: 'unknown' } })
    await vi.waitFor(() => expect(served).toContain('GET /pending'))
    abort.abort()
    await unknown
    await vi.waitFor(() => expect(interrupted).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(runtime.externalUsage.count).toBe(0), { timeout: 3000 })
    expect(served.filter(path => path === 'GET /pending')).toHaveLength(1)
    const second = await start()
    await runtime.revokeSource('chromium')
    expect(runtime.externalUsage.count).toBe(0)
    expect(() => runtime.getState(second)).toThrow()
    const prompts = authorizeBrowser.mock.calls.length
    const checks = approvals.length
    await expect(runtime.open({ ...scope, owner, browser, target }, request)).rejects.toMatchObject({ code: 'BROWSER_TARGET_UNAUTHORIZED' })
    expect(authorizeBrowser).toHaveBeenCalledTimes(prompts)
    expect(approvals).toHaveLength(checks)
    expect(runtime.externalUsage.count).toBe(0)
    await runtime.workspace({ ...scope, action: 'finish' })

    const nextScope = { ...scope, owner: { ...scope.owner, runId: 'next', turn: { ...scope.owner.turn, generation: 2 } } }
    const nextOwner = { ...nextScope.owner, tabId: owner.tabId }
    await runtime.workspace({ ...nextScope, action: 'begin', allowUserTabs: true }, authorize)
    const third = await start(nextOwner)
    expect(authorizeBrowser).toHaveBeenCalledTimes(prompts + 1)
    expect(approvals.slice(checks)).toContain(`${origin}/form`)
    await runtime.close(third)
    expect(runtime.externalUsage.count).toBe(0)
    await start(nextOwner)
    await runtime.workspace({ ...nextScope, action: 'finish' })
    expect(runtime.externalUsage.count).toBe(0)
  }
  finally {
    host.dispose()
    await host.whenIdle()
    server.closeAllConnections()
    server.close()
  }
}, 35_000)
