import type { CallToolResult } from '@modelcontextprotocol/client'
import type { ImageContent, JsonObject, TextContent } from '../../agent/contracts/ai'
import type { SessionToolResultWriter, ToolResultReference } from '../../toolResults/SessionToolResults'
import { Buffer } from 'node:buffer'
import { readTextMaterialPage } from '../../../../shared/conversation/textMaterialRead'
import { toolResultNotice } from '../../toolResults/SessionToolResults'
import { McpClientError } from './mcpErrors'

export type McpResultWriter = (bytes: Uint8Array, mimeType: string, signal?: AbortSignal) => Promise<{ artifactId: string, path: string }>
export type McpResultReference = ToolResultReference & { contentIndex?: number }

const MAX_RESULT_BYTES = 32 * 1024 * 1024
const MAX_INLINE_TEXT = 64 * 1024
const MAX_INLINE_IMAGE = 4 * 1024 * 1024

export async function normalizeMcpResult(result: CallToolResult, write?: McpResultWriter, signal?: AbortSignal, includeImages = true, sessionWriter?: SessionToolResultWriter | null) {
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES || (result.content?.length ?? 0) > 128)
    throw new McpClientError('MCP_RESULT_TOO_LARGE')
  const content: Array<TextContent | ImageContent> = []
  const artifactIds: string[] = []
  const text: string[] = []
  const references: McpResultReference[] = []
  let imageBytes = 0
  const save = async (data: Uint8Array | string, mimeType: string, contentIndex?: number) => {
    signal?.throwIfAborted()
    try {
      if (sessionWriter) {
        const reference = typeof data === 'string' ? sessionWriter.saveText(data) : sessionWriter.saveBytes(data, mimeType)
        if (reference)
          references.push(contentIndex === undefined ? reference : { ...reference, contentIndex })
        return reference
      }
      if (!write)
        return null
      const saved = await write(typeof data === 'string' ? Buffer.from(data) : data, mimeType, signal)
      artifactIds.push(saved.artifactId)
      return saved
    }
    catch {
      signal?.throwIfAborted()
      return null
    }
  }
  for (const [index, block] of (result.content ?? []).entries()) {
    signal?.throwIfAborted()
    if (block.type === 'text') {
      text.push(block.text)
    }
    else if (block.type === 'resource_link') {
      text.push(JSON.stringify({ type: block.type, name: block.name, uri: block.uri, mimeType: block.mimeType, description: block.description }))
    }
    else if (block.type === 'resource') {
      const resource = block.resource
      text.push(`Resource: ${resource.uri}`)
      if ('text' in resource) {
        text.push(resource.text)
      }
      else {
        const saved = await save(Buffer.from(resource.blob, 'base64'), resource.mimeType ?? 'application/octet-stream', index)
        if (!saved || 'artifactId' in saved)
          text.push(saved ? JSON.stringify(saved) : '[Binary resource retained in the complete tool result; no file saved.]')
      }
    }
    else if (block.type === 'image' || block.type === 'audio') {
      const bytes = Buffer.from(block.data, 'base64')
      const saved = await save(bytes, block.mimeType, index)
      if (saved && 'artifactId' in saved)
        text.push(JSON.stringify(saved))
      if (includeImages && block.type === 'image' && /^image\/(?:png|jpeg|webp|gif)$/.test(block.mimeType) && imageBytes + bytes.length <= MAX_INLINE_IMAGE) {
        imageBytes += bytes.length
        content.push({ type: 'image', data: block.data, mimeType: block.mimeType })
      }
      else if (!saved) {
        text.push(`[${block.type} retained in the complete tool result; no file saved.]`)
      }
    }
  }
  if (result.structuredContent !== undefined)
    text.push(JSON.stringify({ structuredContent: result.structuredContent }))
  const joined = text.filter(Boolean).join('\n') || (references.length ? '' : 'MCP tool completed without text output')
  const notice = () => references.length ? toolResultNotice(references) : ''
  let output = joined
  if (Buffer.byteLength(joined) + Buffer.byteLength(notice()) + (references.length ? 1 : 0) > MAX_INLINE_TEXT) {
    const saved = await save(joined, 'text/plain')
    const previewBytes = Math.min(MAX_INLINE_TEXT / 2, MAX_INLINE_TEXT - Buffer.byteLength(notice()) - 256)
    const page = readTextMaterialPage(joined, { limit: MAX_INLINE_TEXT / 2, maxBytes: previewBytes })
    const continuation = saved && 'resultId' in saved
      ? `resultId: ${saved.resultId}, nextOffset: ${page.nextOffset}`
      : saved ? `complete result: ${JSON.stringify(saved)}` : 'no file saved. The full result is only available in the original structured response.'
    output = `${page.text}\n[Preview; ${continuation}]`
  }
  if (references.length)
    output = [output, notice()].filter(Boolean).join('\n')
  content.unshift({ type: 'text', text: output })
  const structuredContent = {
    content: result.content,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
    ...(references.length ? { toolResults: references } : {}),
  }
  return { content, structuredContent: JSON.parse(JSON.stringify(structuredContent)) as JsonObject, artifactIds, isError: result.isError === true, ...references.length ? { toolResults: references } : {} }
}
