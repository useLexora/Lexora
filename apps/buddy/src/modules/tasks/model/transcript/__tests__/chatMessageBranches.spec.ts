import type { LocalConversationBranch, LocalConversationTimelineItem } from '@buddy-shared/conversation/conversationApi'

import type { ChatAgentTurn } from '../chatStreamingMessage'
import { describe, expect, it } from 'vitest'
import { projectChatAgentTurnActions, projectChatMessageActions } from '../chatMessageActions'

import {
  projectChatMessageBranchNavigators,
  projectMessageBranchNavigators,
} from '../chatMessageBranches'
import { projectPersistedChatTranscriptRows } from '../chatTranscriptProjection'

describe('projectChatMessageBranchNavigators', () => {
  it('attaches assistant retry siblings to the final result after process narration', () => {
    const user = message('user-1', 'user', 'branch-root')
    const process = message('assistant-process', 'assistant', 'branch-retry', 'run-retry')
    const final = message('assistant-final', 'assistant', 'branch-retry', 'run-retry')
    const turn: ChatAgentTurn = {
      branchId: 'branch-retry',
      completedAt: '2026-08-20T00:00:03.000Z',
      finalMessageId: final.id,
      nodes: [{
        id: `process-text:${process.id}`,
        kind: 'text',
        messageId: process.id,
        phase: 'commentary',
        text: 'Preparing the retry result',
      }],
      processMessageIds: [process.id],
      usage: null,
      progress: null,
      reasoningLevel: null,
      runId: 'run-retry',
      startedAt: '2026-08-20T00:00:02.000Z',
      status: 'completed',
      triggeringMessageId: user.id,
    }
    const actual = projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows([user, process, final], [turn]),
      [
        branch('branch-root', null, null, 1),
        branch('branch-retry', 'branch-root', 'user-1', 2),
      ],
      'branch-retry',
    )

    expect(actual.get(turn.runId)).toEqual({
      activeBranchId: 'branch-retry',
      branchIds: ['branch-root', 'branch-retry'],
      count: 2,
      index: 2,
      nextBranchId: null,
      previousBranchId: 'branch-root',
    })
    expect(actual.has('assistant-process')).toBe(false)
    expect(actual.has('assistant-final')).toBe(false)
  })

  it('keeps repeated regenerations at the same message node in one version group', () => {
    const final = message('assistant-4', 'assistant', 'branch-retry-3')
    const turn: ChatAgentTurn = {
      branchId: final.branchId,
      completedAt: final.createdAt,
      finalMessageId: final.id,
      nodes: [],
      processMessageIds: [],
      usage: null,
      progress: null,
      reasoningLevel: null,
      runId: final.runId!,
      startedAt: final.createdAt,
      status: 'completed',
      triggeringMessageId: 'user-1',
    }
    const actual = projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows([
        message('user-1', 'user', 'branch-root'),
        message('actor-reply', 'assistant', 'branch-retry-3', 'actor-run'),
        final,
      ], [turn]),
      [
        branch('branch-root', null, null, 1),
        branch('branch-retry-1', 'branch-root', 'user-1', 2),
        branch('branch-retry-2', 'branch-root', 'user-1', 3),
        branch('branch-retry-3', 'branch-retry-2', 'user-1', 4),
      ],
      'branch-retry-3',
    )

    expect(actual.get(turn.runId)).toEqual({
      activeBranchId: 'branch-retry-3',
      branchIds: ['branch-root', 'branch-retry-1', 'branch-retry-2', 'branch-retry-3'],
      count: 4,
      index: 4,
      nextBranchId: null,
      previousBranchId: 'branch-retry-2',
    })
    expect(actual.has('actor-reply')).toBe(false)
    expect(projectChatMessageActions(message('actor-reply', 'assistant', 'branch-retry-3', 'actor-run'), false, false)).toMatchObject({ showCopy: true, showTime: true, showRegenerate: false })
    expect(projectChatMessageActions(final, false, false).showRegenerate).toBe(false)
    expect(projectChatAgentTurnActions(turn, false, true).showRegenerate).toBe(true)
  })

  it.each(['completed', 'failed', 'cancelled'] as const)('keeps retry navigation on a %s turn without a visible result', (status) => {
    const user = message('user-1', 'user', 'branch-root')
    const emptyFinal = {
      ...message('assistant-empty', 'assistant', 'branch-root', `run-${status}`),
      content: { text: '' },
    }
    const turn: ChatAgentTurn = {
      branchId: 'branch-root',
      completedAt: '2026-08-20T00:00:02.000Z',
      finalMessageId: status === 'failed' ? null : emptyFinal.id,
      nodes: [],
      processMessageIds: [],
      usage: null,
      progress: null,
      reasoningLevel: null,
      runId: `run-${status}`,
      startedAt: '2026-08-20T00:00:01.000Z',
      status,
      triggeringMessageId: user.id,
    }
    const actual = projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows(status === 'failed' ? [user] : [user, emptyFinal], [turn]),
      [
        branch('branch-root', null, null, 1),
        branch('branch-retry', 'branch-root', user.id, 2),
      ],
      'branch-root',
    )

    expect(actual.get(turn.runId)).toEqual({
      activeBranchId: 'branch-root',
      branchIds: ['branch-root', 'branch-retry'],
      count: 2,
      index: 1,
      nextBranchId: 'branch-retry',
      previousBranchId: null,
    })
    expect(projectChatAgentTurnActions(turn, false, true, true)).toEqual({ disabled: false, showCopy: status !== 'completed', showEdit: false, showFollowup: status === 'completed', showRegenerate: true, showTime: true })
    expect(projectChatAgentTurnActions(turn, false, false)).toEqual({ disabled: false, showCopy: false, showEdit: false, showFollowup: false, showRegenerate: false, showTime: false })
  })

  it('binds each input version to its own message even when the fork is hidden or outside the page', () => {
    const versions: LocalConversationBranch[] = [
      { ...branch('root', null, null, 1), navigation: { kind: 'input', inputId: 'first', forkBranchId: null, originalInputId: null } },
      { ...branch('draft', 'root', 'hidden', 2), navigation: { kind: 'empty' } },
      { ...branch('edit', 'root', 'hidden', 3), navigation: { kind: 'input', inputId: 'second', forkBranchId: 'root', originalInputId: 'original' } },
      { ...branch('again', 'edit', 'hidden', 4), navigation: { kind: 'input', inputId: 'third', forkBranchId: 'root', originalInputId: 'original' } },
    ]
    const project = (id: string, inputs: string[]) => projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows(inputs.map(input => message(input, 'user', id)), []),
      versions,
      id,
    )
    expect(project('root', ['first', 'original']).get('original')).toMatchObject({ index: 1, branchIds: ['root', 'edit', 'again'], nextBranchId: 'edit' })
    expect(project('edit', ['second']).get('second')).toMatchObject({ index: 2, previousBranchId: 'root', nextBranchId: 'again' })
    expect(project('again', ['third']).get('third')).toMatchObject({ index: 3, previousBranchId: 'edit' })
    expect(project('edit', ['later']).size).toBe(0)
    expect(project('draft', []).size).toBe(0)
  })

  it('keeps the existing retry control when the cut hides the next input and its versions', () => {
    const branches: LocalConversationBranch[] = [
      branch('root', null, null, 1),
      { ...branch('draft', 'root', 'hidden', 2), navigation: { kind: 'empty' } },
      { ...branch('edit', 'root', 'hidden', 3), navigation: { kind: 'input', inputId: 'changed', forkBranchId: 'root', originalInputId: 'original' } },
      { ...branch('retry', 'root', 'question', 4), navigation: { kind: 'reply', forkBranchId: 'root' } },
    ]
    const question = message('question', 'user', 'root')
    const hidden = { ...message('hidden', 'assistant', 'root', 'stopped'), content: { text: '' } }
    const stopped: ChatAgentTurn = {
      runId: 'stopped',
      branchId: 'root',
      triggeringMessageId: question.id,
      status: 'cancelled',
      startedAt: question.createdAt,
      completedAt: hidden.createdAt,
      finalMessageId: null,
      nodes: [],
      processMessageIds: [],
      usage: null,
      progress: null,
      reasoningLevel: null,
    }
    const rows = projectPersistedChatTranscriptRows([question, hidden], [stopped])
    const versions = projectChatMessageBranchNavigators(rows, branches, 'draft', [question, hidden])
    expect(versions.get('stopped')?.branchIds).toEqual(['root', 'retry'])
    expect(versions.get('question')?.branchIds).toEqual(['root', 'edit'])
    const otherPage = projectChatMessageBranchNavigators(rows, branches, 'draft', [question])
    expect([...otherPage.keys()]).toEqual(['stopped'])
  })

  it('keeps retries and edits after the same user message on independent controls', () => {
    const branches: LocalConversationBranch[] = [
      { ...branch('base', null, null, 1), navigation: { kind: 'input', inputId: 'question', forkBranchId: null, originalInputId: null } },
      { ...branch('edit', 'base', 'question', 2), navigation: { kind: 'input', inputId: 'changed', forkBranchId: 'base', originalInputId: 'followup' } },
      { ...branch('retry', 'base', 'question', 3), navigation: { kind: 'reply', forkBranchId: 'base' } },
    ]
    const followup = message('followup', 'user', 'base')
    const result = { runId: 'result', branchId: 'base', triggeringMessageId: 'question', status: 'completed' } as const
    const visible = projectMessageBranchNavigators([followup], [result], new Set([followup.id]), branches, 'base')
    expect(visible.get('result')?.branchIds).toEqual(['base', 'retry'])
    expect(visible.get('followup')?.branchIds).toEqual(['base', 'edit'])
    const later = message('later', 'user', 'retry')
    const page = projectMessageBranchNavigators([later], [], new Set([later.id]), branches, 'retry')
    expect(page.size).toBe(0)
  })

  it('attaches edited user-input siblings to the edited user message', () => {
    const actual = projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows([
        message('user-1', 'user', 'branch-root'),
        message('assistant-1', 'assistant', 'branch-root'),
        message('user-2-edited', 'user', 'branch-edit-2'),
      ], []),
      [
        branch('branch-root', null, null, 1),
        branch('branch-edit-1', 'branch-root', 'assistant-1', 2),
        branch('branch-edit-2', 'branch-root', 'assistant-1', 3),
      ],
      'branch-edit-2',
    )

    expect(actual.get('user-2-edited')).toEqual({
      activeBranchId: 'branch-edit-2',
      branchIds: ['branch-root', 'branch-edit-1', 'branch-edit-2'],
      count: 3,
      index: 3,
      nextBranchId: null,
      previousBranchId: 'branch-edit-1',
    })
    expect(actual.has('assistant-1')).toBe(false)
  })

  it('treats edited first inputs as sibling root branches', () => {
    const actual = projectChatMessageBranchNavigators(
      projectPersistedChatTranscriptRows([
        message('user-1-edited', 'user', 'branch-root-edit'),
      ], []),
      [
        branch('branch-root', null, null, 1),
        branch('branch-root-edit', null, null, 2),
      ],
      'branch-root-edit',
    )

    expect(actual.get('user-1-edited')).toEqual({
      activeBranchId: 'branch-root-edit',
      branchIds: ['branch-root', 'branch-root-edit'],
      count: 2,
      index: 2,
      nextBranchId: null,
      previousBranchId: 'branch-root',
    })
  })
})

function branch(
  id: string,
  parentBranchId: string | null,
  forkedFromMessageId: string | null,
  second: number,
): LocalConversationBranch {
  return {
    conversationId: 'conversation-1',
    createdAt: `2026-08-20T00:00:0${second}.000Z`,
    forkedFromMessageId,
    id,
    parentBranchId,
  }
}

function message(
  id: string,
  role: 'assistant' | 'user',
  branchId: string,
  runId = role === 'assistant' ? `run-${id}` : null,
): Extract<LocalConversationTimelineItem, { kind: 'message' }> {
  return {
    attachments: [],
    branchId,
    content: { text: id },
    conversationId: 'conversation-1',
    createdAt: '2026-08-20T00:00:00.000Z',
    id,
    kind: 'message',
    role,
    runId,
  }
}
