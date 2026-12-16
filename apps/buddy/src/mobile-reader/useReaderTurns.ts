import type { Ref } from 'vue'
import type { ChatAgentTurn } from '../modules/tasks/contracts'
import type { ReaderEntry, ReaderRun, ReaderTranscript } from './readerBridge'
import type { ReaderAnchor } from './readerProjection'
import type { ReaderOutput } from './readerProtocol'
import { computed, watch } from 'vue'
import { chatTranscriptSpeaker, createChatAgentTurnReducer, createChatTranscriptIdentity } from '../modules/tasks/reader'
import { orderReaderTurns } from './orderReaderTurns'

function turnWindowEntries(entries: ReaderEntry[], runs: ReaderRun[], outputs?: Record<string, ReaderOutput>) {
  const positions = new Map<string, number>()
  const inputs = new Map<string, number>()
  const replies = new Set<string>()
  const authors = new Map<string, { id: string, name: string }>()
  const roots = new Map<string, string>()
  entries.forEach((entry, index) => {
    if (entry.activityGroup)
      positions.set(entry.activityGroup.runId, index)
    for (const message of entry.messages) {
      if (message.role === 'user') {
        inputs.set(message.id, index)
      }
      else if (message.role === 'assistant' && message.runId) {
        positions.set(message.runId, index)
        replies.add(message.runId)
        if (message.turnRootId)
          roots.set(message.runId, message.turnRootId)
        if (message.authorId && message.author)
          authors.set(message.runId, { id: message.authorId, name: message.author })
      }
    }
  })
  const tails = new Map<number, ReaderEntry[]>()
  for (const run of runs) {
    const index = positions.get(run.id) ?? (run.triggeringMessageId ? inputs.get(run.triggeringMessageId) : undefined)
    const hasReply = replies.has(run.id)
    const active = run.status === 'running' || run.status === 'queued'
    const output = outputs?.[run.id]
    if (index === undefined || (active && (hasReply || (!output?.items.length && !output?.failed))) || (hasReply && run.status === 'completed'))
      continue
    const tail: ReaderEntry = { id: `run-status:${run.id}`, continuation: true, messages: [], runStatus: { run, hasReply } }
    const rows = tails.get(index)
    if (rows)
      rows.push(tail)
    else
      tails.set(index, [tail])
  }
  const ordered = orderReaderTurns(tails.size ? entries.flatMap((entry, index) => [entry, ...tails.get(index) ?? []]) : entries, runs)
  const runById = new Map(runs.map(run => [run.id, run]))
  const identity = createChatTranscriptIdentity()
  return ordered.map((entry): ReaderEntry => {
    const group = entry.activityGroup
    if (group) {
      const run = runById.get(group.runId)
      const author = authors.get(group.runId) ?? run?.pendingAuthor
      const speaker = chatTranscriptSpeaker(group.runId, roots.get(group.runId), author?.id ?? run?.buddyId)
      const returningRoot = run?.executionKind === 'root' && identity.isHandoff(speaker)
      if (!identity.advance(group.runId, speaker).showIdentity)
        return entry.continuation ? entry : { ...entry, continuation: true }
      return { ...entry, continuation: false, groupOwner: author ?? (returningRoot ? 'rootActivity' : 'assistant') }
    }
    let messages = entry.messages
    let continuation = entry.continuation
    for (const [index, message] of entry.messages.entries()) {
      if (message.role === 'user')
        identity.userInput()
      if (message.role !== 'assistant' || !message.runId)
        continue
      const speaker = chatTranscriptSpeaker(message.runId, roots.get(message.runId), message.authorId ?? runById.get(message.runId)?.buddyId)
      const { showIdentity } = identity.advance(message.runId, speaker)
      if (index === 0)
        continuation = !showIdentity
      if (showIdentity !== message.showIdentity) {
        if (messages === entry.messages)
          messages = [...messages]
        messages[index] = { ...message, showIdentity }
      }
    }
    return messages === entry.messages && continuation === entry.continuation ? entry : { ...entry, messages, continuation }
  })
}

export function useReaderTurns(entries: Ref<ReaderEntry[]>, runs: Ref<ReaderRun[]>, transcripts: Ref<Record<string, ReaderTranscript>>, topic: Ref<string>, anchor?: Ref<ReaderAnchor | null>, turnWindow?: Ref<boolean>, outputs?: Ref<Record<string, ReaderOutput>>) {
  const cache = new Map<string, { count: number, state: string, reducer: ReturnType<typeof createChatAgentTurnReducer> }>()
  watch(topic, () => cache.clear())
  return computed(() => {
    if (turnWindow?.value)
      return turnWindowEntries(entries.value, runs.value, outputs?.value)
    const turns = new Map<string, ChatAgentTurn>()
    const messagesByRun = new Map<string, ReaderEntry['messages']>()
    for (const entry of entries.value) {
      for (const message of entry.messages) {
        if (message.role === 'user' || !message.runId)
          continue
        const messages = messagesByRun.get(message.runId) ?? []
        messages.push(message)
        messagesByRun.set(message.runId, messages)
      }
    }
    const anchoredRun = anchor?.value?.topic === topic.value
      ? entries.value.flatMap(entry => entry.messages).find(message => message.id === anchor.value?.messageId)?.runId
      : undefined
    for (const run of runs.value) {
      if (run.id === anchoredRun)
        continue
      const source = transcripts.value[run.id]
      const events = source?.loaded ? source.events : []
      if (!events.length && messagesByRun.has(run.id))
        continue
      const state = `${run.status}:${run.completedAt}:${run.errorCode}`
      let cached = cache.get(run.id)
      if (!cached || cached.state !== state || events.length < cached.count) {
        cached = { count: 0, state, reducer: createChatAgentTurnReducer(run) }
        cache.set(run.id, cached)
      }
      cached.reducer.append(events.slice(cached.count))
      cached.count = events.length
      turns.set(run.id, cached.reducer.project())
    }
    const emitted = new Set<string>()
    const errors = new Set<string>()
    const result: ReaderEntry[] = []
    const appendTurn = (turn: ChatAgentTurn) => {
      emitted.add(turn.runId)
      result.push({ id: `turn:${turn.runId}`, continuation: false, turn, transcriptError: transcripts.value[turn.runId]?.error, messages: messagesByRun.get(turn.runId) ?? [] })
    }
    for (const entry of entries.value) {
      const message = entry.messages[0]
      const turn = message?.role !== 'user' && message?.runId ? turns.get(message.runId) : null
      if (turn) {
        if (!emitted.has(turn.runId))
          appendTurn(turn)
      }
      else {
        const error = message?.runId ? transcripts.value[message.runId]?.error : undefined
        if (error && message?.runId && !errors.has(message.runId) && message.role !== 'user') {
          result.push({ ...entry, transcriptError: error })
          errors.add(message.runId)
        }
        else {
          result.push(entry)
        }
        for (const candidate of turns.values()) {
          if (candidate.triggeringMessageId === message?.id && !messagesByRun.has(candidate.runId) && !emitted.has(candidate.runId))
            appendTurn(candidate)
        }
      }
    }
    for (const id of cache.keys()) {
      if (!runs.value.some(run => run.id === id))
        cache.delete(id)
    }
    return result
  })
}
