import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { LocalConversationTimelinePage, LocalMessage } from '@buddy-shared/conversation/conversationApi'
import { describe, expect, it, vi } from 'vitest'
import { createHistoryInputRestorer } from '../restoreHistoryInput'

const source = { conversationId: 'task', branchId: 'original', messageId: 'question' }
const message: LocalMessage = {
  id: 'question',
  role: 'user',
  runId: null,
  createdAt: '2026-01-01T00:00:00Z',
  conversationId: 'task',
  branchId: 'original',
  attachments: ['a', 'legacy'].map(attachmentId => ({ attachmentId, kind: 'text', name: 'same.txt', mimeType: 'text/plain', sizeBytes: 5, previewUrl: null })),
  content: { resourceSnapshots: [{ resourceId: 'r', attachmentId: 'a' }], userContent: {
    version: 1,
    panelResourceIds: ['r'],
    body: [{ type: 'paragraph', content: [{ type: 'resource_ref', resourceId: 'r' }, { type: 'actor_ref', actorId: 'member', name: 'Buddy' }, { type: 'resource_ref', resourceId: 'r' }] }],
  } },
}

function fixture(memberIds: string[] = ['member'], history = message) {
  const getNodeDetail = vi.fn(async (): Promise<LocalConversationTimelinePage> => ({ items: [{ ...history, kind: 'message' }], outputs: [], changeSets: [], runs: [], runEvents: [], nextCursor: null }))
  const selectSource = vi.fn(async (source: BuddyComposerSource) => 'resourceId' in source ? `new-${source.resourceId}` : 'new-legacy')
  const restore = createHistoryInputRestorer({ scope: () => ({ kind: 'conversation_branch', conversationId: 'task', branchId: 'target' }), draftId: () => 'draft', memberIds: () => memberIds, conversations: { getNodeDetail, get: vi.fn() }, selectSource })
  return { restore, getNodeDetail, selectSource }
}

describe('restore history input', () => {
  it('rebinds once per source on the destination branch, preserving repeated inline references and legacy panel attachments', async () => {
    const { restore, getNodeDetail, selectSource } = fixture()
    expect(await restore(source, () => true)).toMatchObject({ panelResourceIds: ['new-r', 'new-legacy'], body: [{ content: [{ type: 'resource_ref', resourceId: 'new-r' }, { type: 'actor_ref', actorId: 'member' }, { type: 'resource_ref', resourceId: 'new-r' }] }] })
    const origin = { ...source, branchId: 'target' }
    expect(getNodeDetail).toHaveBeenCalledWith({ ...origin, kind: 'question' })
    expect(selectSource.mock.calls).toEqual([[{ ...origin, resourceId: 'r' }, 'draft', []], [{ ...origin, attachmentId: 'legacy' }, 'draft', ['new-r']]])
  })

  it('rebinds a versioned desktop file by message identity without converting its path into a new selection', async () => {
    const localReference = { path: '/host/notes.txt', kind: 'file', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: 9 }
    const { restore, selectSource } = fixture([], {
      ...message,
      attachments: [],
      content: {
        resourceSnapshots: [{ resourceId: 'desktop', localReference, desktopVersion: 'a'.repeat(64) }],
        userContent: { version: 1, panelResourceIds: ['desktop'], body: [{ type: 'paragraph', content: [{ type: 'resource_ref', resourceId: 'desktop' }] }] },
      },
    })
    expect(await restore(source, () => true)).toMatchObject({
      panelResourceIds: ['new-desktop'],
      body: [{ content: [{ type: 'resource_ref', resourceId: 'new-desktop' }] }],
    })
    expect(selectSource.mock.calls).toEqual([[{ ...source, branchId: 'target', resourceId: 'desktop' }, 'draft', []]])
  })

  it('rejects other tasks and removed task members without binding resources', async () => {
    const { restore, getNodeDetail, selectSource } = fixture([])
    expect(await restore({ ...source, conversationId: 'other' }, () => true)).toBeNull()
    expect(getNodeDetail).not.toHaveBeenCalled()
    expect(await restore(source, () => true)).toBeNull()
    expect(selectSource).not.toHaveBeenCalled()
  })
})
