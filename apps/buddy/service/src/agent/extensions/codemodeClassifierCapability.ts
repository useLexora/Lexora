import type { ClassifierContext, ClassifierResult, Usage } from '@earendil-works/pi-ai'
import type { AgentToolResult, ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { CodemodeClassifierModel, CodemodeMode } from '../../../../shared/runtime/runtimePreferences'
import type { LocalMediaAccess } from '../../attachments/localMedia'
import type { ProviderExecutionModelResolver } from '../../providers/ProviderExecutionModelResolver'
import type { UsageService } from '../../usage/UsageService'
import type { BuddyCapability } from './BuddyCapability'
import type { BuddyExtensionRunContextStore } from './BuddyExtensionRunContext'
import type { CodemodeModelLimiter } from './codemodeModelLimiter'
import { Type } from 'typebox'
import { DEFAULT_CODEMODE_MODEL_CONCURRENCY } from '../../../../shared/runtime/runtimePreferences'
import { resolveLocalMedia } from '../../attachments/localMedia'
import { classifyMediaPaths, mediaPathsSchema } from './codemodeMedia'
import { createCodemodeModelLimiter } from './codemodeModelLimiter'

export const CODEMODE_CLASSIFIER_EXTENSION = 'lexora-codemode-classifier'
export const CODEMODE_CLASSIFIER_TOOL_NAME = 'lexora_classify'

const UNAVAILABLE_MESSAGE = 'CodeMode classification is not available.'
const IMAGE_UNSUPPORTED_MESSAGE = 'Selected classifier model does not support image input.'

const choiceQuestionSchema = Type.Object({
  type: Type.Literal('choice'),
  instructions: Type.String(),
  criteria: Type.Record(Type.String(), Type.String()),
}, { additionalProperties: false })

const scoreQuestionSchema = Type.Object({
  type: Type.Literal('score'),
  instructions: Type.String(),
  criteria: Type.Array(Type.String(), { minItems: 2 }),
}, { additionalProperties: false })

const boolQuestionSchema = Type.Object({
  type: Type.Literal('bool'),
  instructions: Type.String(),
  criteria: Type.Object({
    true: Type.String(),
    false: Type.String(),
  }, { additionalProperties: false }),
}, { additionalProperties: false })

const classifyParameters = Type.Object({
  state: Type.Record(Type.String(), Type.Unknown(), { description: 'Structured data to classify.' }),
  questions: Type.Record(Type.String(), Type.Union([choiceQuestionSchema, scoreQuestionSchema, boolQuestionSchema]), { description: 'Questions keyed by ID.' }),
  imagePaths: mediaPathsSchema('images'),
  images: Type.Optional(Type.Array(Type.Object({
    type: Type.Literal('image'),
    data: Type.String({ minLength: 1 }),
    mimeType: Type.String({ minLength: 1 }),
  }, { additionalProperties: false }))),
  model: Type.Optional(Type.Object({
    providerId: Type.String({ minLength: 1 }),
    modelId: Type.String({ minLength: 1 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false })

const classifyOutputSchema = Type.Object({
  provider: Type.String(),
  model: Type.String(),
  answers: Type.Record(Type.String(), Type.Union([
    Type.Object({
      type: Type.Literal('choice'),
      choice: Type.String(),
      probabilities: Type.Record(Type.String(), Type.Number()),
      confidence: Type.Number(),
    }, { additionalProperties: false }),
    Type.Object({
      type: Type.Literal('score'),
      score: Type.Number(),
      confidence: Type.Number(),
    }, { additionalProperties: false }),
    Type.Object({
      type: Type.Literal('bool'),
      probability: Type.Number(),
    }, { additionalProperties: false }),
  ])),
  usage: Type.Optional(Type.Unknown()),
  responseId: Type.Optional(Type.String()),
  stopReason: Type.Union([Type.Literal('stop'), Type.Literal('error'), Type.Literal('aborted')]),
  errorMessage: Type.Optional(Type.String()),
}, { additionalProperties: false })

export interface CodemodeClassifierCapabilityOptions {
  getCodemodeMode: () => CodemodeMode
  getConfiguredModel: () => CodemodeClassifierModel
  classifiers: Pick<ProviderExecutionModelResolver, 'isClassifierModelAvailable' | 'resolveClassifierSession'>
  usage?: Pick<UsageService, 'record'>
  runContext: BuddyExtensionRunContextStore
  mediaAccess?: LocalMediaAccess
  limiter?: CodemodeModelLimiter
  maxConcurrency?: number
}

interface ClassifyArgs {
  state: Record<string, unknown>
  questions: Record<string, unknown>
  imagePaths?: string[]
  images?: Array<{ type: 'image', data: string, mimeType: string }>
  model?: { providerId: string, modelId: string }
}

interface ClassifierToolPayload {
  provider: string
  model: string
  answers: ClassifierResult['answers']
  usage?: Usage
  responseId?: string
  stopReason: ClassifierResult['stopReason']
  errorMessage?: string
}

type ClassifierToolResult = AgentToolResult<ClassifierToolPayload>

export function createCodemodeClassifierCapability(options: CodemodeClassifierCapabilityOptions): BuddyCapability {
  const limit = options.maxConcurrency ?? DEFAULT_CODEMODE_MODEL_CONCURRENCY
  const limiter = options.limiter ?? createCodemodeModelLimiter(() => limit)
  const isAvailable = () => {
    if (options.getCodemodeMode() === 'off')
      return false
    const configured = options.getConfiguredModel()
    return configured !== null && options.classifiers.isClassifierModelAvailable(configured)
  }
  const execute = async (toolCallId: string, parameters: ClassifyArgs, signal?: AbortSignal): Promise<ClassifierToolResult> => {
    const configured = options.getConfiguredModel()
    if (!isAvailable() || !configured) {
      return toolResult({
        provider: configured?.providerId ?? '',
        model: configured?.modelId ?? '',
        answers: {},
        stopReason: 'error',
        errorMessage: UNAVAILABLE_MESSAGE,
      })
    }
    const selection = parameters.model ?? configured
    const invalid = invalidRequest(parameters)
    if (invalid) {
      return toolResult({
        provider: selection.providerId,
        model: selection.modelId,
        answers: {},
        stopReason: 'error',
        errorMessage: invalid,
      })
    }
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
        || !options.classifiers.isClassifierModelAvailable(currentConfigured)
      ) {
        return toolResult({
          provider,
          model,
          answers: {},
          stopReason: 'error',
          errorMessage: UNAVAILABLE_MESSAGE,
        })
      }
      const target = parameters.model ?? currentConfigured
      provider = target.providerId
      model = target.modelId
      const resolved = await options.classifiers.resolveClassifierSession(target)
      provider = resolved.model.provider
      model = resolved.model.id
      if (signal?.aborted)
        return abortedResult(provider, model, signal)
      if ((parameters.images?.length || parameters.imagePaths?.length) && !resolved.input.includes('image')) {
        return toolResult({
          provider: resolved.model.provider,
          model: resolved.model.id,
          answers: {},
          stopReason: 'error',
          errorMessage: IMAGE_UNSUPPORTED_MESSAGE,
        })
      }
      if (parameters.imagePaths?.length && (parameters.images?.length ?? 0) + parameters.imagePaths.length > 8)
        throw new Error('At most 8 images are allowed including local paths.')
      const local = await resolveLocalMedia(options.mediaAccess, toolCallId, { imagePaths: parameters.imagePaths }, signal)
      const images = [...parameters.images ?? [], ...local.images]
      const result = await resolved.runtime.classify(resolved.model, {
        state: parameters.state,
        questions: parameters.questions,
        ...(images.length ? { images } : {}),
      } as ClassifierContext, { signal })
      await recordUsage(options, toolCallId, result)
      return toolResult(payloadFromResult(result))
    }
    catch (error) {
      if (isAbort(error, signal))
        return abortedResult(provider, model, signal)
      return toolResult({
        provider,
        model,
        answers: {},
        stopReason: 'error',
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    }
    finally {
      if (acquired)
        limiter.release()
    }
  }
  const definition = () => ({
    name: CODEMODE_CLASSIFIER_TOOL_NAME,
    label: 'Classify',
    description: 'Classify, score, or answer yes/no for one structured item with the configured CodeMode decision model. questions accepts choice, score, and bool entries. images are accepted only when the selected model supports image input. An optional model override must be an enabled, available classifier model. Use imagePaths for local files; the host sends their contents to the selected model. The call returns a structured result and does not throw when classification fails.',
    exposure: isAvailable() ? 'codemode' as const : 'hidden' as const,
    parameters: classifyParameters,
    outputSchema: classifyOutputSchema,
    execute,
  })
  return {
    extension: {
      name: CODEMODE_CLASSIFIER_EXTENSION,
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
    classify: event => event.toolName === CODEMODE_CLASSIFIER_TOOL_NAME ? classifyMediaPaths(event.input) : null,
    disclosure: [{
      source: { kind: 'builtin', id: 'codemode-classifier', title: 'CodeMode classification' },
      exposure: 'codemode',
      keywords: 'classify decision label score bool batch codemode',
      tools: [{ name: CODEMODE_CLASSIFIER_TOOL_NAME }],
      available: () => isAvailable(),
    }],
  }
}

function invalidRequest(parameters: ClassifyArgs): string | null {
  if (!isPlainObject(parameters.state))
    return 'state must be an object.'
  return invalidQuestions(parameters.questions) ?? invalidImages(parameters.images)
}

function invalidQuestions(questions: unknown): string | null {
  if (!isPlainObject(questions) || Object.keys(questions).length === 0)
    return 'questions must be a non-empty object.'
  for (const [id, question] of Object.entries(questions)) {
    const problem = invalidQuestion(id, question)
    if (problem)
      return problem
  }
  return null
}

function invalidQuestion(id: string, question: unknown): string | null {
  if (!isPlainObject(question))
    return `questions.${id} must be a question object.`
  if (typeof question.instructions !== 'string')
    return `questions.${id}.instructions must be a string.`
  if (question.type === 'choice') {
    if (!isPlainObject(question.criteria))
      return `questions.${id} choice criteria must map each label to its meaning.`
    const meanings = Object.values(question.criteria)
    if (meanings.length === 0 || meanings.some(meaning => typeof meaning !== 'string'))
      return `questions.${id} choice criteria must be a non-empty map of strings.`
    return null
  }
  if (question.type === 'score') {
    if (!Array.isArray(question.criteria) || question.criteria.length < 2 || question.criteria.some(level => typeof level !== 'string'))
      return `questions.${id} score criteria must list at least 2 levels.`
    return null
  }
  if (question.type === 'bool') {
    const criteria = question.criteria
    if (!isPlainObject(criteria) || typeof criteria.true !== 'string' || typeof criteria.false !== 'string')
      return `questions.${id} bool criteria must be { true: string, false: string }.`
    return null
  }
  return `questions.${id}.type must be "choice", "score", or "bool".`
}

function invalidImages(images: ClassifyArgs['images']): string | null {
  if (images === undefined)
    return null
  if (!Array.isArray(images))
    return 'images must be an array of image blocks.'
  for (const [index, image] of images.entries()) {
    if (image?.type !== 'image' || typeof image.data !== 'string' || image.data.length === 0 || typeof image.mimeType !== 'string' || image.mimeType.length === 0)
      return `images[${index}] must be an image block with data and mimeType.`
  }
  return null
}

function payloadFromResult(result: ClassifierResult): ClassifierToolPayload {
  return {
    provider: result.provider,
    model: result.model,
    answers: result.answers ?? {},
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.responseId ? { responseId: result.responseId } : {}),
    stopReason: result.stopReason,
    ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
  }
}

function abortedResult(provider: string, model: string, signal?: AbortSignal): ClassifierToolResult {
  const reason = signal?.reason
  const errorMessage = reason instanceof Error ? reason.message : 'The operation was aborted.'
  return toolResult({ provider, model, answers: {}, stopReason: 'aborted', errorMessage })
}

function toolResult(payload: ClassifierToolPayload): ClassifierToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    details: payload,
    structuredContent: payload as unknown as NonNullable<ClassifierToolResult['structuredContent']>,
  }
}

async function recordUsage(options: CodemodeClassifierCapabilityOptions, toolCallId: string, result: ClassifierResult): Promise<void> {
  const runId = options.runContext.current?.runId
  if (!result.usage || !options.usage || !runId)
    return
  try {
    await options.usage.record({
      createdAt: new Date().toISOString(),
      model: result.model,
      provider: result.provider,
      sourceEntryId: `codemode:classify:${toolCallId}`,
      usage: result.usage,
      purpose: 'tool',
      runId,
    })
  }
  catch {
    // Usage accounting must not fail the classification the script already received.
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}
