import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect } from '@playwright/test'
import { ROOT } from '../shared.mjs'

const requireBuddy = createRequire(path.join(ROOT, 'apps/buddy/package.json'))

export function serviceEnvironment(directory) {
  return { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, TEMP: directory, SystemRoot: process.env.SystemRoot, COMSPEC: process.env.COMSPEC }
}

// Use the same IPC, host credentials and desktop command path for packaging and crash tests.
export async function createStandaloneService({ directory, candidate, runtime, source, coreHome, work }) {
  const children = []
  const { build } = await import(pathToFileURL(requireBuddy.resolve('vite')).href)
  await build({ configFile: false, logLevel: 'error', build: {
    ssr: path.join(ROOT, '.playwright/scripts/fixtures/service-process-harness.ts'),
    outDir: path.join(directory, 'harness'),
    target: 'node26',
    rolldownOptions: { external: isBuiltin, output: { entryFileNames: 'harness.mjs', format: 'es' } },
  } })
  const { RuntimeRpcPeer, ProductDesktopGateway, DesktopNotificationInbox, createBuddyServiceEnvironment, BUDDY_SERVICE_PROTOCOL_VERSION, DEFAULT_RUNTIME_PREFERENCES, registerFixtureHost } = await import(pathToFileURL(path.join(directory, 'harness/harness.mjs')).href)
  function startCore({ resourcesRoot = path.join(candidate, 'resources'), execArgv = [] } = {}) {
    const child = fork(path.join(candidate, 'service.mjs'), [], { execPath: runtime, execArgv, cwd: work, env: createBuddyServiceEnvironment(source, coreHome), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    children.push(child)
    let stderr = ''
    child.stderr.on('data', (value) => {
      stderr = `${stderr}${value}`.slice(-32768)
    })
    child.stdout.resume()
    const messages = []
    child.on('message', message => messages.push(message))
    const peers = new Map()
    function channel(id) {
      const peer = new RuntimeRpcPeer({ transport: { postMessage: message => child.send({ type: 'rpc', channel: id, message }), subscribe(listener) {
        const receive = (message) => {
          if (message.type === 'rpc' && message.channel === id)
            listener(message.message)
        }
        child.on('message', receive)
        return () => child.off('message', receive)
      } } })
      peers.set(id, peer)
      return peer
    }
    registerFixtureHost(channel('host'))
    const exited = new Promise(resolve => child.once('exit', (code, signal) => {
      for (const peer of peers.values()) peer.close(new Error('Service exited'))
      resolve({ code, signal, stderr })
    }))
    const connect = (id, role) => {
      const peer = channel(id)
      child.send({ type: 'connect', channel: id, role })
      return peer
    }
    child.send({ type: 'connect', channel: 'too-early', role: 'product' })
    child.send({ type: 'start', protocolVersion: BUDDY_SERVICE_PROTOCOL_VERSION, config: { profile: 'test', buddyHome: coreHome, resourcesRoot, proxy: { httpProxy: '', httpsProxy: '', noProxy: '' }, preferences: { ...DEFAULT_RUNTIME_PREFERENCES, codemode: 'off', modelRetryLimit: 0 }, display: false } })
    return {
      child,
      messages,
      connect,
      exited,
      async ready() {
        await expect.poll(() => messages.find(message => ['ready', 'failed'].includes(message.type)), { timeout: 30000 }).toBeTruthy()
        expect(messages.find(message => ['ready', 'failed'].includes(message.type)), stderr).toEqual({ type: 'ready', protocolVersion: BUDDY_SERVICE_PROTOCOL_VERSION })
      },
      close(id) {
        child.send({ type: 'disconnect', channel: id })
        peers.get(id)?.close(new Error('Client disconnected'))
      },
    }
  }

  async function createSpace(management, baseUrl) {
    await management.request('providers.upsertCustom', { id: 'process-fixture', displayName: 'Isolated process fixture', api: 'openai-completions', baseUrl: `${baseUrl}/v1`, enabled: true, models: [{ id: 'fixture-model', name: 'Fixture', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 1024 }] })
    return management.request('spaces.create', { name: 'Isolated workspace', memoryScope: 'space_only', primaryDirectory: { id: null, root: work }, primaryDirectorySelectionVerified: true })
  }

  function connectGateway(product, management) {
    // SQLite-backed services accept draft and turn mutations via product.exchange.
    return new ProductDesktopGateway({
      state: { status: 'ready' },
      onNotification: listener => product.onNotification((method, params) => listener({ method, params })),
      onStateChange: () => () => {},
      restart: async () => {},
      request: (method, params) => (method === 'product.content.project' ? management : product).request(method, params),
    }, path.join(directory, 'outbox'), 'test', new DesktopNotificationInbox(path.join(directory, 'attention.json'), () => {}), (error) => {
      throw error
    })
  }

  async function prepareTurn(gateway, text, { spaceId, conversationId, branchId }) {
    const draftId = randomUUID()
    const content = { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text }] }], panelResourceIds: [] }
    const executionConfig = { approvalPolicy: 'policy', executionProfile: 'workspace_write' }
    const modelSelection = { providerId: 'process-fixture', modelId: 'fixture-model', reasoning: null, serviceTier: null }
    const scope = conversationId
      ? { kind: 'conversation_branch', conversationId, branchId }
      : { kind: 'task', draftId, spaceId }
    const opened = await gateway.request('composerDrafts.open', { draftId, scope, initialContent: content, initialExecutionConfig: executionConfig, initialModelSelection: modelSelection })
    const draft = await gateway.request('composerDrafts.save', { draftId: opened.draftId, expectedRevision: opened.revision, content, executionConfig, modelSelection }, { recoveryScope: scope })
    return { draftId: draft.draftId, expectedRevision: draft.revision, requestId: randomUUID() }
  }

  async function dispose() {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null)
        continue
      child.kill('SIGTERM')
      await Promise.race([once(child, 'exit'), delay(5000)])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await once(child, 'exit')
      }
    }
  }

  return { startCore, createSpace, connectGateway, prepareTurn, dispose }
}
