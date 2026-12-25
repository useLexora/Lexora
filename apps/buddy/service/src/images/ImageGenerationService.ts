import type { ImageGenerationRetainedOutput } from '../../../shared/images/imageGeneration'
import type { ImageOutputOptions, ImagePreferencesSnapshot } from '../../../shared/images/imagePreferences'
import type { Api, ImageContent, Model } from '../agent/contracts/ai'
import type { CapturedFileWriter } from '../changes/CapturedFileWriter'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { ImageGenerationGateway } from './ImageGenerationGateway'
import type { ImageGenerationMaterialWriter } from './ImageGenerationMaterialStore'
import type { ImageReferenceItem } from './ImageReferenceAccess'
import type { ImageRequestStore } from './ImageRequestStore'
import type { LinuxImageBridge, LinuxImageTarget } from './LinuxImageBridge'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { extname, posix, resolve } from 'node:path'
import { diagnosticTransportCode } from '../../../shared/diagnostics/providerRequestDiagnostic'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { readImageFileErrorCode } from '../../../shared/images/imageGeneration'
import { imageOutputOptionsSchema } from '../../../shared/images/imagePreferences'
import { imageReadingLimits } from '../../../shared/images/ocrService'
import { ArtifactPublicationError, preflightGeneratedImageOutput } from '../artifacts/ArtifactService'
import { ImageGenerationError, readImageGenerationError } from './ImageGenerationGateway'
import { ImageGenerationMaterialError } from './ImageGenerationMaterialStore'
import { ImageOperationLifecycle } from './ImageOperationLifecycle'
import { validateGeneratedImages } from './imageResponseBody'
import { imageContent, parseGenerationSources, readImageFile } from './imageSources'
import { IMAGE_TOOLS } from './imageToolGroup'
import { runNativeImage } from './runNativeImage'

export interface GenerateConversationImageInput {
  output?: Partial<ImageOutputOptions>
  outputPath: string
  prompt: string
  images?: readonly string[]
  referenceIds?: readonly string[]
}

interface ConversationImageSource {
  materializeConversationImages: (
    conversationId: string,
    ids?: readonly string[],
    access?: { cwd: string, grants: readonly DirectoryGrant[], signal?: AbortSignal },
  ) => Promise<{ images: ImageContent[], records: Array<{ id: string }> }>
}

export interface ImageGenerationServiceOptions {
  linux?: LinuxImageBridge
  writeGeneratedImageMaterial?: ImageGenerationMaterialWriter
  requests?: Pick<ImageRequestStore, 'begin' | 'completed'>
  artifactService: ConversationImageSource & {
    registerGeneratedImages: (input: {
      conversationId: string
      cwd: string
      grants: readonly DirectoryGrant[]
      images: readonly { bytes: Uint8Array, mimeType: string }[]
      outputPath: string
      sourceArtifactId: string | null
    }, writeFiles?: CapturedFileWriter) => Promise<Array<{ id: string, currentPath: string, mimeType: string }>>
  }
  attachmentService: ConversationImageSource
  referenceAccess: { resolve: (ids: readonly string[], signal: AbortSignal) => Pick<ImageReferenceItem, 'sourceKind' | 'referenceId' | 'sizeBytes'>[] }
  getExecutionInputFiles?: (toolCallId: string, toolName: string, input: unknown) => readonly string[]
  conversationId: string
  cwd: string
  grants: readonly DirectoryGrant[]
  imageGenerationGateway: ImageGenerationGateway
  getImagePreferences?: () => ImagePreferencesSnapshot | undefined
}

export class ImageGenerationService {
  readonly #options: ImageGenerationServiceOptions
  readonly #operations = new ImageOperationLifecycle()
  readonly onDidChange = this.#operations.onDidChange

  constructor(options: ImageGenerationServiceOptions) {
    this.#options = {
      linux: options.linux,
      requests: options.requests,
      writeGeneratedImageMaterial: options.writeGeneratedImageMaterial,
      artifactService: options.artifactService,
      attachmentService: options.attachmentService,
      referenceAccess: options.referenceAccess,
      getExecutionInputFiles: options.getExecutionInputFiles,
      conversationId: options.conversationId,
      cwd: options.cwd,
      get grants() { return options.grants },
      imageGenerationGateway: options.imageGenerationGateway,
      getImagePreferences: options.getImagePreferences,
    }
  }

  resolveReferenceIds(ids: readonly string[]) {
    return this.#options.referenceAccess.resolve(ids, new AbortController().signal)
      .map(item => `${item.sourceKind}:${item.referenceId}`)
  }

  supports(model: Model<Api>): boolean {
    return this.#options.imageGenerationGateway.supports(model)
  }

  describe(model: Model<Api>, signal?: AbortSignal) {
    return this.#options.imageGenerationGateway.describe?.({ model, preferences: this.#options.getImagePreferences?.(), signal })
  }

  generate(input: GenerateConversationImageInput, model: Model<Api>, signal: AbortSignal, grants = this.#options.grants, writeFiles?: CapturedFileWriter, invocation?: { runId: string, toolCallId: string }) {
    const request = copyEventSnapshot(input)
    const directories = copyEventSnapshot(grants)
    const preferences = this.#options.getImagePreferences?.()
    return this.#operations.run({ conversationId: this.#options.conversationId, kind: 'generation', signal }, async (progress) => {
      signal.throwIfAborted()
      const linux = this.#options.linux?.output(invocation?.toolCallId, IMAGE_TOOLS.generate.name, request, signal)
      try {
        linux?.assertCurrent()
      }
      catch (cause) {
        signal.throwIfAborted()
        throw new ImageGenerationError('IMAGE_GENERATION_OUTPUT_UNAVAILABLE', { cause, outcome: 'failed', diagnostic: { stage: 'preparing', fileErrorCode: 'TOOL_AUTHORIZATION_UNAVAILABLE' } })
      }
      const completed = invocation && await this.#options.requests?.completed(this.#options.conversationId, invocation.runId, invocation.toolCallId)
      if (completed)
        return { value: { ...completed.result, request: completed.request }, artifactIds: completed.result.artifactIds }
      if (!this.supports(model))
        throw new ImageGenerationError('IMAGE_GENERATION_UNSUPPORTED', { outcome: 'failed' })
      const assertInputs = () => {
        if (!this.#options.getExecutionInputFiles || !invocation)
          return
        return this.#options.getExecutionInputFiles(invocation.toolCallId, IMAGE_TOOLS.generate.name, request)
      }
      let references
      try {
        references = await this.#materializeReferences(request, directories, signal, assertInputs())
      }
      catch (cause) {
        signal.throwIfAborted()
        throw new ImageGenerationError('IMAGE_GENERATION_REFERENCE_UNAVAILABLE', { cause, outcome: 'failed' })
      }
      signal.throwIfAborted()
      const output = imageOutputOptionsSchema.parse(request.output ?? {})
      const paths = linux ? posix : { resolve, extname }
      const destination = paths.resolve(this.#options.cwd, request.outputPath.trim())
      const hash = (value: string) => createHash('sha256').update(value).digest('hex')
      const begun = invocation && this.#options.requests
        ? await this.#options.requests.begin(this.#options.conversationId, invocation.runId, invocation.toolCallId, {
            fingerprint: hash(JSON.stringify({ prompt: request.prompt.trim(), output, references: references.images.map(image => ({ mimeType: image.mimeType, digest: hash(image.data) })) })),
            destination: hash(paths.extname(destination) ? destination : `${destination}.png`),
          }, references.images.map((image, index) => ({
            ...(references.ids[index] ? { referenceId: references.ids[index] } : {}),
            mimeType: image.mimeType,
            sha256: createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex'),
          })))
        : undefined
      if (begun?.kind === 'completed')
        return { value: { ...begun.result, request: begun.request }, artifactIds: begun.result.artifactIds }
      const receipt = begun?.receipt
      let submitted = false
      let responseId: string | null = null
      let artifactIds: string[] = []
      const retainedOutputs: ImageGenerationRetainedOutput[] = []
      let stage: 'preparing' | 'submitting' | 'receiving' | 'publishing' = 'preparing'
      try {
        let target: LinuxImageTarget | undefined
        try {
          if (linux)
            target = await linux.prepare()
          else
            await preflightGeneratedImageOutput({ cwd: this.#options.cwd, grants: directories, outputPath: request.outputPath.trim() }, signal)
        }
        catch (cause) {
          signal.throwIfAborted()
          throw new ImageGenerationError('IMAGE_GENERATION_OUTPUT_UNAVAILABLE', { cause, outcome: 'failed', diagnostic: { fileErrorCode: readImageFileErrorCode(cause) ?? 'ARTIFACT_PUBLICATION_FAILED' } })
        }
        signal.throwIfAborted()
        const writeMaterial = this.#options.writeGeneratedImageMaterial
        if (!target && (!writeMaterial || !writeFiles))
          throw new ImageGenerationError('IMAGE_GENERATION_FAILED', { outcome: 'failed', diagnostic: { fileErrorCode: 'IMAGE_MATERIAL_UNAVAILABLE' } })
        linux?.assertCurrent()
        assertInputs()
        progress('processing')
        const generated = await this.#options.imageGenerationGateway.generate({
          requestId: receipt?.request.requestId ?? randomUUID(),
          onSubmitting: async () => {
            await receipt?.submitting()
            linux?.assertCurrent()
            assertInputs()
            submitted = true
            stage = 'submitting'
          },
          onAttempt: receipt?.attempt,
          output,
          preferences,
          inputImages: references.images,
          model,
          prompt: request.prompt.trim(),
          signal,
        })
        responseId = generated.responseId
        stage = 'receiving'
        await validateGeneratedImages(generated.images, signal)
        progress('result-received')
        signal.throwIfAborted()
        stage = 'publishing'
        if (target && generated.images.length !== 1)
          throw new Error('VALIDATION_FAILED')
        for (const image of generated.images) {
          signal.throwIfAborted()
          try {
            retainedOutputs.push(target ? await target.write(image.bytes) : await writeMaterial!(image, directories, writeFiles!, signal))
          }
          catch (error) {
            if (error instanceof ImageGenerationMaterialError)
              retainedOutputs.push(error.retainedOutput)
            throw error
          }
          await receipt?.retain(retainedOutputs)
        }
        progress('publishing')
        signal?.throwIfAborted()
        const artifacts = target
          ? [await target.present(retainedOutputs[0]!)]
          : await this.#options.artifactService.registerGeneratedImages({
              conversationId: this.#options.conversationId,
              cwd: this.#options.cwd,
              grants: directories,
              images: generated.images,
              outputPath: request.outputPath.trim(),
              sourceArtifactId: references.sourceArtifactId,
            }, writeFiles)
        artifactIds = artifacts.map(artifact => artifact.id)
        const outputs = artifacts.map(artifact => ({ artifactId: artifact.id, path: target?.path ?? artifact.currentPath, mimeType: artifact.mimeType }))
        const result = { artifactIds, outputs, responseId: generated.responseId, ...(generated.source ? { source: generated.source } : {}) }
        await receipt?.complete(result)
        return { value: { ...result, ...(receipt ? { request: receipt.request } : {}) }, artifactIds }
      }
      catch (error) {
        const publication = error instanceof ArtifactPublicationError ? error.receipt : undefined
        const fileErrorCode = readImageFileErrorCode(error) ?? (stage === 'publishing' ? 'ARTIFACT_PUBLICATION_FAILED' : undefined)
        const failure = error instanceof ImageGenerationError
          ? readImageGenerationError(error)
          : { code: 'IMAGE_GENERATION_FAILED' as const, outcome: stage === 'publishing' ? 'partial' as const : submitted || stage !== 'preparing' ? 'unknown' as const : 'failed' as const, diagnostic: fileErrorCode ? { fileErrorCode } : { transportCode: diagnosticTransportCode(error) } }
        const diagnostic = { stage, ...(fileErrorCode ? { fileErrorCode } : {}), ...(responseId ? { responseId } : {}), ...(receipt ? { localRequestId: receipt.request.requestId } : {}), ...failure.diagnostic }
        const normalized = new ImageGenerationError(failure.code, { cause: error, outcome: stage === 'publishing' ? 'partial' : failure.outcome, diagnostic, request: receipt?.request, artifactIds: publication?.artifactIds ?? artifactIds, ...(retainedOutputs.length ? { retainedOutputs } : {}) })
        await receipt?.fail({ code: normalized.code, outcome: normalized.outcome, diagnostic: normalized.diagnostic, ...(normalized.retainedOutputs ? { retainedOutputs: normalized.retainedOutputs } : {}) }, normalized.artifactIds).catch(() => {})
        if (!retainedOutputs.length)
          signal.throwIfAborted()
        throw normalized
      }
    })
  }

  dispose(): Promise<void> {
    return this.#operations.dispose()
  }

  async #materializeReferences(
    request: GenerateConversationImageInput,
    grants: readonly DirectoryGrant[],
    signal: AbortSignal,
    approved?: readonly string[],
  ) {
    const sources = parseGenerationSources(request)
    if (!sources)
      throw new Error('INVALID_IMAGE_REFERENCES')
    const { cwd, linux, referenceAccess } = this.#options
    if (approved && approved.length !== sources.filter(source => source.kind === 'file').length)
      throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
    const ids = sources.map(source => 'id' in source ? source.id : undefined)
    const selected = ids.filter(id => id !== undefined)
    const items = selected.length ? referenceAccess.resolve(selected, signal) : []
    const images: ImageContent[] = []
    let sourceArtifactId: string | null = null
    let remaining: number = imageReadingLimits.inputBytes
    let fileIndex = 0
    let itemIndex = 0
    for (const source of sources) {
      signal.throwIfAborted()
      if (remaining <= 0)
        throw new Error('IMAGE_READING_UNSUPPORTED')
      let image: ImageContent
      if (source.kind === 'file') {
        const bytes = await readImageFile(source.path, { cwd, grants, workspace: linux?.workspace, approvedPath: approved?.[fileIndex++] }, remaining, signal)
        image = imageContent(bytes, remaining)
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType))
          throw new Error('IMAGE_READING_UNSUPPORTED')
        await runNativeImage(bytes, { operation: 'validate', options: { mimeType: image.mimeType } }, signal)
      }
      else {
        const item = items[itemIndex++]
        if (!item || item.referenceId !== source.id || (source.kind !== 'legacy' && item.sourceKind !== source.kind) || item.sizeBytes > remaining)
          throw new Error('IMAGE_REFERENCE_MISMATCH')
        if (item.sourceKind === 'artifact')
          sourceArtifactId = item.referenceId
        image = await this.#readResource(item, grants, remaining, signal)
      }
      remaining -= Buffer.byteLength(image.data, 'base64')
      if (remaining < 0)
        throw new Error('IMAGE_READING_UNSUPPORTED')
      images.push(image)
    }
    return { ids, images, sourceArtifactId }
  }

  async #readResource(
    { sourceKind, referenceId }: Pick<ImageReferenceItem, 'sourceKind' | 'referenceId'>,
    grants: readonly DirectoryGrant[],
    remaining: number,
    signal: AbortSignal,
  ): Promise<ImageContent> {
    const { linux, artifactService, attachmentService, conversationId, cwd } = this.#options
    if (linux) {
      const bytes = await linux.readSnapshot(`${sourceKind}:${referenceId}`, remaining, signal, 'generation')
      const image = imageContent(bytes, remaining)
      await runNativeImage(bytes, { operation: 'validate', options: { mimeType: image.mimeType } }, signal)
      return image
    }
    const { images, records } = sourceKind === 'artifact'
      ? await artifactService.materializeConversationImages(conversationId, [referenceId], { cwd, grants, signal })
      : await attachmentService.materializeConversationImages(conversationId, [referenceId])
    if (images.length !== 1 || records.length !== 1 || records[0]!.id !== referenceId)
      throw new Error('IMAGE_REFERENCE_MISMATCH')
    return images[0]!
  }
}
