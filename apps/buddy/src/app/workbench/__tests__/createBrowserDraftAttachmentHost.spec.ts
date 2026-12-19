import type { Router } from 'vue-router'
import type { TaskWorkspacePool } from '../TaskWorkspacePool'
import type { TaskIndexController } from '@/modules/tasks'
import type { ReferenceTargetChoice } from '@/shared/ui/selection/useReferenceTargetPicker'
import type { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { buddyUserContentToText, createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { describe, expect, it, vi } from 'vitest'
import { shallowRef } from 'vue'
import { chatComposerDocumentToUserContent, userContentToChatComposerDocument } from '@/modules/prompt-input'
import { WorkbenchSelectionReferences } from '@/shared/ui/selection/workbenchSelectionReferences'
import { createBrowserDraftAttachmentHost } from '../createBrowserDraftAttachmentHost'

function setup(options: { route?: string, split?: boolean } = {}) {
  let identityA = 'id-a-1'
  const docA = shallowRef(userContentToChatComposerDocument(createBuddyUserContent('Existing draft')))
  const composerA = {
    draftId: shallowRef('draft-a'),
    editorKey: shallowRef('editor-a'),
    composerContent: docA,
    draft: shallowRef('Existing draft'),
    importFileSnapshot: vi.fn(async () => 'snap-a'),
    updateComposerContent: (_text: string, value: typeof docA.value) => { docA.value = value },
  }
  const taskA = { workspace: { composer: composerA }, flushDrafts: vi.fn(async () => true) }
  const sendMock = vi.fn()

  const newDoc = shallowRef(userContentToChatComposerDocument(createBuddyUserContent('')))
  const newComposer = {
    draftId: shallowRef('draft-new'),
    editorKey: shallowRef('editor-new'),
    composerContent: newDoc,
    draft: shallowRef(''),
    importFileSnapshot: vi.fn(async () => 'snap-new'),
    updateComposerContent: (_text: string, value: typeof newDoc.value) => { newDoc.value = value },
  }
  const newTask = { workspace: { composer: newComposer }, flushDrafts: vi.fn(async () => true) }

  const views: Record<string, { id: string, location: 'main', resource: { scheme: string, id: string } }> = {
    'view-a': { id: 'view-a', location: 'main', resource: { scheme: 'task', id: 'conv-1' } },
  }
  if (options.split)
    views['view-b'] = { id: 'view-b', location: 'main', resource: { scheme: 'task', id: 'conv-2' } }

  const references = new WorkbenchSelectionReferences({
    isSplit: () => Boolean(options.split),
    targets: () => Object.values(views).map((view, index) => ({
      id: view.id,
      identity: view.id === 'view-a' ? identityA : 'id-b-1',
      scope: `task:${view.resource.id}`,
      label: `Task ${index + 1}`,
      pane: { index: index + 1, title: `Title ${index + 1}` },
      read: () => chatComposerDocumentToUserContent(docA.value),
      write: () => {},
    })),
  })
  references.registerProvider('browser', { captureSource: () => ({ identity: 'page-1', owner: 'task:conv-1' }) })

  const controller = {
    layout: {
      root: options.split
        ? { kind: 'split', direction: 'horizontal', ratio: 0.5, first: { kind: 'pane', id: 'p1', view: 'view-a' }, second: { kind: 'pane', id: 'p2', view: 'view-b' } }
        : { kind: 'pane', id: 'p1', view: 'view-a' },
      views,
    },
  } as unknown as WorkbenchController

  const pool = {
    peek: (res: { id: string }) => res.id === 'conv-new' ? newTask : taskA,
  } as unknown as TaskWorkspacePool

  const taskIndex = {
    index: {
      tasks: shallowRef([{ id: 'conv-1', title: 'Alpha Task' }, { id: 'conv-2', title: 'Beta Task' }]),
    },
  } as unknown as TaskIndexController

  const chooseTarget = vi.fn<(...args: unknown[]) => Promise<ReferenceTargetChoice | null>>(async () => ({ kind: 'view', id: 'view-a' }))
  const showTaskInput = vi.fn(async () => {})
  const openTask = vi.fn(async () => {})
  const prepareNewTaskInput = vi.fn(async (_sourceViewId: string, prepare: (viewId: string) => Promise<boolean>) => {
    views['view-new'] = { id: 'view-new', location: 'main', resource: { scheme: 'draft', id: 'conv-new' } }
    return prepare('view-new')
  })

  const router = { currentRoute: shallowRef({ path: options.route ?? '/tasks' }) } as unknown as Router
  const host = createBrowserDraftAttachmentHost({
    references,
    controller,
    pool,
    taskIndex,
    router,
    chooseTarget,
    prepareNewTaskInput,
    showTaskInput,
    openTask,
  })

  return {
    host,
    composerA,
    taskA,
    newComposer,
    newTask,
    chooseTarget,
    showTaskInput,
    openTask,
    prepareNewTaskInput,
    sendMock,
    changeTargetA: () => { identityA = 'id-a-2' },
  }
}

describe('browser draft attachment host', () => {
  it('appends directly only when unambiguous on /tasks, without altering text or auto-sending', async () => {
    const f = setup({ route: '/tasks', split: false })
    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    const outcome = await f.host.importFileToDraft({
      sourceViewId: 'browser:tab-1',
      title: 'shot.png',
      preferredConversationId: 'conv-1',
      allowDirectTarget: true,
      readFile: async () => file,
    })
    expect(outcome).toEqual({ status: 'added', targetTitle: 'Title 1', isNewTask: false })
    expect(f.chooseTarget).not.toHaveBeenCalled()
    expect(f.composerA.composerContent.value.attrs?.panelResourceIds).toEqual(['snap-a'])
    expect(buddyUserContentToText(chatComposerDocumentToUserContent(f.composerA.composerContent.value))).toBe('Existing draft')
    expect(f.taskA.flushDrafts).toHaveBeenCalledOnce()
    expect(f.sendMock).not.toHaveBeenCalled()
  })

  it('requires explicit target selection from settings, split view, or mismatched download task, and rejects stale target shifts', async () => {
    const settingsEnv = setup({ route: '/settings/browser', split: false })
    const file = new File(['data'], 'doc.pdf', { type: 'application/pdf' })
    const outcome = await settingsEnv.host.importFileToDraft({
      title: 'doc.pdf',
      preferredConversationId: 'conv-1',
      allowDirectTarget: false,
      readFile: async () => file,
    })
    expect(settingsEnv.chooseTarget).toHaveBeenCalledOnce()
    expect(settingsEnv.showTaskInput).toHaveBeenCalledWith('view-a')
    expect(outcome).toEqual({ status: 'added', targetTitle: 'Title 1', isNewTask: false })

    const crossTask = setup({ route: '/tasks', split: false })
    crossTask.chooseTarget.mockResolvedValueOnce(null)
    const cancelled = await crossTask.host.importFileToDraft({
      sourceViewId: 'browser:tab-1',
      title: 'other.pdf',
      preferredConversationId: 'conv-other',
      allowDirectTarget: true,
      readFile: async () => file,
    })
    expect(crossTask.chooseTarget).toHaveBeenCalledOnce()
    expect(cancelled).toEqual({ status: 'canceled' })
    expect(crossTask.composerA.importFileSnapshot).not.toHaveBeenCalled()

    const stale = setup({ route: '/tasks', split: true })
    stale.chooseTarget.mockImplementationOnce(async () => {
      stale.changeTargetA()
      return { kind: 'view', id: 'view-a' }
    })
    expect(await stale.host.importFileToDraft({
      sourceViewId: 'browser:tab-1',
      title: 'stale.png',
      allowDirectTarget: true,
      readFile: async () => file,
    })).toEqual({ status: 'source-changed' })
    expect(stale.composerA.importFileSnapshot).not.toHaveBeenCalled()
  })

  it('creates a new task draft when chosen and resolves task titles', async () => {
    const f = setup({ route: '/tasks', split: true })
    f.chooseTarget.mockResolvedValueOnce({ kind: 'new-task' })
    const file = new File(['png'], 'page.png', { type: 'image/png' })
    const outcome = await f.host.importFileToDraft({
      sourceViewId: 'browser:tab-1',
      title: 'page.png',
      allowDirectTarget: true,
      readFile: async () => file,
    })
    expect(outcome).toEqual({ status: 'added', targetTitle: '', isNewTask: true })
    expect(f.prepareNewTaskInput).toHaveBeenCalledOnce()
    expect(f.newComposer.composerContent.value.attrs?.panelResourceIds).toEqual(['snap-new'])
    expect(f.newTask.flushDrafts).toHaveBeenCalledOnce()
    expect(f.host.resolveTaskTitle('conv-1')).toBe('Alpha Task')
    expect(f.host.resolveTaskTitle('missing')).toBeNull()
    await f.host.openTask('conv-1')
    expect(f.openTask).toHaveBeenCalledWith('conv-1')
  })
})
