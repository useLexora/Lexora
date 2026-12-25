import type { Api, AssistantMessage, AssistantMessageEvent, Context } from '@earendil-works/pi-ai'
import type { BuddyRunProgress } from '../../../../shared/runs/runProgress'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryCredentialStore, lazyStream, normalizeContext, validateToolArguments } from '@earendil-works/pi-ai'
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { beforeAll, describe, expect, it } from 'vitest'
import { createPiEventProjectionState, projectPiEvent } from '../../agent/events/projectPiEvent'
import { withProviderStream } from '../withProviderStream'

let runtime: ModelRuntime
const context = normalizeContext({ messages: [{ role: 'user', content: 'Use the tool', timestamp: 1 }] })
const tool = { name: 'write', description: 'Write a file', parameters: Type.Object({ path: Type.Optional(Type.String()), content: Type.Optional(Type.String()) }) }
const apis = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const

beforeAll(async () => {
  runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  for (const api of apis) {
    runtime.registerProvider(api, {
      api,
      baseUrl: 'https://fixture.example.test/v1',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    })
    await runtime.setRuntimeApiKey(api, 'offline-fixture')
  }
})

describe.each(apis)('%s final tool arguments', (api) => {
  it('projects the observed SDK tool call with its execution identity but never its streamed body', async () => {
    const state = createPiEventProjectionState()
    const progress: BuddyRunProgress[] = []
    const json = JSON.stringify({ path: 'report.md', content: 'private body'.repeat(64) })
    let argumentChars = 0
    const { call } = await stream(api, json, (event) => {
      if (event.type !== 'toolcall_start' && event.type !== 'toolcall_delta' && event.type !== 'toolcall_end')
        return
      if (event.type === 'toolcall_delta')
        argumentChars += event.delta.length
      const result = projectPiEvent({ type: 'message_update', assistantMessageEvent: event, message: event.partial }, state)
      if (result.events.length && state.progress)
        progress.push(state.progress)
      expect(result.events.every(event => event.type === 'run.progress')).toBe(true)
    })
    expect(progress[0]?.phase).toBe('tool_input_generating')
    expect(progress.at(-1)).toEqual({ phase: 'tool_input_ready', toolName: 'write', toolInput: { toolCallId: call.id, target: 'report.md', ...(argumentChars ? { argumentChars } : {}) } })
    expect(JSON.stringify(progress)).not.toContain('private body')
  })

  it.each(['{"path":"unsafe.txt","content":"partial"', '[]', 'null', '"not an object"'])('rejects malformed arguments through stream, journal and replay: %s', async (json) => {
    const { call, message } = await stream(api, json)
    expect(call.arguments).toEqual({})
    expect(call.argumentsError).toContain(`Received arguments:\n${json}`)
    expect(() => validateToolArguments(tool, call)).toThrow(call.argumentsError)

    const history = await journal(message)
    const replayed = history.find(message => message.role === 'assistant')!.content.find(block => block.type === 'toolCall')!
    expect(replayed).toEqual(call)
    expect(() => validateToolArguments(tool, replayed)).toThrow(call.argumentsError)
    const validationError = `Invalid arguments for tool "${call.name}": ${call.argumentsError}`
    history.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{ type: 'text', text: validationError }], isError: true, timestamp: 2 })
    const payload = await replay(api, history)
    expect(JSON.stringify(payload)).toContain(JSON.stringify(validationError).slice(1, -1))
    expect(JSON.stringify(payload)).not.toContain('"argumentsError"')
  })

  it('keeps an unfinished stream in the journal but excludes its partial tool call from replay', async () => {
    const model = runtime.getModels(api)[0]!
    const partialBody = `${body(api, '{"path":"unfinished-marker.txt","content":"partial').split('\n\n').slice(0, api === 'openai-completions' ? 1 : 3).join('\n\n')}\n\n`
    const message = await runtime.getProvider(api)!.stream(model, context, {
      apiKey: 'offline-fixture',
      maxRetries: 0,
      fetch: async () => new Response(partialBody, { headers: { 'content-type': 'text/event-stream' } }),
    }).result()
    expect(message.stopReason).toBe('error')
    expect(message.content).toContainEqual(expect.objectContaining({ type: 'toolCall' }))
    const history = await journal(message)
    expect(history.find(message => message.role === 'assistant')).toEqual(message)
    expect(JSON.stringify(await replay(api, history))).not.toContain('unfinished-marker')
  })

  it.each([
    { json: '{"path":"safe.txt","content":"complete"}', expected: { path: 'safe.txt', content: 'complete' } },
    { json: '{"content":"line one\nline two"}', expected: { content: 'line one\nline two' } },
    { json: ' ', expected: {} },
  ])('preserves complete or repairable JSON arguments: $json', async ({ json, expected }) => {
    const { call, message } = await stream(api, json)
    expect(call.argumentsError).toBeUndefined()
    expect(validateToolArguments(tool, call)).toEqual(expected)
    const history = await journal(message)
    const replayed = history.find(message => message.role === 'assistant')!.content.find(block => block.type === 'toolCall')!
    expect(validateToolArguments(tool, replayed)).toEqual(expected)
  })
})

it.each(apis)('projects invalid names and orphaned results safely over %s without rewriting stored history', async (api) => {
  const model = runtime.getModels(api)[0]!
  const longName = 'x'.repeat(129)
  const invalid = ['bad name', longName, '', 'bad\u0000name', 'bad\u007Fname']
  const usage = { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } }
  const history = normalizeContext({ messages: [
    { role: 'assistant', api, provider: api, model: model.id, timestamp: 1, stopReason: 'toolUse', usage, content: [
      ...invalid.map((name, index) => ({ type: 'toolCall' as const, id: `invalid-${index}`, name, arguments: {} })),
      { type: 'toolCall', id: 'valid', name: 'write', arguments: { content: 'valid arguments' } },
      { type: 'toolCall', id: 'orphan', name: 'write', arguments: { path: 'possibly-written.txt' } },
    ] },
    { role: 'system', content: 'Keep the current tool policy', timestamp: 2 },
    ...invalid.map((_name, index) => ({ role: 'toolResult' as const, toolCallId: `invalid-${index}`, toolName: 'invalid', content: [{ type: 'text' as const, text: 'invalid-result-marker' }], isError: true, timestamp: 2 })),
    { role: 'toolResult', toolCallId: 'valid', toolName: 'write', content: [{ type: 'text', text: 'valid-result-marker' }], isError: false, timestamp: 3 },
    { role: 'user', content: 'Continue', timestamp: 4 },
  ], tools: [tool] })
  const saved = structuredClone(history)
  let payload: unknown
  await runtime.getProvider(api)!.stream(model, history, {
    apiKey: 'offline-fixture',
    maxRetries: 0,
    onPayload: (value) => { payload = value },
    fetch: async () => new Response(body(api, '{}'), { headers: { 'content-type': 'text/event-stream' } }),
  }).result()
  const serialized = JSON.stringify(payload)
  expect(serialized).not.toContain(longName)
  expect(serialized).not.toContain('bad name')
  expect(serialized).not.toContain('invalid-result-marker')
  expect(serialized).toContain('valid-result-marker')
  expect(serialized).toContain('valid arguments')
  expect(serialized).toContain('its outcome is unknown')
  expect(serialized).toContain('verify the current state first')
  expect(history).toEqual(saved)
})

it.each(apis)('retains a usable assistant placeholder when all tool names are invalid over %s', async (api) => {
  const { message } = await stream(api, '{}')
  const history: Context['messages'] = [
    { ...message, content: [{ type: 'toolCall', id: 'invalid-only', name: 'bad name', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'invalid-only', toolName: 'bad name', content: [{ type: 'text', text: 'invalid-result-marker' }], isError: true, timestamp: 2 },
    { role: 'user', content: 'Try again with an available tool', timestamp: 3 },
    { ...message, content: [{ type: 'toolCall', id: 'invalid-only', name: 'write', arguments: {} }] },
    { role: 'toolResult', toolCallId: 'invalid-only', toolName: 'write', content: [{ type: 'text', text: 'valid-later-result' }], isError: false, timestamp: 4 },
  ]
  const original = structuredClone(history)
  const serialized = JSON.stringify(await replay(api, history))
  expect(serialized).toContain('A tool call with an invalid name was omitted from replay')
  expect(serialized).not.toContain('bad name')
  expect(serialized).not.toContain('invalid-result-marker')
  expect(serialized).toContain('valid-later-result')
  expect(history).toEqual(original)
})

it('rejects duplicate tool IDs before any tool side effect', async () => {
  const api = 'openai-completions'
  const ids = ['same', 'same']
  const model = runtime.getModels(api)[0]!
  const provider = withProviderStream(runtime.getProvider(api)!)
  const writes: unknown[] = []
  const root = await mkdtemp(join(tmpdir(), 'buddy-tool-identity-'))
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager,
    noExtensions: true,
    disabledBuiltinExtensions: ['mcp', 'codemode'],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd: root,
    agentDir: root,
    model,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(root),
    settingsManager,
    tools: ['write'],
    customTools: [{ ...tool, label: 'Write', execute: async (_id, args) => {
      writes.push(args)
      return { content: [{ type: 'text', text: 'written' }], details: null }
    } }],
  })
  let requests = 0
  session.agent.streamFunction = (model, context, options) => lazyStream(model, async () => provider.stream(model, context, {
    ...options,
    apiKey: 'offline-fixture',
    maxRetries: 0,
    fetch: async () => {
      if (++requests > 1)
        throw new Error('Unexpected repeated model request')
      return new Response(body(api, '{"content":"must not be written"}', ids), { headers: { 'content-type': 'text/event-stream' } })
    },
  }), undefined, options?.signal)
  try {
    await session.prompt('Write a file')
    const reply = session.messages.find(message => message.role === 'assistant')!
    expect(reply).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('duplicate or empty tool call IDs') })
    expect(reply.content).toHaveLength(ids.length)
    expect(writes).toEqual([])
    expect(session.messages.some(message => message.role === 'toolResult')).toBe(false)
  }
  finally {
    session.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

async function journal(message: AssistantMessage): Promise<Context['messages']> {
  const root = await mkdtemp(join(tmpdir(), 'buddy-tool-journal-'))
  try {
    const manager = SessionManager.create(root, root)
    manager.appendMessage(context.messages[0]!)
    manager.appendMessage(message)
    const restored = SessionManager.open(manager.getSessionFile()!, root, root)
    return restored.buildSessionContext().messages as Context['messages']
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function replay(api: Api, messages: Context['messages']) {
  let payload: unknown
  const model = runtime.getModels(api)[0]!
  const result = await runtime.getProvider(api)!.stream(model, normalizeContext({ messages, tools: [tool] }), {
    apiKey: 'offline-fixture',
    maxRetries: 0,
    onPayload: (value) => { payload = value },
    fetch: async () => new Response(body(api, '{}'), { headers: { 'content-type': 'text/event-stream' } }),
  }).result()
  expect(result.stopReason, result.errorMessage).toBe('toolUse')
  return payload
}

async function stream(api: Api, json: string, observe?: (event: AssistantMessageEvent) => void) {
  const model = runtime.getModels(api)[0]!
  const provider = runtime.getProvider(api)!
  const source = provider.stream(model, normalizeContext({ messages: context.messages, tools: [tool] }), {
    apiKey: 'offline-fixture',
    maxRetries: 0,
    fetch: async () => new Response(body(api, json), { headers: { 'content-type': 'text/event-stream' } }),
  })
  const endedCalls = []
  for await (const event of source) {
    observe?.(event)
    if (event.type === 'toolcall_end')
      endedCalls.push(structuredClone(event.toolCall))
  }
  const message = await source.result()
  expect(message.stopReason, message.errorMessage).toBe('toolUse')
  const call = message.content.find(block => block.type === 'toolCall')!
  expect(endedCalls).toEqual([call])
  return { call, message }
}

function body(api: Api, json: string, ids = ['call']) {
  const frame = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`
  if (api === 'openai-completions') {
    return `${frame({ id: 'response', choices: [{ index: 0, delta: { tool_calls: ids.map((id, index) => ({ index, id, type: 'function', function: { name: 'write', arguments: json } })) }, finish_reason: null }] })
      + frame({ id: 'response', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    }data: [DONE]\n\n`
  }
  if (api === 'anthropic-messages') {
    const events = [
      { type: 'message_start', message: { id: 'response', type: 'message', role: 'assistant', model: 'fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      ...ids.flatMap((id, index) => [
        { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'write', input: {} } },
        { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json } },
        { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]
    return events.map(event => frame(event, event.type)).join('')
  }
  const items = ids.map((id, index) => ({ type: 'function_call', id: `fc_${index}`, call_id: id, name: 'write', arguments: json, status: 'completed' }))
  return [
    { type: 'response.created', response: { id: 'response', status: 'in_progress', output: [] } },
    ...items.flatMap((item, index) => [
      { type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: json },
      { type: 'response.output_item.done', output_index: index, item },
    ]),
    { type: 'response.completed', response: { id: 'response', status: 'completed', output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map(event => frame(event, event.type)).join('')
}
