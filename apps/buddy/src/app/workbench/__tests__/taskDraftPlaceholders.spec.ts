import { describe, expect, it } from 'vitest'
import { draftResource, taskResource } from '../taskResource'
import {
  collectOpenDraftPlaceholders,
  createDraftPlaceholderSummary,
  draftPlaceholderId,
  isDraftPlaceholderId,
  mergeDraftPlaceholders,
  parseDraftPlaceholderId,
} from '../taskDraftPlaceholders'

describe('taskDraftPlaceholders', () => {
  it('round-trips draft placeholder ids', () => {
    expect(draftPlaceholderId('abc')).toBe('draft:abc')
    expect(parseDraftPlaceholderId('draft:abc')).toBe('abc')
    expect(parseDraftPlaceholderId('abc')).toBeNull()
    expect(isDraftPlaceholderId('draft:abc')).toBe(true)
  })

  it('collects open main draft views and skips tasks / legacy drafts', () => {
    const placeholders = collectOpenDraftPlaceholders({
      a: { resource: draftResource('fresh', 'space-a'), location: 'main' },
      b: { resource: taskResource('conv'), location: 'main' },
      c: { resource: draftResource('global'), location: 'main' },
      d: { resource: draftResource('fresh', 'space-a'), location: 'context' },
      e: { resource: draftResource('other', null), location: 'main' },
    })
    expect(placeholders.map(item => item.id)).toEqual([
      draftPlaceholderId('fresh'),
      draftPlaceholderId('other'),
    ])
    expect(placeholders[0]?.spaceId).toBe('space-a')
    expect(placeholders[1]?.spaceId).toBeNull()
  })

  it('merges placeholders ahead of real tasks without duplicates', () => {
    const placeholder = createDraftPlaceholderSummary({ draftId: 'd1', spaceId: null, at: '2026-01-01T00:00:00.000Z' })
    const real = createDraftPlaceholderSummary({ draftId: 'ignored', spaceId: null, at: '2026-01-01T00:00:00.000Z' })
    const tasks = [{ ...real, id: 'conv-1', title: 'Real' }]
    expect(mergeDraftPlaceholders(tasks, [placeholder]).map(item => item.id)).toEqual([
      draftPlaceholderId('d1'),
      'conv-1',
    ])
    expect(mergeDraftPlaceholders(tasks, [])).toEqual(tasks)
  })
})
