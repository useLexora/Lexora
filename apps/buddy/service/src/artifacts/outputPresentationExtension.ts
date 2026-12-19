import type { TSchema } from 'typebox'
import type { BuddyCapability, BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { BuddyInProcessExtension } from '../agent/extensions/BuddyInProcessExtension'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import type { ArtifactRecord } from '../storage/artifactRepository'
import type { PresentLinuxOutputsInput } from './ArtifactService'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { inlineArtifactImageRef } from '../../../shared/artifacts/inlineArtifactImage'
import { classifyOutputPresentTool, isOutputPresentToolInput, linuxOutputPresentParameters, OUTPUT_PRESENT_TOOL_NAME, OUTPUT_TOOLS, outputPresentParameters, readOutputPresentToolDetails } from './artifactToolContract'

export function createOutputPresentationCapability(options: CreateOutputPresentationExtensionOptions): BuddyCapability {
  return {
    extension: createOutputPresentationExtension(options),
    classify: classifyOutputPresentTool,
    mutationEffect: event => event.toolName === OUTPUT_PRESENT_TOOL_NAME ? { kind: 'none' } : null,
    disclosure: [{ source: { kind: 'builtin', id: 'output', title: 'Task outputs' }, exposure: 'direct', keywords: '产物 交付 输出 artifact output deliverable', tools: [OUTPUT_TOOLS.present] }],
  }
}

type PresentedArtifact = Pick<ArtifactRecord, 'id' | 'kind' | 'name' | 'mimeType'>

export interface CreateOutputPresentationExtensionOptions extends Pick<BuddyCapabilityContext, 'conversationId' | 'cwd' | 'getExecutionGrants' | 'getRunId' | 'grants' | 'linuxWorkspace'> {
  linuxSessionWorkspace?: PresentLinuxOutputsInput['workspace']
  signal?: AbortSignal
  artifactService: {
    presentLinuxOutputs?: (input: PresentLinuxOutputsInput) => Promise<PresentedArtifact[]>
    presentOutputs: (input: {
      conversationId: string
      cwd: string
      grants: readonly DirectoryGrant[]
      paths: readonly string[]
    }) => Promise<PresentedArtifact[]>
  }
}

export function createOutputPresentationExtension(
  options: CreateOutputPresentationExtensionOptions,
): BuddyInProcessExtension {
  const linux = Boolean(options.linuxWorkspace || options.linuxSessionWorkspace)
  return {
    name: 'lexora-output-presentation',
    factory(pi) {
      pi.registerTool(defineTool<TSchema, { artifactIds: string[], code?: string }>({
        description: linux
          ? 'Transfer snapshots of completed Linux files to the user as task outputs. Regular files only, 32 MiB total per call. No directories or automatic transfer of related files.'
          : 'Declare existing files or directories as the user-facing outputs of the current task. Each path is an independent deliverable; include a directory only when the directory itself is what the user should receive.',
        execute: async (toolCallId, parameters, signal) => {
          if (!isOutputPresentToolInput(parameters) || !options.getRunId())
            return outputPresentFailure('VALIDATION_FAILED')
          try {
            const { conversationId, artifactService, linuxSessionWorkspace } = options
            let artifacts: PresentedArtifact[]
            if (linux) {
              if (!options.linuxWorkspace || !linuxSessionWorkspace || !artifactService.presentLinuxOutputs)
                return outputPresentFailure('BUDDY_CAPABILITY_UNAVAILABLE')
              artifacts = await artifactService.presentLinuxOutputs({
                conversationId,
                workspace: linuxSessionWorkspace,
                paths: parameters.paths,
                signal: signal && options.signal ? AbortSignal.any([signal, options.signal]) : signal ?? options.signal,
              })
            }
            else {
              artifacts = await artifactService.presentOutputs({
                conversationId,
                cwd: options.cwd,
                grants: options.getExecutionGrants?.(toolCallId) ?? options.grants,
                paths: parameters.paths,
              })
            }
            const artifactIds = artifacts.map(artifact => artifact.id)
            const images = artifacts.filter(artifact => artifact.kind === 'file' && artifact.mimeType.startsWith('image/'))
              .map(artifact => ({ name: artifact.name, inlineRef: inlineArtifactImageRef(artifact.id) }))
            return {
              content: [{
                text: JSON.stringify({ artifactIds, presentedCount: artifactIds.length, ...(images.length ? { images } : {}) }),
                type: 'text' as const,
              }],
              details: { artifactIds },
            }
          }
          catch (error) {
            return outputPresentFailure(readArtifactErrorCode(error))
          }
        },
        label: 'Present output',
        ...OUTPUT_TOOLS.present,
        parameters: linux ? linuxOutputPresentParameters : outputPresentParameters,
        promptGuidelines: [
          linux
            ? 'Use lexora_output_present only for exact Linux files the user should receive. Each file is transferred as an independent snapshot; present it again after edits. Never transfer credentials or supporting files.'
            : 'After creating or updating user-facing deliverables with file or shell tools, call lexora_output_present with the exact files or directories the user should receive.',
          'Use the output card by default. If the user asks to see an image inline, or its placement helps explain the text, use the image’s returned `inlineRef` as the Markdown image destination instead of its file path.',
          ...linux
            ? []
            : [
                'Do not present supporting files merely because they changed. Present multiple files individually unless their containing directory is itself the requested deliverable.',
                'Do not call lexora_output_present for outputs already returned by dedicated generation tools such as lexora_image_generate or lexora_image_chroma_key.',
              ],
        ],
      }))
      pi.on('tool_result', (event) => {
        if (event.toolName !== OUTPUT_PRESENT_TOOL_NAME)
          return
        if (readOutputPresentToolDetails({ details: event.details })?.code)
          return { isError: true }
      })
    },
  }
}

function outputPresentFailure(code: string) {
  return {
    content: [{
      text: `Lexora Buddy could not present the output: ${code}`,
      type: 'text' as const,
    }],
    details: { artifactIds: [], code },
  }
}

function readArtifactErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)
    ? code
    : 'ARTIFACT_PRESENTATION_FAILED'
}
