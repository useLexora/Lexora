import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { DraftRestorationState } from '../drafts/typing'
import { expect, it } from 'vitest'
import { computed, effectScope, nextTick, shallowRef } from 'vue'
import { useChatDrafts } from '../drafts/useChatDrafts'
import { useTaskDraftEditor } from '../useTaskDraftEditor'
import { useTaskInputResources } from '../useTaskInputResources'

function setup() {
  const activeSpace = shallowRef<LocalSpace | null>(null)
  const restorationState = shallowRef<DraftRestorationState>('ready')
  const isClosing = shallowRef(false)
  const freshDraft = shallowRef(false)
  const branch = shallowRef('main')
  const draftScopeKey = computed(() => `conversation:task:${branch.value}`)
  const drafts = useChatDrafts({ targetKey: draftScopeKey, onChange: () => {} })
  const unexpected = (): never => {
    throw new Error('Unexpected resource operation')
  }
  const api: LocalChatApi['composerResources'] = {
    accept: unexpected,
    complete: unexpected,
    fail: unexpected,
    list: async draftId => [{ draftId, resourceId: 'folder', kind: 'directory', mimeType: '', name: 'Folder', sizeBytes: 0, state: 'importing' }],
    listSources: unexpected,
    onChanged: () => () => {},
    readText: unexpected,
    retry: unexpected,
    selectFiles: unexpected,
    selectSource: unexpected,
    selectSources: unexpected,
    selectSpaceFile: unexpected,
  }
  const { composerResources, composerModelInputIssue } = useTaskInputResources({
    activeSpace,
    api,
    drafts,
    models: { selectedModel: shallowRef(null), currentSelection: () => null },
    onError: unexpected,
    onLimitExceeded: unexpected,
    onLocalReferenceRejected: unexpected,
  })
  const editor = useTaskDraftEditor({
    drafts,
    draftScopeKey,
    resources: composerResources,
    lifecycle: { initialLoad: Promise.resolve(), hasCompletedInitialLoad: shallowRef(true) },
    restorationState,
    freshDraft,
    isClosing,
    onError: unexpected,
  })
  return { activeSpace, branch, drafts, editor, freshDraft, isClosing, restorationState, composerModelInputIssue, dispose: composerResources.dispose }
}

it('revalidates the actual referenced IDs and workspace, keeping branch drafts separate', async () => {
  const scope = effectScope()
  const { activeSpace, branch, editor, composerModelInputIssue, dispose } = scope.run(setup)!
  try {
    const update = (id: string, text: string) => editor.updateComposerContent(text, {
      type: 'doc',
      attrs: { panelResourceIds: [id] },
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    })
    update('folder', 'original')
    await nextTick()
    expect(editor.resources.value[0]?.resource.resourceId).toBe('folder')
    expect(composerModelInputIssue.value).toBeNull()
    activeSpace.value = {
      id: 'remote',
      name: 'Remote',
      icon: 'folder',
      iconColor: 'default',
      activeRunCount: 0,
      additionalDirectories: [],
      memoryScope: 'space_only',
      primaryDirectory: null,
      revokedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      wsl: { distributionId: crypto.randomUUID(), distributionName: 'Linux', uid: 1000, user: 'demo', home: '/home/demo' },
    }
    expect(composerModelInputIssue.value).toBe('local_file_reference')
    update('folder', 'revised')
    expect(composerModelInputIssue.value).toBe('local_file_reference')
    update('other', 'revised')
    expect(composerModelInputIssue.value).toBeNull()
    update('folder', 'revised')
    branch.value = 'another'
    expect(editor.hasUnsentContent.value).toBe(false)
    expect(composerModelInputIssue.value).toBeNull()
    branch.value = 'main'
    expect(editor.draft.value).toContain('revised')
    expect(composerModelInputIssue.value).toBe('local_file_reference')
  }
  finally {
    dispose()
    scope.stop()
  }
})

it('accepts early typing only for a fresh draft and isolates public content while closing', () => {
  const scope = effectScope()
  const { editor, drafts, restorationState, freshDraft, isClosing, dispose } = scope.run(setup)!
  try {
    restorationState.value = 'restoring'
    editor.updateComposerContent('blocked', null)
    expect(editor.hasUnsentContent.value).toBe(false)
    freshDraft.value = true
    editor.updateComposerContent('preserved', null)
    expect(editor.draft.value).toBe('preserved')
    expect(editor.content.value).not.toBe(drafts.content.value)
    expect(editor.content.value.body).not.toBe(drafts.content.value.body)
    restorationState.value = 'ready'
    isClosing.value = true
    editor.updateComposerContent('late', null)
    expect(editor.draft.value).toBe('preserved')
    isClosing.value = false
    editor.updateComposerContent('resumed', null)
    expect(editor.draft.value).toBe('resumed')
  }
  finally {
    dispose()
    scope.stop()
  }
})
