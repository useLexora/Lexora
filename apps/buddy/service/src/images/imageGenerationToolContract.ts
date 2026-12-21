import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'
import type { ImageGenerationErrorDiagnostic, ImageGenerationOutcome, ImageGenerationRetainedOutput, ImageRequestRef } from '../../../shared/images/imageGeneration'
import type { BuddyToolPresentation, ImageToolSource } from '../../../shared/runs/runEventPresentation'
import type { BuddyRunOutputPayload } from '../../../shared/runs/runOutput'
import type { BuddyToolClassificationResult } from '../approvals/toolClassification'
import type { CreateBuddyToolPresentationInput } from '../events/toolPresentationSupport'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '../../../shared/conversation/attachmentPolicy'
import { imageGenerationFailureSchema, imageGenerationRetainedOutputSchema, imageRequestRefSchema, readImageDiagnostic } from '../../../shared/images/imageGeneration'
import { imageSourceSchema } from '../../../shared/images/imagePreferences'
import { createToolClassificationFailure } from '../approvals/toolClassification'
import {
  readOptionalString,
  readRecord,
} from '../events/toolPresentationSupport'
import { createImageGenerationParameters, isImageGenerationToolInput } from './imageGenerationToolParameters'
import { imageFilePaths, parseImageSource } from './imageSources'
import { IMAGE_TOOLS } from './imageToolGroup'

export const IMAGE_GENERATION_TOOL_NAME = IMAGE_TOOLS.generate.name

export interface ImageGenerationToolDetails {
  artifactIds: string[]
  code?: string
  diagnostic?: ImageGenerationErrorDiagnostic
  outputs?: Array<{ artifactId: string, path: string, mimeType: string }>
  retainedOutputs?: ImageGenerationRetainedOutput[]
  outcome?: ImageGenerationOutcome
  request?: ImageRequestRef
  responseId: string | null
  source?: Extract<BuddyToolPresentation, { card: 'image' }>['source']
}

export function classifyImageGenerationTool(
  event: Pick<ToolCallEvent, 'input' | 'toolName'>,
  schema: TSchema = createImageGenerationParameters(),
): BuddyToolClassificationResult | null {
  if (event.toolName !== IMAGE_GENERATION_TOOL_NAME)
    return null
  if (!isImageGenerationToolInput(schema, event.input))
    return createToolClassificationFailure('VALIDATION_FAILED')
  const readPaths = imageFilePaths(event.input.images ?? [])
  return {
    access: 'write',
    ...(readPaths.length ? { readPaths } : {}),
    paths: [{ mode: 'create', path: event.input.outputPath.trim() }],
  }
}

export function createImageGenerationRunOutput(
  input: Pick<
    CreateBuddyToolPresentationInput,
    'isError' | 'result' | 'toolName'
  > & { toolCallId: string },
): BuddyRunOutputPayload | null {
  if (input.isError || input.toolName !== IMAGE_GENERATION_TOOL_NAME)
    return null
  const artifactIds = readImageGenerationToolDetails(input.result)?.artifactIds ?? []
  return artifactIds.length > 0
    ? {
        artifactIds,
        sourceToolCallId: input.toolCallId,
        sourceToolName: input.toolName,
      }
    : null
}

export function createImageGenerationToolPresentation(
  input: CreateBuddyToolPresentationInput,
): Extract<BuddyToolPresentation, { card: 'image' }> | null {
  if (input.toolName !== IMAGE_GENERATION_TOOL_NAME)
    return null
  const arguments_ = readRecord(input.arguments)
  const details = readImageGenerationToolDetails(input.result)
  const failure = imageGenerationFailureSchema.safeParse({ code: details?.code, outcome: details?.outcome, diagnostic: details?.diagnostic ?? null })
  return {
    artifactIds: details?.artifactIds ?? [],
    ...(failure.success ? { failure: failure.data } : {}),
    ...(details?.request ? { request: details.request } : {}),
    card: 'image',
    description: readOptionalString(arguments_, 'description'),
    generatedCount: details?.artifactIds.length ?? null,
    ...(details?.source ? { source: details.source } : {}),
    prompt: readOptionalString(arguments_, 'prompt'),
    reference: readImageReference(arguments_),
    status: input.result === undefined
      ? 'running'
      : input.isError
        ? details?.code === 'IMAGE_GENERATION_BLOCKED' ? 'blocked' : details?.outcome ?? 'failed'
        : 'completed',
  }
}

export function readImageGenerationToolDetails(value: unknown): ImageGenerationToolDetails | null {
  const result = readRecord(value)
  const details = readRecord(result?.details)
  if (!details)
    return null
  const artifactIds = Array.isArray(details.artifactIds)
    ? [...new Set(details.artifactIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256,
      ))].slice(0, BUDDY_ATTACHMENT_COUNT_LIMIT)
    : []
  const diagnostic = readImageDiagnostic(details.diagnostic)
  const request = imageRequestRefSchema.safeParse(details.request)
  const source = imageSourceSchema.safeParse(details.source)
  const retainedOutputs = imageGenerationRetainedOutputSchema.array().safeParse(details.retainedOutputs)
  return {
    artifactIds,
    ...(['failed', 'unknown', 'partial'].includes(details.outcome as string) ? { outcome: details.outcome as ImageGenerationOutcome } : {}),
    ...(request.success ? { request: request.data } : {}),
    ...(typeof details.code === 'string' && details.code ? { code: details.code } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(source.success ? { source: source.data } : {}),
    ...(retainedOutputs.success ? { retainedOutputs: retainedOutputs.data } : {}),
    responseId: typeof details.responseId === 'string' && details.responseId
      ? details.responseId
      : null,
  }
}

function readImageReference(
  arguments_: Record<string, unknown> | null,
): Extract<BuddyToolPresentation, { card: 'image' }>['reference'] {
  if (Array.isArray(arguments_?.images)) {
    const sources: ImageToolSource[] = []
    for (const value of arguments_.images.slice(0, 4)) {
      const source = typeof value === 'string' && parseImageSource(value)
      if (!source || source.kind === 'inspection')
        return null
      if (source.kind === 'file')
        sources.push({ kind: 'file', name: source.path.split(/[\\/]/).at(-1)!.slice(0, 256) || '…' })
      else
        sources.push(source)
    }
    return sources.length ? { mode: 'sources', sources } : null
  }
  if (!Array.isArray(arguments_?.referenceIds))
    return null
  const resourceIds = [...new Set(arguments_.referenceIds.filter(
    (value): value is string => typeof value === 'string' && Boolean(value),
  ))].slice(0, 4)
  return resourceIds.length > 0
    ? { mode: 'resources', resourceIds }
    : null
}
