import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ComposerInputResource } from './composerFileCopy'
import { isDocumentMimeType } from '@buddy-shared/conversation/attachmentFormats'
import { resolveModelConfigurationIssue } from '@/modules/models'
import { requiresLocalFileAccess, workspaceReferenceOf } from './composerFileCopy'

export type ChatComposerModelInputIssue = 'reasoning_unsupported' | 'service_tier_unsupported' | 'local_file_reference' | 'reference_tools_unsupported' | null

export function isMetadataOnlyFile(resource: ComposerInputResource, model: LocalRuntimeModelOption | null): boolean {
  if (workspaceReferenceOf(resource))
    return false
  if (resource.kind === 'binary')
    return true
  if (!model)
    return false
  if (resource.kind === 'image')
    return !model.capabilities.includes('image')
  return isDocumentMimeType(resource.mimeType) && !model.fileInputMimeTypes.includes(resource.mimeType)
}

export function resolveChatComposerModelInputIssue(input: {
  model: LocalRuntimeModelOption | null
  copyLocalFiles?: boolean
  hasSessionReferences?: boolean
  modelSelection?: { reasoning: BuddyThinkingLevel | null, serviceTier: BuddyServiceTier | null } | null
  resourceIds: readonly string[]
  resources: readonly { resource: ComposerInputResource }[]
}): ChatComposerModelInputIssue {
  if (input.copyLocalFiles) {
    if (input.resources.some(({ resource }) => input.resourceIds.includes(resource.resourceId) && requiresLocalFileAccess(resource)))
      return 'local_file_reference'
    if (input.hasSessionReferences && input.model?.toolCalling === false)
      return 'reference_tools_unsupported'
  }
  if (!input.model)
    return null
  const configurationIssue = input.modelSelection ? resolveModelConfigurationIssue(input.model, input.modelSelection) : null
  if (configurationIssue)
    return configurationIssue
  return null
}
