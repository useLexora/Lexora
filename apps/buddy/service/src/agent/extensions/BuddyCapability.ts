import type { ToolCallEvent } from '@earendil-works/pi-coding-agent'
import type { ImagePreferencesSnapshot } from '../../../../shared/images/imagePreferences'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { NetworkOperation } from '../../../../shared/permissions/networkPermissions'
import type { BuddySessionMode } from '../../../../shared/permissions/sessionMode'
import type { LinuxWorkspace } from '../../../../shared/spaces/linuxWorkspace'
import type { BuddyToolClassification, BuddyToolClassificationResult } from '../../approvals/toolClassification'
import type { CapturedFileWriterFactory } from '../../changes/CapturedFileWriter'
import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import type { ImageGenerationMaterialWriter } from '../../images/ImageGenerationMaterialStore'
import type { ImageReadingExtensionOptions } from '../../images/imageReadingExtension'
import type { LinuxSessionWorkspace } from '../../spaces/LinuxSessionWorkspace'
import type { SessionToolResults } from '../../toolResults/SessionToolResults'
import type { BuddyInProcessExtension } from './BuddyInProcessExtension'
import type { BuddyMutationEffect } from './changeCaptureExtension'
import type { SessionToolCapabilities } from './discovery/SessionToolCapabilities'
import type { BuddyToolDisclosurePolicy } from './discovery/toolDiscoveryContract'

export interface BuddyCapabilityResourceRevision {
  readonly source: 'connector' | 'plugin'
  readonly id: string
  readonly revision: string
}

export interface BuddyCapability {
  dispose?: () => void | Promise<void>
  resourceRevisions?: readonly BuddyCapabilityResourceRevision[]
  extension: BuddyInProcessExtension
  classify: (event: ToolCallEvent, signal: AbortSignal) =>
    BuddyToolClassificationResult | null | Promise<BuddyToolClassificationResult | null>
  workspaceMutationTools?: readonly string[]
  mutationEffect?: (event: ToolCallEvent, classification: BuddyToolClassification) => BuddyMutationEffect | null
  disclosure?: readonly BuddyToolDisclosurePolicy[]
}

export interface BuddyCapabilityContext {
  toolResults?: SessionToolResults
  webResults?: SessionToolResults
  canUseTools?: SessionToolCapabilities['canUse']
  canUseImageReader?: () => boolean
  linuxWorkspace?: LinuxWorkspace
  linuxSessionWorkspace?: Pick<LinuxSessionWorkspace, 'bytes' | 'classify' | 'writeBytes'> & Partial<Pick<LinuxSessionWorkspace, 'writeStream'>>
  getExecutionInputFiles?: (toolCallId: string, toolName: string, input: unknown) => readonly string[]
  writeImageMaterial?: ImageReadingExtensionOptions['writeMaterial']
  imageReading?: Pick<ImageReadingExtensionOptions, 'store' | 'readImage'>
  assertShellExecutionAllowed?: () => void
  assertExecutionPermit?: (toolCallId: string, toolName: string, input: unknown) => void
  writeGeneratedImageMaterial?: ImageGenerationMaterialWriter
  createFileWriter?: CapturedFileWriterFactory
  authorizeNetwork?: (input: { toolCallId: string, transient?: boolean, toolName: string, url: string, operation?: NetworkOperation, signal?: AbortSignal }) => Promise<void>
  conversationId: string
  executionProfile: BuddyExecutionProfile
  cwd: string
  getRunId: () => string | undefined
  getTurn?: () => { allowUserTabs: boolean, signal: AbortSignal, branchId: string, generation: number, onRelease: Set<() => Promise<void>> }
  getActorId?: () => string | undefined
  getImagePreferences?: () => ImagePreferencesSnapshot | undefined
  isCodemodeEnabled?: () => boolean
  grants: readonly DirectoryGrant[]
  getExecutionGrants?: (toolCallId: string) => readonly DirectoryGrant[]
  sessionMode: BuddySessionMode
  signal: AbortSignal
}

export type BuddyCapabilityFactory = (
  context: BuddyCapabilityContext,
) => Promise<readonly BuddyCapability[]>
