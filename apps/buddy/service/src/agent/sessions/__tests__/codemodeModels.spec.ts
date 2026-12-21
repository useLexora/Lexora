import type { Api, AssistantMessage, ClassifierApi, ClassifierModel, ClassifierResult, Model, ToolCall } from '@earendil-works/pi-ai'
import type { RuntimePreferences } from '../../../../../shared/runtime/runtimePreferences'
import type { BuddySessionExtensionServices } from '../../extensions/createBuddySessionExtensions'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RUNTIME_PREFERENCES } from '../../../../../shared/runtime/runtimePreferences'
import { MutationCoordinator } from '../../../changes/MutationCoordinator'
import { FileResourceCoordinator } from '../../../files/FileResourceCoordinator'
import { NativeFileEngine } from '../../../files/NativeFileEngine'
import { CodemodeWorkerPool } from '../../execution/CodemodeWorkerPool'
import { createBuddySessionExtensions } from '../../extensions/createBuddySessionExtensions'
import { createReusableBuddySession } from '../createReusableBuddySession'
import { createIsolatedBuddySession } from './isolatedBuddySession'

type FixtureCall = Pick<ToolCall, 'name' | 'arguments'>

const cleanups: (() => Promise<void>)[] = []
let workers: CodemodeWorkerPool

beforeEach(() => {
  workers = new CodemodeWorkerPool()
  workers.configure({ codemodeWorkerLimit: 2, codemodeOverflow: 'wait' })
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
  workers.dispose()
})

describe('codemode model tools in real Pi AgentSession + QuickJS', () => {
  it('loads workspace images and PDFs for model calls without passing bytes through QuickJS', async () => {
    const fixture = await createCodemodeModelFixture()
    const pixels = new PhotonImage(new Uint8Array(8 * 4 * 4).fill(255), 8, 4)
    const data = Buffer.from(pixels.get_bytes()).toString('base64')
    pixels.free()
    await writeFile(join(fixture.cwd, '图.png'), Buffer.from(data, 'base64'))
    await writeFile(join(fixture.cwd, '合同.pdf'), '%PDF-1.7\n%%EOF')
    fixture.apply({
      codemode: 'on',
      codemodeTextModel: { providerId: 'fixture', modelId: 'fast-llm' },
      codemodeClassifierModel: { providerId: 'xycai-jev', modelId: 'jev-latest' },
    })
    await fixture.turn({ name: 'codemode', arguments: {
      code: `
const imagePaths = ['图.png'];
const text = await tools.lexora_generate_text({ prompt: 'Review', imagePaths, filePaths: ['合同.pdf'] });
const decision = await tools.lexora_classify({ state: {}, imagePaths, questions: {
  department: { type: 'choice', instructions: 'Route', criteria: { billing: 'Payments', tech: 'Bugs' } }
} });
return [text.stopReason, decision.stopReason, text.errorMessage, decision.errorMessage];`,
    } })
    expect(fixture.lastResult()).not.toContain(data)
    expect(fixture.lastResult()).toContain('stop')
    const image = { type: 'image', mimeType: 'image/png', data }
    expect(fixture.fakeTextRuntime.completeSimple).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      messages: [expect.objectContaining({ content: [{ type: 'text', text: 'Review' }, image, { type: 'text', text: expect.stringMatching(/^buddy-file:/) }] })],
    }), expect.objectContaining({ onPayload: expect.any(Function) }))
    expect(fixture.fakeClassifierRuntime.classify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ images: [image] }), expect.anything())
  })

  it('runs lexora_generate_text and lexora_classify inside a real CodeMode script with structured results, shared concurrency, and opt-in gating', async () => {
    const fixture = await createCodemodeModelFixture()

    // 1. Unconfigured: neither tool is exposed to CodeMode or top-level tools.
    fixture.apply({ codemode: 'on', codemodeTextModel: null, codemodeClassifierModel: null })
    await fixture.turn({
      name: 'codemode',
      arguments: {
        code: 'return { textTool: "lexora_generate_text" in tools, classifyTool: "lexora_classify" in tools, listed: ALL_TOOLS.filter(t => t.name === "lexora_generate_text" || t.name === "lexora_classify").map(t => t.name) };',
      },
    })
    expect(fixture.lastResult()).toContain('"textTool":false')
    expect(fixture.lastResult()).toContain('"classifyTool":false')
    expect(fixture.lastResult()).toContain('"listed":[]')

    // 2. Configured LLM text model with shared concurrency = 2:
    //    - Not a top-level tool (codemode-only exposure)
    //    - Listed in codemode tool declaration
    //    - Parallel Promise.all of 3 calls runs at most 2 concurrently, without `reasoning`
    //    - QuickJS receives structured objects directly and usage is recorded as purpose: 'tool'
    fixture.apply({
      codemode: 'on',
      codemodeTextModel: { providerId: 'fixture', modelId: 'fast-llm' },
      codemodeClassifierModel: null,
      codemodeModelConcurrency: 2,
    })
    await fixture.turn({
      name: 'codemode',
      arguments: {
        code: `
const prompts = ['Clause A', 'Clause B', 'Clause C'];
const results = await Promise.all(
  prompts.map(prompt => tools.lexora_generate_text({
    system: 'Reply in one line.',
    prompt,
    maxTokens: 64,
  }))
);
return results.map(r => ({
  provider: r.provider,
  model: r.model,
  text: r.text,
  stopReason: r.stopReason,
}));
`,
      },
    })

    const request = fixture.requests.at(-1)!
    expect(request.names).toContain('codemode')
    expect(request.names).not.toContain('lexora_generate_text')
    expect(request.codemodeDescription).toContain('lexora_generate_text')
    expect(fixture.textCalls).toHaveLength(3)
    expect(fixture.maxTextActive()).toBe(2)
    for (const call of fixture.textCalls) {
      expect(call.options?.reasoning).toBeUndefined()
      expect(call.options?.cacheRetention).toBe('none')
    }
    expect(fixture.lastResult()).toContain('"text":"Summary of Clause A"')
    expect(fixture.lastResult()).toContain('"text":"Summary of Clause B"')
    expect(fixture.lastResult()).toContain('"text":"Summary of Clause C"')
    expect(fixture.lastResult()).toContain('"stopReason":"stop"')
    expect(fixture.usageRecords).toHaveLength(3)
    expect(fixture.usageRecords.every(record => record.purpose === 'tool' && record.model === 'fast-llm')).toBe(true)

    // 3. Configured classifier model alongside text model:
    //    QuickJS calls tools.lexora_classify and reads structured answers directly.
    fixture.apply({
      codemode: 'on',
      codemodeTextModel: { providerId: 'fixture', modelId: 'fast-llm' },
      codemodeClassifierModel: { providerId: 'relay-jev', modelId: 'jev-latest' },
      codemodeModelConcurrency: 4,
    })
    await fixture.turn({
      name: 'codemode',
      arguments: {
        code: `
const decision = await tools.lexora_classify({
  state: { text: 'I was charged twice for the same order.' },
  questions: {
    department: {
      type: 'choice',
      instructions: 'Route ticket',
      criteria: { billing: 'Payments and refunds', tech: 'Bugs' },
    },
  },
});
return {
  stopReason: decision.stopReason,
  choice: decision.answers.department.choice,
  confidence: decision.answers.department.confidence,
};
`,
      },
    })
    expect(fixture.classifyCalls).toHaveLength(1)
    expect(fixture.lastResult()).toContain('"stopReason":"stop"')
    expect(fixture.lastResult()).toContain('"choice":"billing"')
    expect(fixture.lastResult()).toContain('"confidence":0.96')
    expect(fixture.usageRecords).toHaveLength(4)

    // 4. Clearing both models hides them on the next run.
    fixture.apply({ codemode: 'on', codemodeTextModel: null, codemodeClassifierModel: null })
    await fixture.turn({
      name: 'codemode',
      arguments: {
        code: 'return { textTool: "lexora_generate_text" in tools, classifyTool: "lexora_classify" in tools };',
      },
    })
    expect(fixture.lastResult()).toContain('"textTool":false')
    expect(fixture.lastResult()).toContain('"classifyTool":false')
  })
})

async function createCodemodeModelFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lexora-codemode-models-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })

  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const mainModel = runtime.getModels().find(model => model.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(mainModel.provider, 'offline-fixture')
  const fastTextModel: Model<Api> & { pdfInput: boolean } = {
    pdfInput: true,
    api: 'openai-completions',
    baseUrl: 'https://fixture.local/v1',
    contextWindow: 128_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    id: 'fast-llm',
    input: ['text', 'image'],
    maxTokens: 4096,
    name: 'Fast LLM',
    provider: 'fixture',
    reasoning: false,
  }
  const jevModel: ClassifierModel<ClassifierApi> = {
    type: 'classifier',
    api: 'typesafe-system-one',
    baseUrl: 'https://relay.example/v1',
    contextWindow: 64_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    id: 'jev-latest',
    input: ['text'],
    name: 'Jev Latest',
    provider: 'relay-jev',
  }

  let nextCall: FixtureCall | undefined
  let first = false
  let run = 0
  const requests: Array<{ names: string[], codemodeDescription: string }> = []

  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    const tools = getCurrentTools(context.messages)
    requests.push({
      names: tools.map(tool => tool.name),
      codemodeDescription: tools.find(tool => tool.name === 'codemode')?.description ?? '',
    })
    const call = first ? nextCall : undefined
    first = false
    return agentResponse(target, call, run)
  })

  const textCalls: Array<{ prompt: string, options: Record<string, unknown> | undefined }> = []
  let activeText = 0
  let peakText = 0
  const fakeTextRuntime = {
    completeSimple: vi.fn(async (_model: Model<Api>, context: { messages: Array<{ content: string }> }, options?: Record<string, unknown>): Promise<AssistantMessage> => {
      const prompt = String(context.messages[0]?.content ?? '')
      textCalls.push({ prompt, options })
      activeText += 1
      peakText = Math.max(peakText, activeText)
      await new Promise(resolve => setTimeout(resolve, 40))
      activeText -= 1
      return {
        api: fastTextModel.api,
        provider: fastTextModel.provider,
        model: fastTextModel.id,
        role: 'assistant',
        timestamp: Date.now(),
        content: [{ type: 'text', text: `Summary of ${prompt}` }],
        stopReason: 'stop',
        usage: { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 28, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
    }),
  } as unknown as ModelRuntime

  const classifyCalls: Array<{ state: unknown, questions: unknown }> = []
  const fakeClassifierRuntime = {
    classify: vi.fn(async (_model: ClassifierModel<ClassifierApi>, context: { state: unknown, questions: unknown }): Promise<ClassifierResult> => {
      classifyCalls.push(context)
      return {
        api: 'typesafe-system-one',
        provider: 'relay-jev',
        model: 'jev-latest',
        answers: {
          department: {
            type: 'choice',
            choice: 'billing',
            probabilities: { billing: 0.96, tech: 0.04 },
            confidence: 0.96,
          },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: { input: 35, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
    }),
  } as unknown as ModelRuntime

  const engine = new NativeFileEngine(join(root, 'file-operations'))
  await engine.ready()
  const fileResources = new FileResourceCoordinator(engine)
  const mutations = new MutationCoordinator({ resources: fileResources })
  cleanups.push(async () => {
    await mutations.dispose()
    await engine.dispose()
  })

  const usageRecords: Array<{ model: string, provider: string, purpose: string }> = []
  const services: BuddySessionExtensionServices = {
    codemodeWorkers: workers,
    approvalService: { request: vi.fn(async () => ({ approvalId: 'a1', decision: 'approved_once' as const })) },
    attachmentService: {} as BuddySessionExtensionServices['attachmentService'],
    changeCaptureService: {
      beginInvocation: async () => ({ invocationId: 'inv', runId: 'run' }),
      finishInvocation: async () => ({ complete: true }),
      markPartial: async () => {},
    } as unknown as BuddySessionExtensionServices['changeCaptureService'],
    fileResources,
    mutations,
    createCapabilities: async () => [],
    directoryGrants: {} as BuddySessionExtensionServices['directoryGrants'],
    textModels: {
      isChatModelAvailable: (selection: { providerId: string, modelId: string }) => selection.providerId === 'fixture' && selection.modelId === 'fast-llm',
      resolveSession: async () => ({ model: fastTextModel, runtime: fakeTextRuntime }),
    } as unknown as BuddySessionExtensionServices['textModels'],
    classifiers: {
      isClassifierModelAvailable: (selection: { providerId: string, modelId: string }) => selection.providerId === 'relay-jev' && selection.modelId === 'jev-latest',
      resolveClassifierSession: async () => ({
        model: jevModel,
        runtime: fakeClassifierRuntime,
        displayName: jevModel.name,
        input: ['text', 'image'],
      }),
    } as unknown as BuddySessionExtensionServices['classifiers'],
    usage: {
      record: async (entry: { model: string, provider: string, purpose: string }) => {
        usageRecords.push({ model: entry.model, provider: entry.provider, purpose: entry.purpose })
        return null
      },
    } as unknown as BuddySessionExtensionServices['usage'],
  }

  const extensions = await createBuddySessionExtensions({
    canonicalRoot: cwd,
    conversationId: 'codemode-models-conversation',
    approvalPolicy: 'policy',
    executionProfile: 'full_access',
    grants: [{ canonicalRoot: cwd, root: cwd, grantId: 'workspace-1', kind: 'workspace' }],
    services,
    sessionMode: 'interactive',
    signal: new AbortController().signal,
    spaceId: null,
  })
  cleanups.push(() => extensions.dispose())

  const created = await createIsolatedBuddySession({
    agentDir: join(root, 'agent'),
    canonicalRoot: cwd,
    cwd,
    conversationsDirectory: join(root, 'conversations'),
    conversationId: 'codemode-models-conversation',
    branchId: 'main',
    approvalPolicy: 'policy',
    executionProfile: 'full_access',
    model: mainModel,
    modelRuntime: runtime,
    thinkingLevel: 'off',
    resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
    inProcessExtensions: extensions.inProcessExtensions,
  })
  cleanups.push(() => created.shutdown('quit'))
  created.session.settingsManager.setCompactionEnabled(false)

  const reusable = createReusableBuddySession({
    session: created.session,
    shutdown: created.shutdown,
    assertModelAccess: async () => mainModel,
    runContext: extensions.runContext,
    inputReferences: extensions.inputReferences,
    materializeInput: async input => input.prompt,
    setCodemodeMode: extensions.setCodemodeMode,
    setCodemodeClassifierModel: extensions.setCodemodeClassifierModel,
    setCodemodeTextModel: extensions.setCodemodeTextModel,
    setCodemodeModelConcurrency: extensions.setCodemodeModelConcurrency,
    assertCodemodeReady: extensions.assertCodemodeReady,
  })

  const controller = new AbortController()
  return {
    cwd,
    fakeTextRuntime,
    fakeClassifierRuntime,
    requests,
    textCalls,
    classifyCalls,
    usageRecords,
    maxTextActive: () => peakText,
    apply: (patch: Partial<RuntimePreferences>) => reusable.applyPreferences({ ...DEFAULT_RUNTIME_PREFERENCES, ...patch }),
    lastResult: () => created.session.messages
      .filter(message => message.role === 'toolResult')
      .at(-1)
      ?.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n') ?? '',
    async turn(call?: FixtureCall) {
      nextCall = call
      first = true
      const release = await reusable.activateTurn({
        generation: 0,
        runId: `run-${++run}`,
        provider: mainModel.provider,
        model: mainModel.id,
        contextWindow: null,
        maxTokens: null,
        signal: controller.signal,
        flushProjectedEvents: async () => {},
        onToolExecutionAuthorized: async () => {},
        onToolExecutionDenied: async () => {},
      })
      try {
        await reusable.prompt('Execute the CodeMode script')
      }
      finally {
        release()
      }
    },
  }
}

function agentResponse(model: Model<Api>, call: FixtureCall | undefined, run: number) {
  const calls: ToolCall[] = call ? [{ type: 'toolCall', id: `call-${run}`, ...call }] : []
  const message: AssistantMessage = {
    api: model.api,
    provider: model.provider,
    model: model.id,
    role: 'assistant',
    timestamp: Date.now(),
    content: call ? calls : [{ type: 'text', text: 'Done' }],
    stopReason: call ? 'toolUse' : 'stop',
    usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } },
  }
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }))
  return stream
}
