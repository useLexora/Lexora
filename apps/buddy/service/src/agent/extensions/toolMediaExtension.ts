import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { ImageBlobStore } from '../../attachments/ImageBlobStore'
import type { ToolMediaReferenceMessage } from '../context/ToolMediaReference'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import { readToolMediaReference } from '../context/ToolMediaReference'

export function createToolMediaExtension(store: ImageBlobStore): BuddyInProcessExtension {
  return {
    name: 'lexora-tool-media',
    factory(pi) {
      pi.on('message_end', async ({ message }) => {
        if (message.role !== 'toolResult' || readToolMediaReference(message))
          return
        const images: ToolMediaReferenceMessage['buddyToolMedia']['images'] = []
        const content = []
        for (const [contentIndex, block] of message.content.entries()) {
          if (block.type !== 'image' || !block.data) {
            content.push(block)
            continue
          }
          images.push({ ...await store.put(block.data), contentIndex, mimeType: block.mimeType })
          content.push({ ...block, data: '' })
        }
        if (images.length) {
          content.push({ type: 'text' as const, text: `Inspection-only image handles (in order): ${images.map(image => `image:${image.sha256}`).join(', ')}. These handles work only with lexora_image_read, not with lexora_image_generate. For generation use the original paths, attachment:<id> or artifact:<id> from lexora_image_list.` })
          return { message: { ...message, content, buddyToolMedia: { version: 1, images } } satisfies ToolMediaReferenceMessage }
        }
      })
    },
  }
}

// Only the request projection can identify a previous run. Never trust a persisted flag.
const historicalMedia = Symbol('historical tool media')

export function projectHistoricalToolMedia(message: AgentSession['messages'][number]) {
  return message.role === 'toolResult' && 'buddyToolMedia' in message
    ? Object.defineProperty({ ...message }, historicalMedia, { value: true })
    : message
}

export async function materializeToolMedia(messages: readonly AgentSession['messages'][number][], store: ImageBlobStore): Promise<AgentSession['messages']> {
  const result: AgentSession['messages'] = []
  for (const message of messages) {
    const reference = readToolMediaReference(message)
    if (!reference || message.role !== 'toolResult') {
      result.push(message)
      continue
    }
    const content = [...message.content]
    for (const image of reference.images) {
      const block = content[image.contentIndex]
      if (!block)
        throw new Error('RESOURCE_MATERIALIZATION_FAILED')
      if (block.type !== 'image')
        continue
      if (block.data || block.mimeType !== image.mimeType)
        throw new Error('RESOURCE_MATERIALIZATION_FAILED')
      try {
        const bytes = await store.read({ sha256: image.sha256, sizeBytes: image.sizeBytes })
        content[image.contentIndex] = { ...block, data: bytes.toString('base64') }
      }
      catch (error) {
        if (!(historicalMedia in message) || (error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new Error('RESOURCE_MATERIALIZATION_FAILED')
        content[image.contentIndex] = { type: 'text', text: `[Historical tool image unavailable: image:${image.sha256}. Its saved bytes are missing. Do not infer visual details.]` }
      }
    }
    if (content.some(block => block.type === 'image' && !block.data))
      throw new Error('RESOURCE_MATERIALIZATION_FAILED')
    result.push({ ...message, content })
  }
  return result
}
