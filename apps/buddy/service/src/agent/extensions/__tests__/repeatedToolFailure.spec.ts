import type { AssistantMessage, Context, ToolCall } from '@earendil-works/pi-ai'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, getCurrentSystemPrompt, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ToolAuthorizationService } from '../../../permissions/ToolAuthorizationService'
import { createIsolatedBuddySession } from '../../sessions/__tests__/isolatedBuddySession'
import { createToolPolicyExtension } from '../toolPolicyExtension'

const marker = 'The same tool and input failed identically'
const input = { path: 'private-argument', offset: 1 }
const failure = 'private-error'
const denied = 'lexora_denied_probe'

interface Probe {
  name?: string
  input?: ToolCall['arguments']
  text?: string
  success?: boolean
  terminate?: boolean
}

describe('repeated tool failure feedback in Pi model requests', () => {
  it('only advises the next request, preserving execution, user input and the journal', async () => {
    const f = await fixture()
    await f.prompt({}, { input: { offset: 1, path: input.path } }, {}, {}, { success: true })
    expect(f.hints()).toEqual([3])
    const prompt = getCurrentSystemPrompt(f.requests[3]!.messages)
    expect(prompt.split(marker)).toHaveLength(2)
    expect(prompt).toContain('Do not retry blindly or bypass a denial')
    expect(prompt).not.toContain(input.path)
    expect(prompt).not.toContain(failure)
    const messages = f.requests.at(-1)!.messages
    expect(messages.filter(m => m.role === 'user').map(m => m.content)).toEqual([[{ type: 'text', text: 'Probe' }]])
    const results = messages.filter(m => m.role === 'toolResult')
    expect(results.map(m => m.isError)).toEqual([true, true, true, true, false])
    expect(results.every(m => m.content.length === 1 && m.content[0]?.type === 'text' && m.content[0].text === failure)).toBe(true)
    expect(f.requests[3]!.messages.filter(m => m.role === 'toolResult')).toEqual(results.slice(0, 3))
    expect(results).toEqual(f.session.messages.filter(m => m.role === 'toolResult'))
    expect(await readFile(f.piSessionFile, 'utf8')).not.toContain(marker)
  })

  it.each<[string, Probe | Probe[]]>([
    ['changed input', { input: { ...input, offset: 2 } }],
    ['changed error', { text: 'new evidence' }],
    ['another tool', { name: 'lexora_other_probe' }],
    ['success with the same text', { success: true }],
    ['a parallel batch', [{}, {}, {}]],
    ['interleaved calls', [{}, { success: true }, {}]],
  ])('starts a fresh streak after %s', async (_reason, interruption) => {
    const f = await fixture()
    await f.prompt({}, {}, interruption, {}, {}, {})
    expect(f.hints()).toEqual([6])
  })

  it('keeps pre-execution denials intact and isolates concurrent sessions', async () => {
    const [a, b] = await Promise.all([fixture(), fixture()])
    const blocked = { name: denied }
    await Promise.all([a.prompt(blocked, blocked, blocked, blocked), b.prompt(blocked, blocked)])
    expect(a.hints()).toEqual([3])
    expect(b.hints()).toEqual([])
    expect(a.executions).toEqual([])
    const results = a.session.messages.filter(m => m.role === 'toolResult')
    expect(results).toHaveLength(4)
    for (const result of results)
      expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'READ_ONLY_PROFILE' }] })
  })

  it('discards an unconsumed reminder at agent end and when new user evidence arrives', async () => {
    const f = await fixture()
    await f.prompt({}, {}, { terminate: true })
    expect(f.requests).toHaveLength(3)
    await f.session.agent.continue()
    let count = 0
    f.session.subscribe((event) => {
      if (event.type === 'tool_execution_end' && ++count === 3)
        f.session.agent.steer({ role: 'user', content: 'New evidence', timestamp: Date.now() })
    })
    await f.prompt({}, {}, {}, {}, {})
    expect(f.requests).toHaveLength(10)
    expect(f.requests[7]!.messages.at(-1)).toMatchObject({ role: 'user', content: 'New evidence' })
    expect(f.hints()).toEqual([])
  })
})

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-repeated-failure-')))
  onTestFinished(() => rm(root, { force: true, recursive: true }))
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = runtime.getModels().find(m => m.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(model.provider, 'offline-test-only')
  const requests: Context[] = []
  const steps: Probe[][] = []
  const probes = new Map<string, Probe>()
  const executions: string[] = []
  const run = { runId: 'probe', signal: new AbortController().signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const policy = createToolPolicyExtension({
    getRunContext: () => run,
    classifyTool: () => ({ access: 'read', paths: [] }),
    authorization: new ToolAuthorizationService({
      approvalAvailable: true,
      approvalPolicy: 'policy',
      executionProfile: 'full_access',
      cwd: root,
      owner: { kind: 'conversation', id: 'probe' },
      getGrants: () => [],
      approvalService: { request: vi.fn() },
      getToolScopeDenial: name => name === denied ? 'READ_ONLY_PROFILE' : null,
    }),
  })
  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    requests.push(structuredClone(context))
    const calls = (steps.shift() ?? []).map((probe): ToolCall => {
      const id = `call-${probes.size}`
      probes.set(id, probe)
      return { type: 'toolCall', id, name: probe.name ?? 'lexora_probe', arguments: probe.input ?? { ...input } }
    })
    const message: AssistantMessage = {
      role: 'assistant',
      api: target.api,
      provider: target.provider,
      model: target.id,
      timestamp: Date.now(),
      content: calls.length ? calls : [{ type: 'text', text: 'Done' }],
      stopReason: calls.length ? 'toolUse' : 'stop',
      usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
    }
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => stream.push({ type: 'done', reason: calls.length ? 'toolUse' : 'stop', message }))
    return stream
  })
  const created = await createIsolatedBuddySession({
    agentDir: join(root, 'agent'),
    canonicalRoot: root,
    cwd: root,
    conversationsDirectory: join(root, 'conversations'),
    conversationId: 'probe',
    branchId: 'branch',
    approvalPolicy: 'policy',
    executionProfile: 'full_access',
    model,
    modelRuntime: runtime,
    resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
    inProcessExtensions: [policy, { name: 'lexora-probes', factory(pi) {
      for (const name of ['lexora_probe', 'lexora_other_probe', denied]) {
        pi.registerTool({
          name,
          label: name,
          description: 'Offline probe',
          parameters: Type.Object({ path: Type.String(), offset: Type.Integer() }),
          async execute(id) {
            executions.push(id)
            const probe = probes.get(id)!
            return { isError: !probe.success, terminate: probe.terminate, content: [{ type: 'text', text: probe.text ?? failure }], details: {} }
          },
        })
      }
    } }],
  })
  onTestFinished(() => created.shutdown('quit'))
  return {
    ...created,
    requests,
    executions,
    hints: () => requests.flatMap((request, i) => getCurrentSystemPrompt(request.messages).includes(marker) ? [i] : []),
    prompt(...script: (Probe | Probe[])[]) {
      steps.push(...script.map(step => Array.isArray(step) ? step : [step]))
      return created.session.prompt('Probe')
    },
  }
}
