import type { AssistantMessage, AssistantMessageEvent, ToolCall } from '../agent/contracts/ai'
import { ToolCallArgumentsStream } from '../agent/native/stream'

// Mirrors lexora_agent_core::ProviderEvent. The terminal result arrives once
// from collect_provider_message, outside the incremental event channel.
export type NativeProviderDelta
  = | { type: 'start', partial: AssistantMessage }
    | { type: 'metadata', key: string, value: unknown }
    | { type: 'block_meta', contentIndex: number, key: string, value: unknown }
    | { type: 'block_signature', contentIndex: number, signature: string }
    | { type: 'text_start' | 'thinking_start', contentIndex: number }
    | { type: 'toolcall_start', contentIndex: number, id: string, toolName: string }
    | { type: 'text_delta' | 'thinking_delta' | 'toolcall_delta', contentIndex: number, delta: string }
    | { type: 'text_end' | 'thinking_end', contentIndex: number, contentSignature?: string | null }
    | { type: 'text_final' | 'thinking_final', contentIndex: number, content: string, contentSignature?: string | null }
    | { type: 'toolcall_end', contentIndex: number, toolCall: ToolCall }

/**
 * The host protocol exposes one live partial. Keep only the incremental
 * argument previews needed by JS listeners. Rust validates the final calls.
 */
export class NativeProviderEvents {
  #partial?: AssistantMessage
  readonly #calls = new Map<number, ToolCallArgumentsStream>()

  get partial() {
    return this.#partial
  }

  apply(event: NativeProviderDelta): AssistantMessageEvent | undefined {
    if (event.type === 'start') {
      this.#partial = event.partial
      return event
    }
    const partial = this.#partial
    if (!partial)
      throw new Error('Provider sent an update before stream start')
    if (event.type === 'metadata') {
      Object.defineProperty(partial, event.key, { value: event.value, enumerable: true, configurable: true, writable: true })
      return
    }
    const { type, contentIndex } = event
    const block = partial.content[contentIndex]
    switch (event.type) {
      case 'block_meta':
        if (block)
          Object.defineProperty(block, event.key, { value: event.value, enumerable: true, configurable: true, writable: true })
        return
      case 'block_signature':
        if (block?.type === 'text')
          block.textSignature = event.signature
        else if (block?.type === 'thinking')
          block.thinkingSignature = event.signature
        else if (block?.type === 'toolCall')
          block.thoughtSignature = event.signature
        return
      case 'text_start':
        partial.content[contentIndex] = { type: 'text', text: '' }
        return { type: event.type, contentIndex, partial }
      case 'thinking_start':
        partial.content[contentIndex] = { type: 'thinking', thinking: '' }
        return { type: event.type, contentIndex, partial }
      case 'toolcall_start':
        this.#calls.set(contentIndex, new ToolCallArgumentsStream())
        partial.content[contentIndex] = { type: 'toolCall', id: event.id, name: event.toolName, arguments: {} }
        return { type: event.type, contentIndex, partial }
      case 'text_delta':
      case 'thinking_delta':
      case 'toolcall_delta':
        if (type === 'text_delta' && block?.type === 'text')
          block.text += event.delta
        else if (type === 'thinking_delta' && block?.type === 'thinking')
          block.thinking += event.delta
        else if (type === 'toolcall_delta' && block?.type === 'toolCall')
          block.arguments = this.#calls.get(contentIndex)!.append(event.delta)
        else
          break
        return { type: event.type, contentIndex, delta: event.delta, partial }
      case 'text_end':
      case 'text_final':
        if (block?.type !== 'text')
          break
        if (event.type === 'text_final')
          block.text = event.content
        if (event.contentSignature != null)
          block.textSignature = event.contentSignature
        return { type: 'text_end', contentIndex, content: block.text, partial }
      case 'thinking_end':
      case 'thinking_final':
        if (block?.type !== 'thinking')
          break
        if (event.type === 'thinking_final')
          block.thinking = event.content
        if (event.contentSignature != null)
          block.thinkingSignature = event.contentSignature
        return { type: 'thinking_end', contentIndex, content: block.thinking, partial }
      case 'toolcall_end':
        if (block?.type !== 'toolCall')
          break
        this.#calls.delete(contentIndex)
        Object.assign(block, event.toolCall)
        return { type: event.type, contentIndex, toolCall: block, partial }
    }
    throw new Error(`Unexpected ${type} for block ${contentIndex}`)
  }
}
