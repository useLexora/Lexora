import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { preloadJournal } from './journal'
import { runNative } from './client'
import { getNativeJournal, NativeSessionManager } from './manager'
import { normalizeContext } from './messages'
import { Transcript } from './transcript'
import { NativeTurn, nativeTurn } from './turn'

type Runner = Parameters<AgentSession['agent']['setLoopRunner']>[0]
type Run = Runner['runAgentLoop']
type Context = Parameters<Run>[1]
type EventMessage = Context['messages'][number]
type Event = Parameters<Parameters<Run>[3]>[0]
type Update = Awaited<ReturnType<NonNullable<Parameters<Run>[2]['prepareNextTurn']>>>

function snapshot(context: Context, transcript: Transcript, manager: AgentSession['sessionManager']) {
  return {
    messages: transcript.project(
      context.messages,
      true,
      NativeSessionManager.matchesProjection(manager, context.messages),
    ),
    tools: transcript.encode((context.tools ?? []).map(tool => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      constrainedSampling: tool.constrainedSampling,
      executionMode: tool.executionMode,
      prepare: !!tool.prepareArguments,
    }))),
  }
}

// Preserve live message identities across SDK hooks and event subscribers.
// The host stores the same objects in WeakSets for turn and recovery bookkeeping.
async function run(
  manager: AgentSession['sessionManager'],
  transcript: Transcript,
  prompts: Parameters<Run>[0] | undefined,
  ...args: Parameters<Runner['runAgentLoopContinue']>
) {
  const [initial, config, emit, signal, stream] = args
  let context = initial
  let model = config.model
  let level: NonNullable<AssistantMessage['thinkingLevel']> = config.reasoning ?? 'off'
  let started = false
  let active: NativeTurn | undefined
  let assistant: AssistantMessage
  let toolResults: ToolResultMessage[] = []
  const pendingUsers: EventMessage[] = []
  function enqueue(messages: Context['messages']) {
    pendingUsers.push(...messages.filter(message => message.role === 'user'))
    return messages
  }
  const newMessages: Context['messages'] = []
  const turn = () => ({ context, message: assistant, toolResults, newMessages })

  function apply(value: Update | void) {
    if (value?.thinkingLevel)
      level = value.thinkingLevel
    if (value?.messages)
      enqueue(value.messages)
    if (value?.model)
      model = value.model
    if (value?.context)
      context = value.context
  }

  function update(value: Update | void) {
    apply(value)
    return value && {
      ...value,
      context: value.context && snapshot(value.context, transcript, manager),
      additions: transcript.additions(),
    }
  }

  async function event(frame: Event & {
    reference?: number
    register?: number
    terminal?: true
    thinkingLevel?: AssistantMessage['thinkingLevel']
  }) {
    switch (frame.type) {
      case 'turn_start':
        started = false
        toolResults = []
        break
      case 'message_end':
        if (frame.reference !== undefined) {
          frame.message = transcript.read(frame.reference)
          delete frame.reference
        }
        if (frame.terminal) {
          if (!active || frame.register === undefined)
            throw new Error('Unexpected native terminal message')
          frame.message = active.takeMessage(frame.thinkingLevel)
          transcript.register(frame.register, frame.message)
          delete frame.terminal
          delete frame.thinkingLevel
          delete frame.register
        }
        else if (frame.register !== undefined) {
          const system = frame.message
          if (system.role !== 'system')
            throw new Error('Invalid system delta')
          const content: unknown = system.content
          if (typeof content === 'number')
            system.content = transcript.read(content).content
          if (system.toolsAdded) {
            system.toolsAdded = system.toolsAdded.map((tool) => {
              if (typeof tool !== 'number')
                return tool
              const { name, description, parameters, constrainedSampling } = transcript.read(tool)
              return {
                name,
                description,
                parameters,
                ...constrainedSampling === undefined ? {} : { constrainedSampling },
              }
            })
          }
          transcript.register(frame.register, system)
          delete frame.register
        }
        // The worker sends one complete message. Start and end must share
        // the SDK object so nested summaries and queued image edits survive.
        if (frame.message.role === 'user')
          frame.message = pendingUsers.shift() ?? frame.message
        if (frame.message.role !== 'assistant' || !started)
          await emit({ type: 'message_start', message: frame.message })
        if (frame.message.role === 'assistant')
          assistant = frame.message
        if (frame.message.role === 'toolResult')
          toolResults.push(frame.message)
        else
          context.messages.push(frame.message)
        newMessages.push(frame.message)
        break
      case 'turn_end':
        return emit({ type: 'turn_end', message: assistant, toolResults })
      case 'agent_end':
        return emit({ type: 'agent_end', messages: newMessages })
    }
    await emit(frame)
  }

  function findTool(name: string) {
    const tool = context.tools?.find(tool => tool.name === name)
    if (!tool)
      throw new Error('Tool unavailable in this turn')
    return tool
  }

  // Pi delivers a cancellation during before_agent_start to the first
  // provider call. Its signal is already aborted, so no HTTP request starts.
  const native = new AbortController()
  const cancel = () => native.abort()
  async function startStream(options: Pick<typeof config, 'reasoning' | 'identity'>, interrupt: () => void) {
    const messages = await config.transformContext?.(context.messages, signal) ?? context.messages
    native.signal.throwIfAborted()
    const input = normalizeContext({ messages: await config.convertToLlm(messages) })
    native.signal.throwIfAborted()
    const apiKey = await config.getApiKey?.(model.provider) || config.apiKey
    native.signal.throwIfAborted()
    active?.close()
    const current = new NativeTurn(transcript, interrupt)
    active = current
    const streamOptions = {
      [nativeTurn]: new WeakRef(current),
      ...config,
      model,
      apiKey,
      signal,
      identity: options.identity,
      reasoning: options.reasoning,
    }
    const pending = stream(model, input, streamOptions)
    if (signal?.aborted)
      cancel()
    return current.start((async () => {
      try {
        const response = await pending
        for await (const delta of response) {
          if (delta.type === 'done' || delta.type === 'error')
            break
          if (signal?.aborted)
            break
          if (delta.type === 'start') {
            started = true
            await emit({ type: 'message_start', message: { ...delta.partial } })
          }
          else if (started) {
            await emit({
              type: 'message_update',
              assistantMessageEvent: delta,
              message: { ...delta.partial },
            })
          }
          current.window.consumed()
        }
        return response.result()
      }
      catch (error) {
        // A failed subscriber must also stop an in-flight provider. Otherwise
        // a rejected listener can leave Rust waiting on the next network read.
        interrupt()
        throw error
      }
      finally {
        current.window.close()
      }
    })())
  }

  async function poll(followUp: boolean) {
    const steering = await config.getSteeringMessages?.() ?? []
    return enqueue(followUp && !steering.length ? await config.getFollowUpMessages?.() ?? [] : steering)
  }

  async function handle(method: string, data: any, interrupt: () => void) {
    switch (method) {
      case 'event':
        return event(data)
      case 'poll':
        return poll(data)
      case 'prepareRequest': {
        if (data.poll) {
          const steering = await poll(false)
          if (steering.length)
            return { steering }
        }
        const change = await config.prepareRequest?.({ thinkingLevel: data.thinkingLevel, model, context }, signal)
        native.signal.throwIfAborted()
        const prepared = update(change)
        if (!data.identity)
          return prepared
        const level = prepared?.thinkingLevel ?? data.thinkingLevel
        const plan = await startStream(
          { identity: data.identity, reasoning: level === 'off' ? undefined : level },
          interrupt,
        )
        return { ...prepared, plan }
      }
      case 'prepareNextTurn':
        return update(await config.prepareNextTurn?.(turn()))
      case 'finishTurn': {
        context.messages.push(...toolResults)
        const decision = await config.finishTurn?.(turn(), signal)
        if (!data)
          return decision
        // Subscribers may enqueue steering on turn_end. Drain it only after
        // persistence and all listeners have completed.
        await emit({ type: 'turn_end', message: assistant, toolResults })
        if (data.stopped || decision?.action === 'end')
          return decision
        return { ...decision, pending: await poll(data.followUp) }
      }
      case 'stream':
        return startStream(data.options, interrupt)
      case 'prepareArguments':
        return findTool(data.name).prepareArguments!(data.args)
      case 'beforeToolCall':
        return config.beforeToolCall?.({ ...data, assistantMessage: assistant, context }, signal)
      case 'afterToolCall':
        return config.afterToolCall?.({ ...data, assistantMessage: assistant, context }, signal)
      case 'execute': {
        const tool = findTool(data.name)
        const call = assistant.content.find(block => block.type === 'toolCall' && block.id === data.id)
        if (call?.type !== 'toolCall' || call.name !== tool.name)
          throw new Error('Tool invocation does not match the assistant response')
        let updates = Promise.resolve()
        try {
          return await tool.execute(data.id, data.args, signal, (partialResult) => {
            updates = updates.then(() => emit({
              type: 'tool_execution_update',
              toolCallId: data.id,
              toolName: tool.name,
              args: call.arguments,
              partialResult,
            }))
          })
        }
        finally {
          await updates
        }
      }
      default:
        if (active)
          return active.handle(method, data)
        throw new Error('Unknown native session method')
    }
  }

  // Opening produces the system/tool loadout and input events synchronously.
  // Persist those events before resolving credentials or starting HTTP.
  interface Opening {
    events: Event[]
    identity: typeof config.identity
  }
  type Completion = { retained: boolean } & ({ events: Event[] } | { terminal: AssistantMessage })
  let entry: 'prompt' | 'next' | 'reconcile' = 'prompt'
  const submit = async (identity: typeof config.identity, interrupt: () => void, replacement?: AssistantMessage) => {
    // The follow-up path already drained steering after prepareNextTurn.
    const steering = entry === 'prompt' ? await poll(false) : []
    native.signal.throwIfAborted()
    if (!replacement && !steering.length) {
      const change = await config.prepareRequest?.({ thinkingLevel: level, model, context }, signal)
      native.signal.throwIfAborted()
      apply(change)
    }
    const current = snapshot(context, transcript, manager)
    const additions = transcript.additions()
    if (steering.length)
      return { context: current, additions, steering }
    const plan = replacement
      ? { message: replacement }
      : await startStream({ identity, reasoning: level === 'off' ? undefined : level }, interrupt)
    return { context: current, additions, plan }
  }

  async function prepare(identity: typeof config.identity, interrupt: () => void, replacement?: AssistantMessage) {
    // A hook can wait indefinitely. A cancelled opening must still let the
    // core emit an aborted response, without waiting for the late hook.
    const cancelled = { cancelled: true, context: { messages: [], tools: [] }, plan: { message: null } }
    if (native.signal.aborted)
      return cancelled
    // An abort in before_agent_start predates the loop. Let the SDK observe
    // the already-aborted signal once before sealing the opening. Racing its
    // own acknowledgement would close the stream before the provider sees it.
    if (signal?.aborted) {
      await submit(identity, interrupt, replacement)
      return cancelled
    }
    const aborted = Promise.withResolvers<undefined>()
    const stop = () => aborted.resolve(undefined)
    native.signal.addEventListener('abort', stop, { once: true })
    try {
      const input = await Promise.race([submit(identity, interrupt, replacement), aborted.promise])
      if (input && !native.signal.aborted)
        return input
    }
    catch (error) {
      if (!native.signal.aborted)
        throw error
    }
    finally {
      native.signal.removeEventListener('abort', stop)
    }
    return cancelled
  }

  let replacement: AssistantMessage | undefined
  if (prompts)
    enqueue(prompts)
  let owner = transcript.acquire()
  try {
    for (;;) {
      const opening: Opening = JSON.parse(owner.begin(JSON.stringify({
        entry,
        identity: config.identity,
        prompts: prompts && transcript.encode(prompts),
        context: snapshot(context, transcript, manager),
        additions: transcript.additions(),
      })))
      for (const frame of opening.events)
        await event(frame)
      // The SDK can deliver a pending start abort during the opening events.
      // Once they are published, cancellation must also interrupt stalled hooks.
      if (entry === 'prompt' && signal && !signal.aborted)
        signal.addEventListener('abort', cancel, { once: true })
      const provider = new AbortController()
      const input = await prepare(opening.identity, () => provider.abort(), replacement)
      const result = await runNative<Completion>(owner, {
        ...input,
        model,
        options: { reasoning: level === 'off' ? undefined : level, identity: config.identity },
        sequential: config.toolExecution === 'sequential',
      }, handle, native.signal, provider.signal)

      if ('events' in result) {
        for (const frame of result.events)
          await event(frame)
        transcript.settle(result.retained)
        return newMessages
      }
      if (!active)
        throw new Error('Unexpected native terminal response')
      const message = await active.complete(result.terminal)
      if (message.role !== 'assistant')
        throw new Error('Expected a final assistant message')
      // A response hook may introduce a tool call. Return just that result
      // to Rust for validation and execution. Never replay the HTTP request.
      if (message.content.some(block => block.type === 'toolCall')) {
        replacement = message
        prompts = undefined
        entry = 'reconcile'
      }
      else {
        const final = { ...message, thinkingLevel: level }
        await event({ type: 'message_end', message: final })
        const stopped = final.stopReason === 'error' || final.stopReason === 'aborted'
        const decision = await config.finishTurn?.(turn(), signal)
        await emit({ type: 'turn_end', message: final, toolResults })
        const done = stopped || decision?.action === 'end'
        const pending = done ? [] : await poll(true)
        if (done || (!pending.length && decision?.action !== 'continue')) {
          await emit({ type: 'agent_end', messages: newMessages })
          transcript.settle(result.retained)
          return newMessages
        }
        const next = await config.prepareNextTurn?.(turn())
        apply(next)
        const queued = pending.length ? pending : await poll(false)
        prompts = [...(next?.messages ?? []), ...queued]
        entry = 'next'
        replacement = undefined
      }
      transcript.settle(result.retained)
      owner = transcript.acquire()
    }
  }
  catch (error) {
    transcript.settle(false)
    throw error
  }
  finally {
    native.abort()
    active?.close()
    signal?.removeEventListener('abort', cancel)
  }
}

const transcripts = new WeakMap<AgentSession, Transcript>()

export function releaseNativeSession(session: AgentSession) {
  transcripts.get(session)?.close()
  transcripts.delete(session)
}

type Branch = ReturnType<AgentSession['sessionManager']['getBranch']>

// On a flat journal every standard message projects to itself. Edits,
// summaries, damaged records and unknown entries need Rust projection.
function flatMessages(branch: Branch) {
  const messages: EventMessage[] = []
  for (const entry of branch) {
    switch (entry.type) {
      case 'message': {
        const message = entry.message
        if ((message.role !== 'system'
          && message.role !== 'user'
          && message.role !== 'assistant'
          && message.role !== 'toolResult')
        || message.content == null) {
          return
        }
        messages.push(message)
        break
      }
      case 'model_change':
      case 'thinking_level_change':
      case 'usage':
      case 'custom':
      case 'label':
      case 'session_info':
        break
      default:
        return
    }
  }
  return messages
}

export async function restoreNativeSession(session: AgentSession, preload?: ReturnType<typeof preloadJournal>) {
  const initial = session.agent.state.messages
  const prepared = await preload?.claim(initial)
  if (prepared) {
    session.agent.state.messages = prepared.messages
    transcripts.set(session, prepared.transcript)
    return
  }
  if (getNativeJournal(session.sessionManager)) {
    // The host already received the selected Rust projection. Give extensions
    // a mutable working copy, without reopening the file or replaying edits.
    session.agent.state.messages = structuredClone(initial)
    return
  }
  const entries = session.sessionManager.getBranch()
  const flat = flatMessages(entries)
  if (flat && flat.length === initial.length && flat.every((m, i) => m === initial[i])) {
    // Keep session_start edits isolated from the journal. The first loop
    // transfers the snapshot and creates the native lease in a single call.
    session.agent.state.messages = structuredClone(flat)
    return
  }
  const transcript = new Transcript()
  const { key } = transcript.begin()
  const branch = entries.map((entry) => {
    if (entry.type !== 'message')
      return entry
    const [reference] = transcript.encode([entry.message])
    return { ...entry, message: reference }
  })
  const restored = await runNative<{ messages: (EventMessage | number)[], retained: boolean }>(
    'restore',
    { branch, key, additions: transcript.additions() ?? { values: [], bytes: 0 } },
    unexpectedCallback,
  )
  session.agent.state.messages = restored.messages.map(m => typeof m === 'number' ? transcript.read(m) : m)
  transcript.finish(restored.retained ? key : undefined)
  transcripts.set(session, transcript)
}

export function installNativeSession(session: AgentSession) {
  const transcript = transcripts.get(session) ?? new Transcript()
  transcripts.set(session, transcript)
  if (!session.extensionRunner.hasHandlers('provider_stream_event'))
    session.agent.onProviderStreamEvent = undefined
  if (!session.extensionRunner.hasHandlers('after_provider_response'))
    session.agent.onResponse = undefined
  session.agent.setLoopRunner({
    runAgentLoop: (prompts, ...args) => run(session.sessionManager, transcript, prompts, ...args),
    runAgentLoopContinue: (...args) => run(session.sessionManager, transcript, undefined, ...args),
  })
}

export function projectBranch(branch: Branch) {
  const flat = flatMessages(branch)
  if (flat)
    return Promise.resolve({ messages: structuredClone(flat), unknownUsage: false })
  return runNative<{ messages: Context['messages'], unknownUsage: boolean }>('project', branch, unexpectedCallback)
}

export function convertMessages(messages: Context['messages']) {
  // Standard roles already are provider messages. Keep SDK references for
  // attachment materialization and convert only non-standard history.
  if (messages.every(m =>
    m.role === 'user' || m.role === 'system' || m.role === 'assistant' || m.role === 'toolResult')) {
    return Promise.resolve(messages as Message[])
  }
  return runNative<Message[]>('convert', messages, unexpectedCallback)
}

function unexpectedCallback(): never {
  throw new Error('Unexpected callback during session projection')
}
