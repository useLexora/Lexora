import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ComposerInputResource } from './composerFileInput'
import { resolveModelConfigurationIssue } from '@/modules/models'
import { isInvalidDesktopReference } from './composerFileInput'

export type ChatComposerModelInputIssue = 'reasoning_unsupported' | 'service_tier_unsupported' | 'local_file_reference' | 'reference_tools_unsupported' | 'browser_tools_unsupported' | null

export function resolveChatComposerModelInputIssue(input: {
  model: LocalRuntimeModelOption | null
  isLinuxWorkspace?: boolean
  hasSessionReferences?: boolean
  hasBrowserReferences?: boolean
  modelSelection?: { reasoning: BuddyThinkingLevel | null, serviceTier: BuddyServiceTier | null } | null
  resourceIds: readonly string[]
  resources: readonly { resource: ComposerInputResource }[]
}): ChatComposerModelInputIssue {
  if (input.isLinuxWorkspace) {
    if (input.resources.some(({ resource }) => input.resourceIds.includes(resource.resourceId) && isInvalidDesktopReference(resource)))
      return 'local_file_reference'
    if (input.hasSessionReferences && input.model?.toolCalling === false)
      return 'reference_tools_unsupported'
  }
  if (!input.model)
    return null
  if (input.hasBrowserReferences && input.model.toolCalling === false)
    return 'browser_tools_unsupported'
  const configurationIssue = input.modelSelection ? resolveModelConfigurationIssue(input.model, input.modelSelection) : null
  if (configurationIssue)
    return configurationIssue
  return null
}
