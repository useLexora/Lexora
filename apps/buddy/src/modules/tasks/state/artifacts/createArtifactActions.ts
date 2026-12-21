import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalArtifact } from '@buddy-shared/artifacts/artifactApi'
import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { ImagePreviewItem } from '@buddy-shared/files/imagePreview'
import type { TaskCapability, TaskChatWorkspace, TaskResourcePanel } from '../../contracts'
import type { ImagePreviewProps } from '@/shared/ui/media/imagePreviewChannel'
import { isImageMimeType } from '@buddy-shared/files/fileMimeTypes'
import { artifactFileTarget } from '../../model/artifacts/artifactFileTarget'

export interface ArtifactActionsOptions {
  task: () => TaskCapability | null
  resources: Pick<TaskResourcePanel, 'locateFile'> & Partial<Pick<TaskResourcePanel, 'conversationSpace'>>
  revealFile: LocalChatApi['artifacts']['revealFile']
  writeClipboardText: (text: string) => Promise<void>
}

export type ArtifactAction = 'reference' | 'locate' | 'reveal' | 'copyPath'

export function createArtifactActions(options: ArtifactActionsOptions) {
  function referenceTask(conversationId: string) {
    const task = options.task()
    const workspace = task?.workspace
    return workspace && workspace.session.activeConversationId.value === conversationId
      && workspace.session.activeBranchId.value
      && workspace.restoration.state.value === 'ready' && !workspace.status.isClosing.value
      && !workspace.execution.isSending.value && !workspace.execution.isMutatingBranch.value
      ? task
      : null
  }
  function canReveal(artifact: LocalArtifact) {
    const task = options.task()
    const space = task?.workspace.session.activeConversationId.value === artifact.conversationId
      ? task.workspace.session.activeSpace.value
      : options.resources.conversationSpace?.(artifact.conversationId)
    return !space?.ssh
  }
  function fileTarget(artifact: LocalArtifact) {
    const task = options.task()
    return task?.workspace.session.activeConversationId.value === artifact.conversationId
      ? artifactFileTarget(task.workspace.session.activeSpace.value, artifact.path)
      : null
  }
  async function addReference(conversationId: string, select: (workspace: TaskChatWorkspace, current: () => boolean) => Promise<string | null>) {
    const task = referenceTask(conversationId)
    if (!task)
      throw new Error('ARTIFACT_REFERENCE_UNAVAILABLE')
    const { composer, session } = task.workspace
    const draftId = composer.draftId.value
    const editorKey = composer.editorKey.value
    const branchId = session.activeBranchId.value!
    const current = () => referenceTask(conversationId) === task && composer.draftId.value === draftId
      && composer.editorKey.value === editorKey && session.activeBranchId.value === branchId
    const resourceId = await select(task.workspace, current)
    if (!resourceId || !current())
      return false
    const content = composer.composerContent.value
    composer.updateComposerContent(composer.draft.value, {
      ...content,
      attrs: { ...content.attrs, panelResourceIds: [...new Set([...content.attrs?.panelResourceIds ?? [], resourceId])] },
    })
    return true
  }
  function reference(conversationId: string, source: BuddyComposerSource) {
    return addReference(conversationId, ({ composer }) => composer.selectSource(source, composer.draftId.value))
  }
  function chatImageReference(item: ImagePreviewItem, conversationId: string, branchId: string): ImagePreviewProps['referenceImage'] {
    if (options.task()?.workspace.session.activeBranchId.value !== branchId)
      return
    if (item.origin === 'remote') {
      return (_, readSnapshot) => addReference(conversationId, async ({ composer }, current) => {
        const file = await readSnapshot()
        return current() ? composer.importFileSnapshot(file) : null
      })
    }
    const params = new URL(item.src).searchParams
    if (params.get('conversationId') !== conversationId)
      return
    const artifactId = params.get('artifactId')
    if (item.origin === 'inline' && params.get('branchId') === branchId && artifactId)
      return () => reference(conversationId, { conversationId, branchId, artifactId })
    const path = params.get('path')
    if (item.origin === 'task' && path) {
      return () => addReference(conversationId, async ({ context, composer }, current) => {
        const file = await context.resolveTaskFile?.({ conversationId, href: encodeURIComponent(path) })
        if (!current() || file?.kind !== 'file' || !isImageMimeType(file.mimeType) || file.target.path !== path)
          return null
        return composer.selectSource({ localPath: path }, composer.draftId.value)
      })
    }
  }
  async function referenceArtifact(artifact: LocalArtifact) {
    const task = referenceTask(artifact.conversationId)
    if (!task)
      throw new Error('ARTIFACT_REFERENCE_UNAVAILABLE')
    return reference(artifact.conversationId, { artifactId: artifact.artifactId, conversationId: artifact.conversationId, branchId: task.workspace.session.activeBranchId.value! })
  }
  return {
    referenceSource: reference,
    referenceArtifact,
    chatImageReference,
    canReference: (artifact: LocalArtifact) => !!referenceTask(artifact.conversationId),
    canReferenceFile: (conversationId: string) => !!referenceTask(conversationId),
    referenceFile: (conversationId: string, path: string) => reference(conversationId, { localPath: path }),
    canReveal,
    canLocate: (artifact: LocalArtifact) => !!fileTarget(artifact),
    async execute(action: ArtifactAction, artifact: LocalArtifact): Promise<void> {
      if (action === 'copyPath')
        return options.writeClipboardText(artifact.path)
      if (action === 'reveal') {
        if (!canReveal(artifact))
          throw new Error('REMOTE_REVEAL_UNAVAILABLE')
        await options.revealFile({ artifactId: artifact.artifactId })
        return
      }
      if (action === 'locate') {
        const target = fileTarget(artifact)
        if (!target)
          throw new Error('ARTIFACT_FILE_TARGET_UNAVAILABLE')
        options.resources.locateFile(target, artifact.kind, { conversationId: artifact.conversationId, runId: artifact.runId })
        return
      }
      await referenceArtifact(artifact)
    },
  }
}
