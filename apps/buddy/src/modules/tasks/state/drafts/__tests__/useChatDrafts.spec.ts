import type { LocalComposerDraft } from '@buddy-shared/conversation/composerApi'
import type { BuddyPermissionMode } from '@buddy-shared/permissions/permissionMode'

import { createBrowserTabQuote } from '@buddy-shared/browser/browserTabReference'
import { appendBuddyResourceQuote, createBuddyUserContent } from '@buddy-shared/conversation/buddyUserContent'
import { projectProductContent, restoreProductContent } from '@buddy-shared/productProtocol/content'
import { describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { createChatComposerContentFromText } from '@/modules/prompt-input'
import { useChatDrafts } from '../useChatDrafts'

describe('useChatDrafts', () => {
  it('uses the configured permission mode for newly created scopes but leaves existing drafts unchanged', () => {
    const targetKey = ref('global')
    const defaultPermissionMode = ref<BuddyPermissionMode>('policy_approval')
    const drafts = useChatDrafts({
      defaultPermissionMode: computed(() => defaultPermissionMode.value),
      onChange: vi.fn(),
      targetKey: computed(() => targetKey.value),
    })
    expect(drafts.executionProfile.value).toBe('workspace_write')

    defaultPermissionMode.value = 'full_access'
    expect(drafts.executionProfile.value).toBe('workspace_write')
    targetKey.value = 'space:space-1'
    expect(drafts.executionProfile.value).toBe('full_access')
    expect(drafts.approvalPolicy.value).toBe('policy')
  })

  it('owns a complete editor value per strict Draft scope', () => {
    const { drafts, targetKey } = createFixture()
    const globalId = drafts.draftId.value
    drafts.updateComposerContent('global text', createChatComposerContentFromText('global text'))
    drafts.setPermissionSettings({ approvalPolicy: 'manual', executionProfile: 'read_only' })
    targetKey.value = 'space:space-1'
    const spaceId = drafts.draftId.value
    drafts.updateComposerContent('space text', createChatComposerContentFromText('space text'))
    targetKey.value = 'global'

    expect(drafts.draftId.value).toBe(globalId)
    expect(drafts.draft.value).toBe('global text')
    expect(drafts.approvalPolicy.value).toBe('manual')
    expect(drafts.executionProfile.value).toBe('read_only')
    expect(drafts.load('space:space-1')).toMatchObject({ draftId: spaceId })
    expect(drafts.snapshot('space:space-1').content).toEqual(createBuddyUserContent('space text'))
  })

  it('opens the saved edit at its exact parent without overwriting branch input or newer edits', () => {
    const { drafts, targetKey } = createFixture()
    const remote = runtimeDraft({
      scope: { kind: 'message_edit', conversationId: 'task', branchId: 'parent', userMessageId: 'source' },
      draftId: 'saved-edit',
      revision: 3,
      content: { ...createBuddyUserContent('Revised input'), panelResourceIds: ['image-1'] },
    })
    targetKey.value = 'conversation:task:sibling'
    expect(drafts.openSavedEdit(remote)).toBe(false)
    targetKey.value = 'conversation:task:parent'
    drafts.updateComposerContent('Other unsent input', null)
    const ordinary = drafts.snapshot(targetKey.value)
    expect(drafts.openSavedEdit(remote)).toBe(true)
    const editor = drafts.editorKey.value
    expect(drafts.targetKey.value).toBe('message-edit:task:parent:source')
    expect(drafts.content.value).toEqual(remote.content)
    expect(drafts.openSavedEdit(remote)).toBe(true)
    expect(drafts.editorKey.value).toBe(editor)
    drafts.updateComposerContent('Newer local change', null)
    expect(drafts.openSavedEdit(remote)).toBe(false)
    expect(drafts.draft.value).toBe('Newer local change')
    expect(drafts.snapshot(targetKey.value)).toEqual(ordinary)
  })

  it('clears and retargets exactly the persisted snapshot acknowledged by Runtime', () => {
    const { drafts, targetKey } = createFixture()
    drafts.updateComposerContent('sent', createChatComposerContentFromText('sent'))
    const submitted = drafts.snapshot('global')
    drafts.confirmOpen(submitted, runtimeDraft({
      content: submitted.content,
      draftId: submitted.draftId,
      revision: 0,
    }))
    const editorKey = drafts.editorKey.value

    expect(drafts.acknowledgeSend({
      committedRevision: 1,
      draftId: submitted.draftId,
      sourceRevision: 0,
    }, 'conversation:conversation-1:branch-1')).toBe(true)
    targetKey.value = 'conversation:conversation-1:branch-1'

    expect(drafts.draftId.value).toBe(submitted.draftId)
    expect(drafts.draft.value).toBe('')
    expect(drafts.editorKey.value).not.toBe(editorKey)
    expect(drafts.snapshot(targetKey.value).revision).toBe(1)
  })

  it.each([false, true])('retargets an independent draft without recreating its committed identity, edited during send: %s', (edited) => {
    const targetKey = ref('draft:independent')
    const drafts = useChatDrafts({ targetKey: computed(() => targetKey.value), onChange: () => {} })
    drafts.updateComposerContent('sent', createChatComposerContentFromText('sent'))
    const submitted = drafts.snapshot(targetKey.value)
    drafts.confirmOpen(submitted, runtimeDraft({ content: submitted.content, draftId: submitted.draftId, revision: 0 }))
    if (edited)
      drafts.updateComposerContent('next message', createChatComposerContentFromText('next message'))
    expect(drafts.acknowledgeSend({ committedRevision: 1, draftId: submitted.draftId, sourceRevision: 0 }, 'conversation:one:branch')).toBe(!edited)
    expect(drafts.draftId.value).toBe('independent')
    expect(drafts.listSnapshots().map(snapshot => [snapshot.targetKey, snapshot.draftId])).toEqual([['conversation:one:branch', 'independent']])
    targetKey.value = 'conversation:one:branch'
    expect(drafts.draft.value).toBe(edited ? 'next message' : '')
    expect(drafts.snapshot(targetKey.value).revision).toBe(1)
  })

  it('confirms equal model selections despite different property insertion order', () => {
    const { drafts } = createFixture()
    const modelSelection = {
      modelId: 'model-1',
      providerId: 'provider-1',
      reasoning: null,
      serviceTier: null,
    }
    drafts.setModelSelection({
      serviceTier: modelSelection.serviceTier,
      reasoning: modelSelection.reasoning,
      providerId: modelSelection.providerId,
      modelId: modelSelection.modelId,
    })
    const submitted = drafts.snapshot('global')
    drafts.confirmSave(submitted, {
      ...runtimeDraft({ content: submitted.content, draftId: submitted.draftId, revision: 1 }),
      modelSelection,
    })

    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(true)
  })

  it('confirms a browser tab after product persistence reorders its target keys, but not a different tab or document', () => {
    const { drafts, targetKey } = createFixture()
    targetKey.value = 'conversation:task:branch'
    const browser = { generation: 0, instanceId: 'session', source: 'chromium' } as const
    const target = { browser, referenceId: 'document', tabId: 't111122223333' }
    const quote = createBrowserTabQuote({ ...target, browser: { ...browser, capabilities: ['read'] }, title: 'Example' }, 'Example', 'Original tab')
    const { content } = appendBuddyResourceQuote(createBuddyUserContent('Read'), quote)
    drafts.setUserContent(content)
    const submitted = drafts.snapshot(targetKey.value)
    const projected = projectProductContent(submitted.content, () => ({ resourceId: 'page', title: 'Example' }))
    const restored = restoreProductContent(projected, () => ({ ...quote, source: { ...quote.source, target } }))
    expect(restored).toEqual(content)
    drafts.confirmSave(submitted, runtimeDraft({
      content: restored,
      draftId: submitted.draftId,
      revision: 1,
      scope: { kind: 'conversation_branch', conversationId: 'task', branchId: 'branch' },
    }))
    expect(drafts.isPersisted(drafts.snapshot(targetKey.value))).toBe(true)
    for (const replacement of [
      { ...target, referenceId: 'new-document' },
      { ...target, tabId: 't444455556666' },
      { ...target, browser: { ...browser, generation: 3 } },
    ]) {
      drafts.setUserContent(restoreProductContent(projected, () => ({ ...quote, source: { ...quote.source, target: replacement } })))
      expect(drafts.isPersisted(drafts.snapshot(targetKey.value))).toBe(false)
    }
  })

  it('ignores object key order inside a view locator, not the order of its coordinates', () => {
    const { drafts } = createFixture()
    const input = (points: { x: number, y: number }[], page: number | null = 0) => appendBuddyResourceQuote(createBuddyUserContent(), {
      id: 'view',
      text: 'Selection',
      source: { kind: 'view', provider: 'extension:example', title: 'View', target: { document: { page, preview: false } } },
      locator: { version: 1, data: { points } },
    }).content
    const points = [{ x: 0, y: 1 }, { x: 4, y: 3 }]
    drafts.setUserContent(input([{ y: 1, x: 0 }, { y: 3, x: 4 }]))
    const submitted = drafts.snapshot('global')
    drafts.confirmSave(submitted, runtimeDraft({ content: input(points), draftId: submitted.draftId, revision: 1 }))
    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(true)
    drafts.setUserContent(input(points, null))
    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(false)
    drafts.setUserContent(input(points.toReversed()))
    expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(false)
  })

  it.each(['model', 'provider', 'reasoning', 'serviceTier', 'content', 'resourceOrder'] as const)(
    'preserves a real %s change while an earlier save is being confirmed',
    (change) => {
      const { drafts } = createFixture()
      const modelSelection = {
        modelId: 'model-1',
        providerId: 'provider-1',
        reasoning: null,
        serviceTier: null,
      }
      drafts.setModelSelection(modelSelection)
      drafts.setUserContent({ ...createBuddyUserContent('original'), panelResourceIds: ['resource-1', 'resource-2'] })
      const submitted = drafts.snapshot('global')
      switch (change) {
        case 'model':
          drafts.setModelSelection({ ...modelSelection, modelId: 'model-2' })
          break
        case 'provider':
          drafts.setModelSelection({ ...modelSelection, providerId: 'provider-2' })
          break
        case 'reasoning':
          drafts.setModelSelection({ ...modelSelection, reasoning: 'high' })
          break
        case 'serviceTier':
          drafts.setModelSelection({ ...modelSelection, serviceTier: 'priority' })
          break
        case 'content':
          drafts.setUserContent(createBuddyUserContent('edited while saving'))
          break
        case 'resourceOrder':
          drafts.setUserContent({ ...submitted.content, panelResourceIds: ['resource-2', 'resource-1'] })
          break
      }
      const edited = drafts.snapshot('global')
      drafts.confirmSave(submitted, {
        ...runtimeDraft({ content: submitted.content, draftId: submitted.draftId, revision: 1 }),
        modelSelection,
      })

      expect(drafts.isPersisted(drafts.snapshot('global'))).toBe(false)
      expect(drafts.snapshot('global')).toMatchObject({
        content: edited.content,
        modelSelection: edited.modelSelection,
      })
    },
  )

  it('drops every branch Draft owned by a deleted conversation', async () => {
    const { drafts, targetKey } = createFixture()
    targetKey.value = 'conversation:conversation-1:branch-1'
    const first = drafts.draftId.value
    targetKey.value = 'conversation:conversation-1:branch-2'
    const second = drafts.draftId.value

    await drafts.discardConversation('conversation-1')

    expect(drafts.listSnapshots().map(snapshot => snapshot.draftId)).not.toContain(first)
    expect(drafts.listSnapshots().map(snapshot => snapshot.draftId)).not.toContain(second)
  })

  it.each([false, true])('moves only the committed edit Draft to its branch when navigation is %s', (navigate) => {
    const { drafts, targetKey } = createFixture()
    targetKey.value = 'conversation:conversation-1:branch-1'
    drafts.updateComposerContent('ordinary pending input', createChatComposerContentFromText('ordinary pending input'))
    const ordinaryDraft = drafts.snapshot(targetKey.value)
    const editKey = 'message-edit:conversation-1:branch-1:user-1'
    drafts.beginIsolated(editKey, createBuddyUserContent('edited message'))
    const submitted = drafts.snapshot(editKey)
    drafts.confirmOpen(submitted, runtimeDraft({
      content: submitted.content,
      draftId: submitted.draftId,
      revision: 2,
      scope: {
        branchId: 'branch-1',
        conversationId: 'conversation-1',
        kind: 'message_edit',
        userMessageId: 'user-1',
      },
    }), true)

    const otherFollowup = 'message-followup:another-conversation:another-branch:another-answer'
    if (navigate) {
      targetKey.value = 'conversation:another-conversation:another-branch'
      drafts.resumeIsolated(otherFollowup)
      drafts.updateComposerContent('new target input', null)
    }

    expect(drafts.completeIsolated({
      committedRevision: 3,
      draftId: submitted.draftId,
      sourceRevision: 2,
    }, 'conversation:conversation-1:branch-2', editKey)).toBe(true)
    expect(drafts.listSnapshots().map(draft => draft.targetKey)).not.toContain(editKey)
    if (navigate) {
      expect(drafts.targetKey.value).toBe(otherFollowup)
      expect(drafts.draft.value).toBe('new target input')
    }
    targetKey.value = 'conversation:conversation-1:branch-2'
    expect(drafts.draft.value).toBe('')
    targetKey.value = 'conversation:conversation-1:branch-1'
    expect(drafts.draftId.value).toBe(ordinaryDraft.draftId)
    expect(drafts.draft.value).toBe('ordinary pending input')
  })
})

function createFixture() {
  const targetKey = ref('global')
  const drafts = useChatDrafts({
    onChange: vi.fn(),
    targetKey: computed(() => targetKey.value),
  })
  return { drafts, targetKey }
}

function runtimeDraft(
  input: Pick<LocalComposerDraft, 'content' | 'draftId' | 'revision'> & Partial<Pick<LocalComposerDraft, 'scope'>>,
): LocalComposerDraft {
  return {
    ...input,
    executionConfig: {
      approvalPolicy: 'policy',
      executionProfile: 'workspace_write',
    },
    modelSelection: null,
    scope: input.scope ?? { kind: 'global' },
    updatedAt: '2026-09-06T00:00:00.000Z',
  }
}
