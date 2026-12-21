import type { Router } from 'vue-router'
import type { TaskWorkspacePool } from './TaskWorkspacePool'
import type { TaskIndexController } from '@/modules/tasks'
import type { BrowserDraftAttachmentHost, BrowserDraftAttachmentOutcome, BrowserDraftAttachmentRequest } from '@/shared/ui/selection/browserDraftAttachmentContext'
import type { ReferenceTargetChoice } from '@/shared/ui/selection/useReferenceTargetPicker'
import type { SelectionReferenceRequest, WorkbenchSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { mainViews } from '@/workbench/common/workbench'

interface CreateBrowserDraftAttachmentHostOptions {
  references: WorkbenchSelectionReferences
  controller: WorkbenchController
  pool: TaskWorkspacePool
  taskIndex: TaskIndexController
  router: Router
  chooseTarget: (
    scope: Omit<SelectionReferenceRequest, 'quote'>,
    title: string,
    signal: AbortSignal,
    allowClipboard: boolean,
  ) => Promise<ReferenceTargetChoice | null>
  prepareNewTaskInput: (
    sourceViewId: string,
    prepare: (viewId: string) => Promise<boolean>,
    signal: AbortSignal,
  ) => Promise<boolean>
  showTaskInput: (viewId: string) => Promise<void>
  openTask: (conversationId: string) => Promise<void>
}

export function createBrowserDraftAttachmentHost(options: CreateBrowserDraftAttachmentHostOptions): BrowserDraftAttachmentHost {
  const { references, controller, pool, taskIndex, router } = options

  async function writeFileToView(viewId: string, file: File, expectedIdentity?: string): Promise<'ok' | 'source-changed' | 'import-failed'> {
    if (expectedIdentity !== undefined) {
      const currentTarget = references.targets().find(target => target.id === viewId)
      if (!currentTarget || currentTarget.identity !== expectedIdentity)
        return 'source-changed'
    }
    const view = controller.layout.views[viewId]
    const task = view && pool.peek(view.resource)
    if (!task)
      return 'source-changed'
    const composer = task.workspace.composer
    const draftId = composer.draftId.value
    const editorKey = composer.editorKey.value
    const resourceId = await composer.importFileSnapshot(file).catch(() => undefined)
    if (!resourceId)
      return 'import-failed'
    if (composer.draftId.value !== draftId || composer.editorKey.value !== editorKey)
      return 'source-changed'
    if (expectedIdentity !== undefined) {
      const latestTarget = references.targets().find(target => target.id === viewId)
      if (!latestTarget || latestTarget.identity !== expectedIdentity)
        return 'source-changed'
    }
    const content = composer.composerContent.value
    composer.updateComposerContent(composer.draft.value, {
      ...content,
      attrs: {
        ...content.attrs,
        panelResourceIds: [...new Set([...content.attrs?.panelResourceIds ?? [], resourceId])],
      },
    })
    return await task.flushDrafts().catch(() => false) ? 'ok' : 'import-failed'
  }

  return {
    resolveTaskTitle(conversationId) {
      return taskIndex.index.tasks.value.find(task => task.id === conversationId)?.title ?? null
    },

    openTask(conversationId) {
      return options.openTask(conversationId)
    },

    async importFileToDraft(request: BrowserDraftAttachmentRequest): Promise<BrowserDraftAttachmentOutcome> {
      const isValid = () => request.isSourceValid?.() ?? true
      if (!isValid())
        return { status: 'source-changed' }

      const file = await request.readFile()
      if (!file)
        return { status: 'unavailable' }
      if (!isValid())
        return { status: 'source-changed' }

      const targets = references.targets()
      const isSplit = mainViews(controller.layout).length > 1
      const isOnTasksRoute = router.currentRoute.value.path === '/tasks'

      let directTarget: typeof targets[number] | undefined
      if (request.allowDirectTarget && isOnTasksRoute && !isSplit && targets.length === 1) {
        const only = targets[0]!
        if (request.preferredConversationId) {
          if (only.scope === `task:${request.preferredConversationId}`)
            directTarget = only
        }
        else if (request.sourceViewId) {
          const source = references.captureSource(request.sourceViewId)
          if (source?.owner && source.owner === only.scope)
            directTarget = only
        }
      }

      if (directTarget) {
        const result = await writeFileToView(directTarget.id, file, directTarget.identity)
        if (result !== 'ok')
          return { status: result }
        return {
          status: 'added',
          targetTitle: directTarget.pane?.title ?? directTarget.label,
          isNewTask: false,
        }
      }

      const scope: Omit<SelectionReferenceRequest, 'quote'> = {
        viewId: request.sourceViewId ?? 'browser:downloads',
        sourceIdentity: request.sourceViewId ?? 'browser:downloads',
        targets: targets.map(({ id, identity, label, pane }) => ({ id, identity, label, pane })),
        defaultId: null,
        isSplit,
      }
      const abort = new AbortController()
      const choice = await options.chooseTarget(scope, request.title, abort.signal, false)
      if (!choice)
        return { status: 'canceled' }
      if (!isValid())
        return { status: 'source-changed' }

      if (choice.kind === 'view') {
        const captured = scope.targets.find(target => target.id === choice.id)
        if (!captured)
          return { status: 'source-changed' }
        const result = await writeFileToView(choice.id, file, captured.identity)
        if (result !== 'ok')
          return { status: result }
        await options.showTaskInput(choice.id)
        return {
          status: 'added',
          targetTitle: captured.pane?.title ?? captured.label,
          isNewTask: false,
        }
      }

      if (choice.kind === 'new-task') {
        const outcome: { status?: Awaited<ReturnType<typeof writeFileToView>> } = {}
        const created = await options.prepareNewTaskInput(
          request.sourceViewId ?? '',
          async (viewId) => {
            outcome.status = await writeFileToView(viewId, file)
            return outcome.status === 'ok'
          },
          abort.signal,
        )
        if (!created)
          return { status: !outcome.status || outcome.status === 'ok' ? 'unavailable' : outcome.status }
        return {
          status: 'added',
          targetTitle: '',
          isNewTask: true,
        }
      }

      return { status: 'canceled' }
    },
  }
}
