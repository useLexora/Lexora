import type { TSchema } from 'typebox'
import type { BuddyCapability } from '../agent/extensions/BuddyCapability'
import type { BuddyInProcessExtension } from '../agent/extensions/BuddyInProcessExtension'
import type { CapturedFileWriterFactory } from '../changes/CapturedFileWriter'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { ImageTransformService } from './ImageTransformService'
import type { ImageTransformToolDetails } from './imageTransformToolContract'
import type { LinuxImageBridge } from './LinuxImageBridge'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { inlineArtifactImageRef } from '../../../shared/artifacts/inlineArtifactImage'
import { IMAGE_TOOLS } from './imageToolGroup'
import {
  classifyImageTransformTool,
  IMAGE_TRANSFORM_TOOL_NAME,
  readImageTransformToolDetails,
} from './imageTransformToolContract'
import { imageTransformParameters, isImageTransformToolInput } from './imageTransformToolParameters'

export function createImageTransformCapability(options: CreateImageTransformExtensionOptions): BuddyCapability {
  return {
    extension: createImageTransformExtension(options),
    classify: classifyImageTransformTool,
    mutationEffect: event => event.toolName === IMAGE_TRANSFORM_TOOL_NAME ? { kind: 'none' } : null,
    disclosure: [{
      source: { kind: 'builtin', id: 'image_transform', title: 'Image transformation' },
      exposure: 'on_demand',
      keywords: 'image transform chroma 图片 处理 变换 抠图 绿幕 透明 背景',
      tools: [IMAGE_TOOLS.chroma_key],
    }],
  }
}

export interface CreateImageTransformExtensionOptions {
  linux?: LinuxImageBridge
  createFileWriter?: CapturedFileWriterFactory
  getExecutionGrants?: (toolCallId: string) => readonly DirectoryGrant[]
  conversationId: string
  cwd: string
  getRunId: () => string | undefined
  grants: readonly DirectoryGrant[]
  service: Pick<ImageTransformService, 'removeChroma'>
}

export function createImageTransformExtension(
  options: CreateImageTransformExtensionOptions,
): BuddyInProcessExtension {
  return {
    name: 'lexora-image-transform',
    factory(pi) {
      pi.registerTool(defineTool<TSchema, ImageTransformToolDetails>({
        description: [
          'Deterministically remove a solid chroma background from a PNG conversation artifact.',
          options.linux
            ? 'Use a visible PNG artifact snapshot. Creates a new Linux file without overwriting, then delivers its snapshot. The tool preserves the original canvas.'
            : 'Creates a new transparent PNG artifact with source lineage and preserves the original canvas.',
        ].join(' '),
        execute: async (toolCallId, parameters, signal) => {
          if (!isImageTransformToolInput(parameters))
            return imageTransformFailure('VALIDATION_FAILED')
          const runId = options.getRunId()
          if (!runId)
            return imageTransformFailure('VALIDATION_FAILED')
          try {
            const linux = options.linux?.output(toolCallId, IMAGE_TRANSFORM_TOOL_NAME, parameters, signal ?? new AbortController().signal)
            const artifact = await options.service.removeChroma({
              color: parameters.keyColor ?? '#00ff00',
              conversationId: options.conversationId,
              cwd: options.cwd,
              despill: parameters.despill ?? 1,
              grants: options.getExecutionGrants?.(toolCallId) ?? options.grants,
              outputPath: parameters.outputPath,
              softness: parameters.softness ?? 80,
              sourceArtifactId: parameters.sourceArtifactId,
              tolerance: parameters.tolerance ?? 60,
            }, signal, options.createFileWriter?.({ type: 'tool_call', toolCallId, toolName: IMAGE_TRANSFORM_TOOL_NAME, input: parameters as Record<string, unknown>, signal }), linux)
            const images = [{ name: artifact.name, inlineRef: inlineArtifactImageRef(artifact.id) }]
            return {
              content: [{
                text: JSON.stringify({ artifactIds: [artifact.id], transformedCount: 1, images }),
                type: 'text' as const,
              }],
              details: { artifactIds: [artifact.id] },
            }
          }
          catch (error) {
            signal?.throwIfAborted()
            return imageTransformFailure(readImageTransformErrorCode(error))
          }
        },
        label: 'Remove chroma background',
        ...IMAGE_TOOLS.chroma_key,
        parameters: imageTransformParameters,
        promptGuidelines: [
          'When a PNG conversation artifact has a solid green-screen or other chroma background, use lexora_image_chroma_key with its artifactId instead of shell commands, interpreters, or host image packages.',
          'Use the returned `inlineRef` as the Markdown image destination when showing the transformed image inline.',
          'Set outputPath to the intended PNG path in the current workspace; use keyColor, tolerance, softness, and despill only when the defaults do not match the source.',
        ],
      }))
      pi.on('tool_result', (event) => {
        if (event.toolName !== IMAGE_TRANSFORM_TOOL_NAME)
          return
        if (readImageTransformToolDetails({ details: event.details })?.code)
          return { isError: true }
      })
    },
  }
}

function imageTransformFailure(code: string) {
  return {
    content: [{
      text: `Lexora Buddy image transformation failed: ${code}`,
      type: 'text' as const,
    }],
    details: { artifactIds: [], code },
  }
}

function readImageTransformErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)
    ? code
    : 'IMAGE_TRANSFORM_FAILED'
}
