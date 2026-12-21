import type { AssistantMessage, ImageContent, TextContent, Usage } from '@earendil-works/pi-ai'
import type { AgentToolResult, ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { BuddyDocumentMimeType } from '../../../../shared/conversation/attachmentFormats'
import type { CodemodeMode, CodemodeTextModel } from '../../../../shared/runtime/runtimePreferences'
import type { AttachmentFileInput } from '../../attachments/AttachmentDocumentReference'
import type { LocalMediaAccess } from '../../attachments/localMedia'
import type { InputModel } from '../../providers/modelCapabilities'
import type { ProviderExecutionModelResolver } from '../../providers/ProviderExecutionModelResolver'
import type { UsageService } from '../../usage/UsageService'
import type { BuddyCapability } from './BuddyCapability'
import type { BuddyExtensionRunContextStore } from './BuddyExtensionRunContext'
import type { CodemodeModelLimiter } from './codemodeModelLimiter'
import { randomUUID } from 'node:crypto'
import { Type } from 'typebox'
import { isDocumentMimeType } from '../../../../shared/conversation/attachmentFormats'
import { DEFAULT_CODEMODE_MODEL_CONCURRENCY } from '../../../../shared/runtime/runtimePreferences'
import { resolveLocalMedia } from '../../attachments/localMedia'
import { applyDocumentInputPayload } from '../../providers/documentInputPayload'
import { supportsModelFileInput } from '../../providers/modelCapabilities'
import { classifyMediaPaths, mediaPathsSchema } from './codemodeMedia'
import { createCodemodeModelLimiter } from './codemodeModelLimiter'

export const CODEMODE_TEXT_EXTENSION = 'lexora-codemode-text'
export const CODEMODE_TEXT_TOOL_NAME = 'lexora_generate_text'

const UNAVAILABLE_MESSAGE = 'CodeMode text generation is not available.'
const EMPTY_PROMPT_MESSAGE = 'prompt must not be empty.'
const IMAGE_UNSUPPORTED_MESSAGE = 'Selected text model does not support image input.'
const FILE_UNSUPPORTED_MESSAGE = 'Selected text model does not support this file input.'
const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const imageSchema = Type.Object({
  type: Type.Literal('image'),
  data: Type.String({ minLength: 1 }),
  mimeType: Type.Union([
    Type.Literal('image/png'),
    Type.Literal('image/jpeg'),
    Type.Literal('image/webp'),
    Type.Literal('image/gif'),
  ]),
}, { additionalProperties: false })

const fileSchema = Type.Object({
  name: Type.String({ minLength: 1 }),
  data: Type.String({ minLength: 1 }),
  mimeType: Type.Union([
    Type.Literal('application/pdf'),
    Type.Literal('audio/wav'),
    Type.Literal('audio/mpeg'),
    Type.Literal('audio/mp4'),
    Type.Literal('video/mp4'),
    Type.Literal('video/webm'),
  ]),
}, { additionalProperties: false })

const generateTextParameters = Type.Object({
  prompt: Type.String({ minLength: 1, description: 'Input prompt text for single-shot generation.' }),
  system: Type.Optional(Type.String({ description: 'Optional system instructions.' })),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1, description: 'Optional output token limit.' })),
  imagePaths: mediaPathsSchema('images'),
  filePaths: mediaPathsSchema('files'),
  images: Type.Optional(Type.Array(imageSchema, { maxItems: 8, description: 'Images to include. Allowed only when the selected chat model supports image input.' })),
  files: Type.Optional(Type.Array(fileSchema, { maxItems: 8, description: 'PDF, audio, or video files. Each file is allowed only when the selected chat model supports that input.' })),
  model: Type.Optional(Type.Object({
    providerId: Type.String({ minLength: 1 }),
    modelId: Type.String({ minLength: 1 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false })

const outputSchema = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  text: Type.String(),
  usage: Type.Optional(Type.Unknown()),
  stopReason: Type.Union([
    Type.Literal('stop'),
    Type.Literal('length'),
    Type.Literal('error'),
    Type.Literal('aborted'),
  ]),
  errorMessage: Type.Optional(Type.String()),
}, { additionalProperties: false })

export interface CodemodeTextCapabilityOptions {
  getCodemodeMode: () => CodemodeMode
  getConfiguredModel: () => CodemodeTextModel
  textModels: Pick<ProviderExecutionModelResolver, 'isChatModelAvailable' | 'resolveSession'>
  usage?: Pick<UsageService, 'record'>
  runContext: BuddyExtensionRunContextStore
  mediaAccess?: LocalMediaAccess
  limiter?: CodemodeModelLimiter
  maxConcurrency?: number
}

interface GenerateTextArgs {
  prompt: string
  system?: string
  maxTokens?: number
  imagePaths?: string[]
  filePaths?: string[]
  images?: ImageContent[]
  files?: AttachmentFileInput[]
  model?: { providerId: string, modelId: string }
}

interface TextToolPayload {
  provider: string
  model: string
  text: string
  usage?: Usage
  stopReason: 'stop' | 'length' | 'error' | 'aborted'
  errorMessage?: string
}

type TextToolResult = AgentToolResult<TextToolPayload>

export function createCodemodeTextCapability(options: CodemodeTextCapabilityOptions): BuddyCapability {
  const limit = options.maxConcurrency ?? DEFAULT_CODEMODE_MODEL_CONCURRENCY
  const limiter = options.limiter ?? createCodemodeModelLimiter(() => limit)
  const isAvailable = () => {
    if (options.getCodemodeMode() === 'off')
      return false
    const configured = options.getConfiguredModel()
    return configured !== null && options.textModels.isChatModelAvailable(configured)
  }
  const execute = async (toolCallId: string, parameters: GenerateTextArgs, signal?: AbortSignal): Promise<TextToolResult> => {
    const configured = options.getConfiguredModel()
    if (!isAvailable() || !configured) {
      return errorResult(configured?.providerId ?? '', configured?.modelId ?? '', UNAVAILABLE_MESSAGE)
    }
    const selection = parameters.model ?? configured
    const invalid = invalidPrompt(parameters.prompt)
    if (invalid)
      return errorResult(selection.providerId, selection.modelId, invalid)
    if (signal?.aborted)
      return abortedResult(selection.providerId, selection.modelId, signal)
    let provider = selection.providerId
    let model = selection.modelId
    let acquired = false
    try {
      await limiter.acquire(signal)
      acquired = true
      if (signal?.aborted)
        return abortedResult(provider, model, signal)
      const currentConfigured = options.getConfiguredModel()
      if (
        options.getCodemodeMode() === 'off'
        || !currentConfigured
        || !options.textModels.isChatModelAvailable(currentConfigured)
      ) {
        return errorResult(provider, model, UNAVAILABLE_MESSAGE)
      }
      const target = parameters.model ?? currentConfigured
      provider = target.providerId
      model = target.modelId
      const resolved = await options.textModels.resolveSession({
        providerId: target.providerId,
        modelId: target.modelId,
        contextWindow: null,
        maxTokens: null,
      })
      provider = resolved.model.provider
      model = resolved.model.id
      if (signal?.aborted)
        return abortedResult(provider, model, signal)
      if ((parameters.images?.length ?? 0) + (parameters.imagePaths?.length ?? 0) > 8 || (parameters.files?.length ?? 0) + (parameters.filePaths?.length ?? 0) > 8)
        return errorResult(provider, model, 'At most 8 images and 8 files are allowed including local paths.')
      if (parameters.imagePaths?.length && !resolved.model.input?.includes('image'))
        return errorResult(provider, model, IMAGE_UNSUPPORTED_MESSAGE)
      const local = await resolveLocalMedia(options.mediaAccess, toolCallId, parameters, signal)
      const images = [...parameters.images ?? [], ...local.images]
      const files = [...parameters.files ?? [], ...local.files]
      const unsupported = unsupportedMedia(resolved.model, images, files)
      if (unsupported)
        return errorResult(provider, model, unsupported)
      const message = userMessage(parameters.prompt, images, files)
      // Reasoning is omitted so single-shot generation stays on the non-thinking default.
      const result = await resolved.runtime.completeSimple(resolved.model, {
        ...(parameters.system !== undefined ? { systemPrompt: parameters.system } : {}),
        messages: [{ role: 'user', content: message.content, timestamp: Date.now() }],
      }, {
        signal,
        ...(parameters.maxTokens !== undefined ? { maxTokens: parameters.maxTokens } : {}),
        ...(message.documents.size ? { onPayload: (payload, target) => applyDocumentInputPayload(payload, target, message.documents) } : {}),
        cacheRetention: 'none',
      })
      await recordUsage(options, toolCallId, result)
      return toolResult(payloadFromResult(result))
    }
    catch (error) {
      if (isAbort(error, signal))
        return abortedResult(provider, model, signal)
      return errorResult(provider, model, error instanceof Error ? error.message : String(error))
    }
    finally {
      if (acquired)
        limiter.release()
    }
  }
  const definition = () => ({
    name: CODEMODE_TEXT_TOOL_NAME,
    label: 'Generate text',
    description: 'Generate text for one prompt with the configured CodeMode text model. Accepts an optional system prompt, an optional output token limit, optional images and PDF, audio, or video files when the selected chat model supports that input, and an optional enabled chat model override. Media the model cannot accept is rejected. Reasoning is not requested. Use imagePaths and filePaths (PDF, WAV, MP3, M4A, MP4, WebM) for local files; the host sends their contents to the selected model. The call returns structured text and does not throw when generation fails.',
    exposure: isAvailable() ? 'codemode' as const : 'hidden' as const,
    parameters: generateTextParameters,
    outputSchema,
    execute,
  })
  return {
    extension: {
      name: CODEMODE_TEXT_EXTENSION,
      factory(pi: ExtensionAPI) {
        const publish = () => pi.registerTool(definition())
        publish()
        pi.on('session_start', () => {
          publish()
        })
        pi.on('before_agent_start', () => {
          publish()
        })
      },
    },
    classify: event => event.toolName === CODEMODE_TEXT_TOOL_NAME ? classifyMediaPaths(event.input) : null,
    disclosure: [{
      source: { kind: 'builtin', id: 'codemode-text', title: 'CodeMode text generation' },
      exposure: 'codemode',
      keywords: 'generate text prompt complete llm codemode',
      tools: [{ name: CODEMODE_TEXT_TOOL_NAME }],
      available: () => isAvailable(),
    }],
  }
}

function invalidPrompt(prompt: unknown): string | null {
  if (typeof prompt !== 'string' || prompt.trim().length === 0)
    return EMPTY_PROMPT_MESSAGE
  return null
}

function unsupportedMedia(model: InputModel, images: readonly ImageContent[], files: readonly AttachmentFileInput[]): string | null {
  if (images.some(image => !IMAGE_MIME_TYPES.includes(image.mimeType as typeof IMAGE_MIME_TYPES[number])))
    return IMAGE_UNSUPPORTED_MESSAGE
  if (images.length && !model.input?.includes('image'))
    return IMAGE_UNSUPPORTED_MESSAGE
  if (files.some(file => !isDocumentMimeType(file.mimeType) || !supportsModelFileInput(model, file.mimeType)))
    return FILE_UNSUPPORTED_MESSAGE
  return null
}

function userMessage(prompt: string, images: readonly ImageContent[], files: readonly AttachmentFileInput[]): {
  content: string | Array<TextContent | ImageContent>
  documents: Map<string, AttachmentFileInput>
} {
  if (!images.length && !files.length)
    return { content: prompt, documents: new Map() }
  const documents = new Map<string, AttachmentFileInput>()
  const content: Array<TextContent | ImageContent> = [
    { type: 'text', text: prompt },
    ...images.map(image => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType })),
  ]
  for (const file of files) {
    const token = `buddy-file:${randomUUID()}`
    documents.set(token, { name: file.name, data: file.data, mimeType: file.mimeType as BuddyDocumentMimeType })
    content.push({ type: 'text', text: token })
  }
  return { content, documents }
}

function knownStopReason(reason: AssistantMessage['stopReason']): reason is TextToolPayload['stopReason'] {
  return reason === 'stop' || reason === 'length' || reason === 'error' || reason === 'aborted'
}

function textOf(result: AssistantMessage): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function payloadFromResult(result: AssistantMessage): TextToolPayload {
  return {
    provider: result.provider,
    model: result.model,
    text: textOf(result),
    ...(result.usage ? { usage: result.usage } : {}),
    ...stopPayload(result),
  }
}

function stopPayload(result: AssistantMessage): Pick<TextToolPayload, 'stopReason' | 'errorMessage'> {
  if (knownStopReason(result.stopReason)) {
    return {
      stopReason: result.stopReason,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    }
  }
  return {
    stopReason: 'error',
    errorMessage: result.errorMessage
      ? `${result.errorMessage} (unsupported stop reason "${result.stopReason}")`
      : `Model stopped for unsupported reason "${result.stopReason}".`,
  }
}

function abortedResult(provider: string, model: string, signal?: AbortSignal): TextToolResult {
  const reason = signal?.reason
  const errorMessage = reason instanceof Error ? reason.message : 'The operation was aborted.'
  return toolResult({ provider, model, text: '', stopReason: 'aborted', errorMessage })
}

function errorResult(provider: string, model: string, errorMessage: string): TextToolResult {
  return toolResult({ provider, model, text: '', stopReason: 'error', errorMessage })
}

function toolResult(payload: TextToolPayload): TextToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
    structuredContent: payload as unknown as NonNullable<TextToolResult['structuredContent']>,
  }
}

async function recordUsage(options: CodemodeTextCapabilityOptions, toolCallId: string, result: AssistantMessage): Promise<void> {
  const runId = options.runContext.current?.runId
  if (!result.usage || !options.usage || !runId)
    return
  try {
    await options.usage.record({
      createdAt: new Date().toISOString(),
      model: result.model,
      provider: result.provider,
      sourceEntryId: `codemode:text:${toolCallId}`,
      usage: result.usage,
      purpose: 'tool',
      runId,
    })
  }
  catch {
    // Usage accounting must not fail the generation the script already received.
  }
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}
