import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai'
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { prepareCompaction } from './messages'
import { randomUUID } from 'node:crypto'
import { loadBinding } from './binding'
import { getNativeJournal } from './manager'

type Result = Awaited<ReturnType<AgentSession['compact']>>
type Reason = Extract<AgentSessionEvent, { type: 'compaction_start' }>['reason']
type Preparation = NonNullable<ReturnType<typeof prepareCompaction>>

interface Summary {
  requests: (instructions?: string) => string
  finish: (responses: string) => string
}

export interface SummaryBinding {
  branchText: (reply: string) => string
  NativeSummary: new (preparation: string) => Summary
}

export class NativeCompaction {
  readonly #session: AgentSession
  readonly #notify: (event: AgentSessionEvent) => void
  #controller?: AbortController

  constructor(session: AgentSession, notify: (event: AgentSessionEvent) => void) {
    this.#session = session
    this.#notify = notify
  }

  get active() {
    return !!this.#controller
  }

  abort() {
    this.#controller?.abort()
  }

  async compact(instructions?: string) {
    const result = await this.#run('manual', false, instructions)
    if (!result)
      throw new Error('Compaction cancelled')
    return result
  }

  async beforeRequest() {
    return this.#check()
  }

  async afterResponse(message: AssistantMessage) {
    return message.stopReason !== 'aborted' && this.#check(message)
  }

  async #check(response?: AssistantMessage) {
    const { sessionManager, model, settingsManager } = this.#session
    const settings = settingsManager.getCompactionSettings(model)
    if (!model || !settings.enabled || !this.#session.messages.length)
      return false
    const journal = getNativeJournal(sessionManager)!
    const trigger = journal.driver.compactionTrigger(
      model.id,
      model.provider,
      model.contextWindow,
      model.maxTokens,
      settings.reserveTokens,
      !!response,
    )
    if (!trigger)
      return false
    if (trigger.omit) {
      journal.driver.overflow = true
      const id = sessionManager.appendContextEdit(trigger.omit, null)
      this.#notify({ type: 'entry_appended', entry: sessionManager.getEntry(id)! })
      this.#session.refreshContext()
    }
    const result = await this.#run(trigger.reason, !!trigger.omit)
    return !!result && (!response || !!trigger.omit)
  }

  async #run(reason: Reason, willRetry: boolean, customInstructions?: string): Promise<Result | undefined> {
    const { sessionManager, extensionRunner, settingsManager, model } = this.#session
    if (this.active)
      throw new Error('Compaction in progress')
    const { reserveTokens, keepRecentTokens } = settingsManager.getCompactionSettings(model)
    const journal = getNativeJournal(sessionManager)!
    const plan = journal.driver.summaryPlan(reserveTokens, keepRecentTokens)
    if (!plan) {
      if (reason === 'manual')
        throw new Error('No messages to compact')
      return
    }
    const preparation = JSON.parse(plan) as Preparation
    const leaf = sessionManager.getLeafId()
    const { signal } = this.#controller = new AbortController()
    let committed = false
    try {
      this.#notify({ type: 'compaction_start', reason })
      const hook = await extensionRunner.emit({
        type: 'session_before_compact',
        reason,
        willRetry,
        preparation,
        branchEntries: sessionManager.getBranch(),
        customInstructions,
        signal,
      })
      if (hook?.cancel || signal.aborted)
        throw new Error('Compaction cancelled')
      const result: Result = hook?.compaction ?? await this.#generate(preparation, signal, customInstructions)
      if (signal.aborted || sessionManager.getLeafId() !== leaf)
        throw new Error('Compaction cancelled')
      const fromExtension = !!hook?.compaction
      const id = sessionManager.appendCompaction(
        result.summary,
        result.firstKeptEntryId,
        result.tokensBefore,
        result.details,
        fromExtension,
        result.usage,
      )
      committed = true
      result.estimatedTokensAfter = journal.driver.projectedTokens()
      this.#session.refreshContext()
      const compactionEntry = sessionManager.getEntry(id)
      if (compactionEntry?.type !== 'compaction')
        throw new Error('Missing compaction entry')
      this.#notify({ type: 'entry_appended', entry: compactionEntry })
      await extensionRunner.emit({ type: 'session_compact', reason, willRetry, fromExtension, compactionEntry })
      this.#notify({ type: 'compaction_end', reason, result, aborted: false, willRetry })
      return result
    }
    catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      const aborted = signal.aborted || errorMessage === 'Compaction cancelled'
      this.#notify({
        type: 'compaction_end',
        reason,
        result: undefined,
        aborted,
        willRetry: false,
        errorMessage,
      })
      if (reason === 'manual' || committed)
        throw error
    }
    finally {
      this.#controller = undefined
    }
  }

  async #generate(preparation: Preparation, signal: AbortSignal, instructions?: string): Promise<Result> {
    const summary = new (loadBinding().NativeSummary)(JSON.stringify(preparation))
    const requests: TranscriptContext[] = JSON.parse(summary.requests(instructions))
    const replies = []
    for (const context of requests)
      replies.push(await this.#request(context, signal))
    return JSON.parse(summary.finish(JSON.stringify(replies)))
  }

  async #request(context: TranscriptContext, signal: AbortSignal) {
    const { model, agent, thinkingLevel } = this.#session
    if (!model)
      throw new Error('Missing compaction model')
    const stream = await agent.streamFunction(model, context, {
      sessionId: randomUUID(),
      signal,
      cacheRetention: 'none',
      reasoning: model.reasoning && thinkingLevel !== 'off' ? thinkingLevel : undefined,
    })
    const message = await stream.result()
    if (signal.aborted || message.stopReason === 'aborted')
      throw new Error('Compaction cancelled')
    if (message.stopReason === 'error')
      throw new Error(message.errorMessage ?? 'Summarization failed')
    return message
  }

  async navigateTree(
    target: string,
    options: { summarize?: boolean } = {},
  ): ReturnType<AgentSession['navigateTree']> {
    const { sessionManager, model, settingsManager } = this.#session
    const oldLeafId = sessionManager.getLeafId()
    if (!sessionManager.getEntry(target))
      throw new Error('Unknown branch target')
    if (this.active)
      throw new Error('Compaction in progress')
    let summaryEntry
    if (options.summarize && target !== oldLeafId) {
      const { signal } = this.#controller = new AbortController()
      try {
        const journal = getNativeJournal(sessionManager)!
        const reserve = settingsManager.getCompactionSettings(model).reserveTokens
        const context = JSON.parse(journal.call(
          'branchPrompt',
          JSON.stringify({ target, window: model?.contextWindow ?? 0, reserve }),
        ))
        if (context) {
          const reply = await this.#request(context, signal)
          if (signal.aborted || sessionManager.getLeafId() !== oldLeafId)
            return { cancelled: true, aborted: signal.aborted }
          const summary = loadBinding().branchText(JSON.stringify(reply))
          const id = sessionManager.branchWithSummary(target, summary, undefined, false, reply.usage)
          const entry = sessionManager.getEntry(id)
          if (entry?.type !== 'branch_summary')
            throw new Error('Missing branch summary')
          this.#notify({ type: 'entry_appended', entry })
          summaryEntry = entry
        }
      }
      finally {
        this.#controller = undefined
      }
    }
    if (!summaryEntry)
      sessionManager.branch(target)
    this.#session.refreshContext()
    await this.#session.extensionRunner.emit({
      type: 'session_tree',
      newLeafId: sessionManager.getLeafId(),
      oldLeafId,
      summaryEntry,
    })
    return { cancelled: false, summaryEntry }
  }
}
