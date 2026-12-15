import type { ImageContent } from '@earendil-works/pi-ai'
import type { ImageGenerationRetainedOutput } from '../../../shared/images/imageGeneration'
import type { BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { ArtifactService } from '../artifacts/ArtifactService'
import type { AttachmentService } from '../attachments/AttachmentService'
import type { ArtifactRecord } from '../storage/artifactRepository'
import type { ImageGenerationServiceOptions } from './ImageGenerationService'
import type { ImageReferenceAccess, ImageReferenceItem } from './ImageReferenceAccess'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { validFileName } from '../../../shared/files/fileName'
import { imageReadingLimits } from '../../../shared/images/ocrService'
import { detectReadingImageMime } from './detectReadingImageMime'
import { runNativeImage } from './runNativeImage'

interface LinuxImageBridgeOptions {
  workspace: NonNullable<BuddyCapabilityContext['linuxSessionWorkspace']>
  assertExecutionPermit?: BuddyCapabilityContext['assertExecutionPermit']
  references: ImageReferenceAccess
  artifacts: Pick<ArtifactService, 'materializeConversationArtifact' | 'presentLinuxOutputs'>
  attachments: ImageGenerationServiceOptions['attachmentService'] & Pick<AttachmentService, 'readSnapshotBytes'>
}

export interface LinuxImageTarget {
  path: string
  write: (bytes: Uint8Array) => Promise<ImageGenerationRetainedOutput>
  present: (saved: ImageGenerationRetainedOutput) => Promise<ArtifactRecord>
}

export function linuxImageOutputPath(input: string): string | null {
  const path = input.trim()
  const extension = posix.extname(path).toLowerCase()
  if (!path || path.endsWith('/') || path.split('/').includes('..') || posix.basename(path) === '.' || (extension && extension !== '.png'))
    return null
  const output = extension ? path : `${path}.png`
  return validFileName(posix.basename(output), 'win32') ? output : null
}

export class LinuxImageBridge {
  readonly #options: LinuxImageBridgeOptions

  constructor(options: LinuxImageBridgeOptions) {
    if (!options.references.options.linuxSnapshotsOnly)
      throw new Error('IMAGE_REFERENCE_SCOPE_UNAVAILABLE')
    this.#options = options
  }

  async readSnapshot(reference: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
    const id = reference.slice(reference.indexOf(':') + 1)
    const [item] = this.#options.references.resolve([id], signal)
    if (!item || item.path !== reference)
      throw new Error('IMAGE_REFERENCE_UNAVAILABLE')
    return this.#materialize(item, maxBytes, signal, 'read')
  }

  async materializeReferences(ids: readonly string[], signal: AbortSignal) {
    const images: ImageContent[] = []
    const artifactIds: string[] = []
    let remaining: number = imageReadingLimits.inputBytes
    for (const id of ids) {
      const item = this.#options.references.resolve([id], signal)[0]!
      const bytes = await this.#materialize(item, remaining, signal, 'generation')
      remaining -= bytes.byteLength
      await runNativeImage(bytes, { operation: 'validate', options: { mimeType: item.mimeType } }, signal)
      images.push({ type: 'image', data: bytes.toString('base64'), mimeType: item.mimeType })
      if (item.sourceKind === 'artifact')
        artifactIds.push(id)
    }
    return { images, artifactIds }
  }

  async #materialize(item: ImageReferenceItem, maxBytes: number, signal: AbortSignal, intent: 'read' | 'generation') {
    const { attachments, artifacts, references } = this.#options
    const { conversationId, getRunId } = references.options
    const runId = getRunId()
    const { referenceId: id, sourceKind, sizeBytes, mimeType } = item
    if (sizeBytes <= 0 || sizeBytes > maxBytes)
      throw new Error('IMAGE_READING_UNSUPPORTED')
    try {
      let bytes: Buffer
      if (sourceKind === 'attachment' && intent === 'read') {
        bytes = await attachments.readSnapshotBytes(id, conversationId, signal)
      }
      else if (sourceKind === 'attachment') {
        const { images, records } = await attachments.materializeConversationImages(conversationId, [id])
        if (records.length !== 1 || records[0]?.id !== id || images.length !== 1 || images[0]?.mimeType !== mimeType)
          throw new Error('IMAGE_REFERENCE_MISMATCH')
        bytes = Buffer.from(images[0].data, 'base64')
      }
      else {
        const snapshot = await artifacts.materializeConversationArtifact(conversationId, id)
        const { resource } = snapshot
        if (resource.id !== id || resource.conversationId !== conversationId || resource.kind !== 'file' || resource.mimeType !== mimeType)
          throw new Error('IMAGE_REFERENCE_MISMATCH')
        bytes = snapshot.bytes
      }
      const [current] = references.resolve([id], signal)
      if (getRunId() !== runId || current?.sourceKind !== sourceKind || bytes.byteLength !== sizeBytes || detectReadingImageMime(bytes) !== mimeType)
        throw new Error('IMAGE_REFERENCE_MISMATCH')
      return bytes
    }
    catch (cause) {
      signal.throwIfAborted()
      throw new Error('IMAGE_REFERENCE_UNAVAILABLE', { cause })
    }
  }

  output(toolCallId: string | undefined, toolName: string, input: { outputPath: string }, toolSignal: AbortSignal) {
    const { workspace, assertExecutionPermit, references } = this.#options
    const { getRunId } = references.options
    const signal = AbortSignal.any([references.options.signal, toolSignal])
    const runId = getRunId()
    const assertCurrent = () => {
      signal.throwIfAborted()
      if (!toolCallId || !runId || getRunId() !== runId || !assertExecutionPermit || !workspace.writeBytes)
        throw new Error('TOOL_AUTHORIZATION_UNAVAILABLE')
      assertExecutionPermit(toolCallId, toolName, input)
    }
    return {
      assertCurrent,
      readArtifact: async (id: string) => {
        const bytes = await this.readSnapshot(`artifact:${id}`, imageReadingLimits.inputBytes, signal)
        return { bytes, resource: { mimeType: detectReadingImageMime(bytes) } }
      },
      prepare: () => this.#prepare(input.outputPath, signal, assertCurrent),
    }
  }

  async #prepare(outputPath: string, signal: AbortSignal, assertCurrent: () => void): Promise<LinuxImageTarget> {
    const { workspace, references, artifacts } = this.#options
    const { conversationId } = references.options
    const target = linuxImageOutputPath(outputPath)
    const resolveTarget = async () => {
      assertCurrent()
      if (!target)
        throw new Error('INVALID_PATH')
      const location = await workspace.classify(target, 'create')
      assertCurrent()
      if (location.zone !== 'workspace' && location.zone !== 'granted')
        throw new Error('DIRECTORY_NOT_AUTHORIZED')
      if (location.isDirectory || location.isFile)
        throw new Error('EEXIST')
      return location
    }
    const initial = await resolveTarget()
    const path = initial.canonicalPath
    return {
      path,
      async write(bytes) {
        const current = await resolveTarget()
        if (current.canonicalPath !== path || current.grantId !== initial.grantId)
          throw new Error('DIRECTORY_GRANT_CHANGED')
        assertCurrent()
        await workspace.writeBytes(path, bytes, signal)
        return { path, mimeType: 'image/png', sizeBytes: bytes.byteLength, sha256: digest(bytes) }
      },
      async present(saved) {
        assertCurrent()
        const [artifact] = await artifacts.presentLinuxOutputs({
          conversationId,
          paths: [path],
          signal,
          workspace: {
            async bytes(input, maxBytes, signal) {
              assertCurrent()
              const bytes = await workspace.bytes(input, Math.min(maxBytes, saved.sizeBytes), signal)
              assertCurrent()
              if (bytes.byteLength !== saved.sizeBytes || digest(bytes) !== saved.sha256)
                throw new Error('FILE_CONFLICT')
              return bytes
            },
          },
        })
        if (!artifact || artifact.conversationId !== conversationId || artifact.kind !== 'file' || artifact.mimeType !== 'image/png')
          throw new Error('ARTIFACT_PUBLICATION_FAILED')
        return artifact
      },
    }
  }
}

export type LinuxImageOperation = ReturnType<LinuxImageBridge['output']>

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}
