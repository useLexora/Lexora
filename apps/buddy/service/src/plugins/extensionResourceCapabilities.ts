import type { RuntimeRpcPeerContract } from '../../../shared/runtime/rpcPeer'
import type { ArtifactService } from '../artifacts/ArtifactService'
import type { ExtensionTaskSession } from '../conversations/ExtensionTaskContext'
import type { ExtensionInvocationScope } from './extensionAgentHandlers'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { resizeImage } from '@earendil-works/pi-coding-agent'
import { z } from 'zod'
import { extensionAgentRpc } from '../../../shared/extensions/extensionAgent'
import { EXTENSION_ARTIFACT_BYTES_LIMIT, EXTENSION_IMAGE_BYTES_LIMIT, extensionAgentResourceResponseSchema, extensionArtifactNameSchema } from '../../../shared/extensions/extensionAgentResources'
import { runNativeImage } from '../images/runNativeImage'
import { MAX_TOOL_RESULT_BYTES } from '../toolResults/SessionToolResults'
import { extensionAgentHandler } from './extensionAgentHandlers'

export function createExtensionResourceCapabilities(options: { rpc: RuntimeRpcPeerContract, artifacts: Pick<ArtifactService, 'registerGeneratedFile' | 'registerGeneratedSnapshot'> }, task: ExtensionTaskSession, scope: ExtensionInvocationScope) {
  const current = (write = false) => {
    task.assertCurrent()
    if (task.conversationId !== scope.conversationId || scope.action || !scope.runId || !scope.output || (write && scope.output.access !== 'write'))
      throw new Error('EXTENSION_PERMISSION_DENIED')
    return scope.output
  }
  const open = async (id: string, limit: number, signal: AbortSignal, assertCurrent: () => void = current) => {
    const chunk = async (offset: number, length: number) => {
      signal.throwIfAborted()
      assertCurrent()
      const result = extensionAgentResourceResponseSchema.parse(await options.rpc.request(extensionAgentRpc.resource, { invocationId: scope.invocationId, extensionId: scope.extensionId, resourceId: id, offset, length }, null, signal))
      signal.throwIfAborted()
      assertCurrent()
      if (result.resource.id !== id || result.resource.size !== result.size || result.size > limit)
        throw new Error('EXTENSION_RESOURCE_LIMIT')
      const data = Buffer.from(result.base64, 'base64')
      if (data.toString('base64') !== result.base64 || data.length !== Math.min(length, result.size - offset) || result.eof !== (offset + data.length === result.size))
        throw new Error('EXTENSION_RESOURCE_CHANGED')
      return { resource: result.resource, data, eof: result.eof }
    }
    const first = await chunk(0, 64 * 1024)
    const resource = first.resource
    const stream = async function* (copy?: Uint8Array) {
      let part = first
      let offset = 0
      while (true) {
        if (JSON.stringify(part.resource) !== JSON.stringify(resource))
          throw new Error('EXTENSION_RESOURCE_CHANGED')
        copy?.set(part.data, offset)
        offset += part.data.length
        yield part.data
        if (part.eof)
          break
        part = await chunk(offset, 64 * 1024)
      }
    }
    const verify = async () => {
      const latest = await chunk(resource.size, 1)
      if (JSON.stringify(latest.resource) !== JSON.stringify(resource))
        throw new Error('EXTENSION_RESOURCE_CHANGED')
    }
    return { resource, stream, verify }
  }

  return {
    'task.scope': extensionAgentHandler('task.scope', () => {
      current()
      return { taskId: task.conversationId, branchId: task.branchId, runId: scope.runId! }
    }),
    'artifacts.publish': extensionAgentHandler('artifacts.publish', async (input, { signal }) => {
      const output = current(true)
      const target = output.artifactTarget
      if (!target)
        throw new Error('EXTENSION_PERMISSION_DENIED')
      const assertCurrent = () => {
        if (current(true).artifactTarget !== target)
          throw new Error('EXTENSION_PERMISSION_DENIED')
        if (target.kind === 'snapshot')
          target.assertCurrent()
      }
      const source = await open(input.resource.id, EXTENSION_ARTIFACT_BYTES_LIMIT, signal, assertCurrent)
      const name = extensionArtifactNameSchema.parse(input.name ?? source.resource.name)
      const results = target.kind === 'snapshot' ? target.results : undefined
      const size = source.resource.size
      const copy = results && size <= MAX_TOOL_RESULT_BYTES ? Buffer.alloc(size) : undefined
      const request = { conversationId: task.conversationId, bytes: source.stream(copy), size, assertCurrent: source.verify }
      const artifact = target.kind === 'snapshot'
        ? await options.artifacts.registerGeneratedSnapshot({ ...request, name, signal })
        : await options.artifacts.registerGeneratedFile({ ...request, cwd: target.cwd, grants: target.grants, outputPath: join(target.cwd, 'outputs', randomUUID(), name) }, target.writeFiles)
      output.artifactIds.push(artifact.id)
      signal.throwIfAborted()
      assertCurrent()
      if (copy && results) {
        const mimeType = artifact.mimeType === 'application/octet-stream' ? source.resource.mimeType : artifact.mimeType
        const reference = results.writer.saveBytes(copy, mimeType)
        if (reference)
          results.references.push({ ...reference, artifactId: artifact.id, name: artifact.name })
      }
      return { id: artifact.id, name: artifact.name, mimeType: artifact.mimeType, size: artifact.sizeBytes }
    }),
    'results.addImage': extensionAgentHandler('results.addImage', async (input, { signal }) => {
      const output = current()
      if (output.images.length >= 4)
        throw new Error('EXTENSION_IMAGE_LIMIT')
      const source = await open(input.resource.id, EXTENSION_IMAGE_BYTES_LIMIT, signal)
      const bytes = Buffer.alloc(source.resource.size)
      let offset = 0
      for await (const chunk of source.stream()) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(source.resource.mimeType) || output.imageBytes + bytes.length > 16 * 1024 * 1024)
        throw new Error('EXTENSION_IMAGE_LIMIT')
      const metadata = z.object({ width: z.number().positive().max(25000000), height: z.number().positive().max(25000000), mimeType: z.string() }).parse(JSON.parse((await runNativeImage(bytes, { operation: 'validate', options: { mimeType: source.resource.mimeType } }, signal)).toString('utf8')))
      if (metadata.mimeType !== source.resource.mimeType || metadata.width * metadata.height > 25_000_000)
        throw new Error('EXTENSION_IMAGE_LIMIT')
      const image = await resizeImage(bytes, source.resource.mimeType, { maxWidth: 2000, maxHeight: 2000, maxBytes: 2 * 1024 * 1024 })
      if (!image)
        throw new Error('EXTENSION_IMAGE_INVALID')
      await source.verify()
      current()
      output.imageBytes += bytes.length
      output.images.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      return null
    }),
  }
}
