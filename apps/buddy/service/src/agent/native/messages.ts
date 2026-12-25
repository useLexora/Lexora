import type { ModelThinkingLevel, SystemMessage, Tool, TranscriptContext } from '@earendil-works/pi-ai'
import { loadBinding } from './binding'

type Api = typeof import('@earendil-works/pi-ai')
type Agent = typeof import('@earendil-works/pi-coding-agent')

export const normalizeContext: Api['normalizeContext'] = ({ messages, systemPrompt, tools }) => {
  if (!systemPrompt && !tools?.length)
    return { messages } as TranscriptContext
  const initial: SystemMessage = { role: 'system', content: systemPrompt ?? '', timestamp: 0 }
  if (tools?.length)
    initial.toolsAdded = tools
  return { messages: [initial, ...messages] } as TranscriptContext
}

function text(content: SystemMessage['content']) {
  return typeof content === 'string'
    ? content
    : content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
}

export const getSystemMessageText: Api['getSystemMessageText'] = message =>
  [text(message.content), ...Object.values(message.sections ?? {})].filter(Boolean).join('\n\n')

function mergeTools(tools: Map<string, Tool>, message: SystemMessage) {
  for (const item of message.toolsRemoved ?? [])
    tools.delete(item.name)
  for (const item of message.toolsAdded ?? [])
    tools.set(item.name, item)
}

export const getCurrentTools: Api['getCurrentTools'] = (messages) => {
  const tools = new Map<string, Tool>()
  for (const message of messages) {
    if (message.role === 'system')
      mergeTools(tools, message as SystemMessage)
  }
  return Array.from(tools.values())
}

// Apply system section and tool changes together, without copying user messages.
export const getCurrentSystemMessage: Api['getCurrentSystemMessage'] = (messages) => {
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

export const resolveTranscript: Api['resolveTranscript'] = (context, supportsUpdates) => {
  if (supportsUpdates)
    return context
  const current = getCurrentSystemMessage(context.messages)
  if (!current)
    return context
  return { messages: [current, ...context.messages.filter(m => m.role !== 'system')] } as TranscriptContext
}

const levels: ModelThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export const getSupportedThinkingLevels: Api['getSupportedThinkingLevels'] = (model) => {
  if (!model.reasoning)
    return ['off']
  return levels.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    return mapped === undefined ? level !== 'xhigh' && level !== 'max' : mapped !== null
  })
}

export const clampThinkingLevel: Api['clampThinkingLevel'] = (model, requested) => {
  const supported = getSupportedThinkingLevels(model)
  const index = levels.indexOf(requested)
  return supported.find(item => levels.indexOf(item) >= index) ?? supported.at(-1) ?? 'off'
}

export const calculateCost: Api['calculateCost'] = ({ cost }, usage) => {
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

export const convertToLlm: Agent['convertToLlm'] = messages =>
  JSON.parse(loadBinding().convertHistory(JSON.stringify(messages)))

export const estimateTokens: Agent['estimateTokens'] = message =>
  loadBinding().estimateTokens(JSON.stringify(message))

export function prepareCompaction(
  entries: Parameters<Agent['prepareCompaction']>[0],
  settings: Parameters<Agent['prepareCompaction']>[1],
) {
  const raw = loadBinding().prepareSummary(JSON.stringify(entries), JSON.stringify(settings))
  return raw ? JSON.parse(raw) as NonNullable<ReturnType<Agent['prepareCompaction']>> : undefined
}
