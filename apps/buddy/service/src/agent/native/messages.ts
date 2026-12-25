import type { AnyModel, Api, Context, Message, Model, ModelThinkingLevel, SystemMessage, Tool, TranscriptContext, TranscriptMessages, Usage } from '../contracts/ai'
import type { AgentMessage, CompactionPreparation, CompactionSettings, SessionEntry } from '../contracts/session'
import { loadBinding } from './binding'

export function normalizeContext({ messages, systemPrompt, tools }: Context): TranscriptContext {
  if (!systemPrompt && !tools?.length)
    return { messages }
  const initial: SystemMessage = { role: 'system', content: systemPrompt ?? '', timestamp: 0 }
  if (tools?.length)
    initial.toolsAdded = tools
  return { messages: [initial, ...messages] }
}

function text(content: SystemMessage['content']) {
  return typeof content === 'string'
    ? content
    : content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
}

export function getSystemMessageText(message: SystemMessage): string {
  return [text(message.content), ...Object.values(message.sections ?? {})].filter(Boolean).join('\n\n')
}

function mergeTools(tools: Map<string, Tool>, message: SystemMessage) {
  for (const item of message.toolsRemoved ?? [])
    tools.delete(item.name)
  for (const item of message.toolsAdded ?? [])
    tools.set(item.name, item)
}

export function getCurrentTools(messages: TranscriptMessages): Tool[] {
  const tools = new Map<string, Tool>()
  for (const message of messages) {
    if (message.role === 'system')
      mergeTools(tools, message as SystemMessage)
  }
  return Array.from(tools.values())
}

// Apply system section and tool changes together, without copying user messages.
export function getCurrentSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
  const paragraphs: string[] = []
  const sections = new Map<string, string>()
  const tools = new Map<string, Tool>()
  let initial: SystemMessage | undefined
  for (const item of messages) {
    if (item.role !== 'system')
      continue
    const message = item as SystemMessage
    initial ??= message
    const value = text(message.content)
    if (value)
      paragraphs.push(value)
    for (const [name, part] of Object.entries(message.sections ?? {})) {
      if (part === null)
        sections.delete(name)
      else
        sections.set(name, part)
    }
    mergeTools(tools, message)
  }
  if (!initial)
    return
  const result: SystemMessage = {
    role: 'system',
    content: paragraphs.join('\n\n'),
    timestamp: initial.timestamp ?? 0,
  }
  if (sections.size)
    result.sections = Object.fromEntries(sections)
  if (tools.size)
    result.toolsAdded = Array.from(tools.values())
  return result
}

export function resolveTranscript(context: TranscriptContext, supportsUpdates: boolean | undefined): TranscriptContext {
  if (supportsUpdates)
    return context
  const current = getCurrentSystemMessage(context.messages)
  if (!current)
    return context
  return { messages: [current, ...context.messages.filter(m => m.role !== 'system')] }
}

const levels: ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
  if (!model.reasoning)
    return ['off']
  return levels.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    return mapped === undefined ? level !== 'xhigh' && level !== 'max' : mapped !== null
  })
}

export function clampThinkingLevel<TApi extends Api>(model: Model<TApi>, requested: ModelThinkingLevel): ModelThinkingLevel {
  const supported = getSupportedThinkingLevels(model)
  const index = levels.indexOf(requested)
  return supported.find(item => levels.indexOf(item) >= index) ?? supported.at(-1) ?? 'off'
}

export function calculateCost({ cost }: AnyModel, usage: Usage): Usage['cost'] {
  const count = usage.input + usage.cacheWrite + usage.cacheRead
  const tier = cost.tiers?.reduce<typeof cost.tiers[number] | undefined>(
    (best, next) => next.inputTokensAbove < count && (!best || best.inputTokensAbove < next.inputTokensAbove)
      ? next
      : best,
    undefined,
  ) ?? cost
  const image = cost.imageOutput === undefined ? 0 : Math.min(usage.imageOutput ?? usage.output, usage.output)
  const long = usage.cacheWrite1h ?? 0
  const value = usage.cost
  value.input = tier.input / 1e6 * usage.input
  value.output = ((usage.output - image) * tier.output + (cost.imageOutput ?? 0) * image) / 1e6
  value.cacheRead = tier.cacheRead / 1e6 * usage.cacheRead
  value.cacheWrite = ((usage.cacheWrite - long) * tier.cacheWrite + 2 * long * tier.input) / 1e6
  value.total = value.input + value.output + value.cacheRead + value.cacheWrite
  value.totalFromProvider = false
  return value
}

export function convertToLlm(messages: AgentMessage[]): Message[] {
  return JSON.parse(loadBinding().convertHistory(JSON.stringify(messages)))
}

export function estimateTokens(message: AgentMessage): number {
  return loadBinding().estimateTokens(JSON.stringify(message))
}

export function prepareCompaction(
  entries: SessionEntry[],
  settings: CompactionSettings,
) {
  const raw = loadBinding().prepareSummary(JSON.stringify(entries), JSON.stringify(settings))
  return raw ? JSON.parse(raw) as CompactionPreparation : undefined
}
