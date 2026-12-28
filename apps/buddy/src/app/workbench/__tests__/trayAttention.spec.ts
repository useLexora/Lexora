import type { LocalTaskMarkState } from '@buddy-shared/conversation/taskMarkApi'
import { describe, expect, it } from 'vitest'
import { resolveTrayAttention } from '../trayAttention'

function markState(conversationId: string, overrides: Partial<LocalTaskMarkState> = {}): LocalTaskMarkState {
  return {
    conversationId,
    markId: null,
    resultRunId: null,
    resultStatus: null,
    readRevision: 1,
    unread: false,
    ...overrides,
  }
}

describe('resolveTrayAttention', () => {
  it('stays idle without pending tasks or unread results', () => {
    const activities = new Map([['a', 'idle' as const], ['b', 'running' as const]])
    const marks = new Map([
      ['a', markState('a')],
      ['b', markState('b', { unread: true, resultStatus: null })],
    ])
    expect(resolveTrayAttention(activities, marks)).toEqual({ count: 0, mention: false })
  })

  it('blinks the mention icon for pending approvals and answers', () => {
    const activities = new Map<string, 'idle' | 'running' | 'awaiting_approval' | 'awaiting_answer'>([
      ['a', 'awaiting_approval'],
      ['b', 'awaiting_answer'],
    ])
    expect(resolveTrayAttention(activities, new Map())).toEqual({ count: 2, mention: true })
  })

  it('counts unread completed and failed results as dot attention without mention', () => {
    const marks = new Map([
      ['done', markState('done', { unread: true, resultRunId: 'run-1', resultStatus: 'completed' })],
      ['failed', markState('failed', { unread: true, resultRunId: 'run-2', resultStatus: 'failed' })],
      ['read', markState('read', { unread: false, resultRunId: 'run-3', resultStatus: 'completed' })],
      ['plain-unread', markState('plain-unread', { unread: true, resultRunId: 'run-4', resultStatus: null })],
    ])
    expect(resolveTrayAttention(new Map(), marks)).toEqual({ count: 2, mention: false })
  })

  it('keeps mention when pending tasks and unread results coexist', () => {
    const activities = new Map([['pending', 'awaiting_approval' as const]])
    const marks = new Map([
      ['pending', markState('pending')],
      ['done', markState('done', { unread: true, resultRunId: 'run-1', resultStatus: 'completed' })],
    ])
    expect(resolveTrayAttention(activities, marks)).toEqual({ count: 2, mention: true })
  })
})
