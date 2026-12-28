import type { TaskAttentionState } from '../taskAttention'
import { DEFAULT_TASK_ATTENTION_PREFERENCES, TASK_ATTENTION_COLOR_TOKENS } from '@buddy-electron/shared/desktopApi'
import { describe, expect, it } from 'vitest'
import { collectSpaceAttentionKinds, resolveTaskAttentionKind, TASK_ATTENTION_CUSTOM_PALETTE, TASK_ATTENTION_CUSTOM_PALETTE_IDS, TASK_ATTENTION_LIGHTNESS_STOPS, TASK_ATTENTION_PALETTE_WHEEL, taskAttentionColor } from '../taskAttention'

const defaults = DEFAULT_TASK_ATTENTION_PREFERENCES

function state(patch: Partial<TaskAttentionState>): TaskAttentionState {
  return { activity: 'idle', ...patch }
}

describe('task attention styles', () => {
  it('resolves waiting states and unread results', () => {
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_approval' }), defaults)).toBe('approval')
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_answer' }), defaults)).toBe('answer')
    expect(resolveTaskAttentionKind(state({ unread: true, resultStatus: 'completed' }), defaults)).toBe('unread_completed')
    expect(resolveTaskAttentionKind(state({ unread: true, resultStatus: 'failed' }), defaults)).toBe('unread_failed')
  })

  it('stays quiet for work without a pending request or an unread result', () => {
    expect(resolveTaskAttentionKind(state({ activity: 'running' }), defaults)).toBeNull()
    expect(resolveTaskAttentionKind(state({ activity: 'idle' }), defaults)).toBeNull()
    expect(resolveTaskAttentionKind(state({ unread: false, resultStatus: 'failed' }), defaults)).toBeNull()
    expect(resolveTaskAttentionKind(state({ unread: true, resultStatus: null }), defaults)).toBeNull()
  })

  it('skips a disabled type instead of silencing the whole row', () => {
    const approvalOff = { ...defaults, approval: { enabled: false, color: 'warning' as const } }
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_approval' }), approvalOff)).toBeNull()
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_approval', unread: true, resultStatus: 'failed' }), approvalOff)).toBe('unread_failed')
    expect(resolveTaskAttentionKind(
      state({ unread: true, resultStatus: 'completed' }),
      { ...defaults, unread_completed: { enabled: false, color: 'success' } },
    )).toBeNull()
  })

  it('keeps the waiting colour while a pending request and an unread result coexist', () => {
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_answer', unread: true, resultStatus: 'completed' }), defaults)).toBe('answer')
    expect(resolveTaskAttentionKind(state({ activity: 'awaiting_approval', unread: true, resultStatus: 'failed' }), defaults)).toBe('approval')
  })

  it('maps the five theme palette tokens to CSS variables and passes custom hex colours through', () => {
    expect(TASK_ATTENTION_COLOR_TOKENS).toEqual(['success', 'warning', 'danger', 'violet', 'cyan'])
    expect(taskAttentionColor('warning')).toBe('var(--buddy-status-warning-text)')
    expect(taskAttentionColor('violet')).toBe('var(--buddy-data-violet)')
    expect(taskAttentionColor('cyan')).toBe('var(--buddy-data-cyan)')
    expect(taskAttentionColor('#7c5cff')).toBe('#7c5cff')
  })

  it('offers a vertical heatmap palette of twelve hue families across five lightness stops', () => {
    expect(TASK_ATTENTION_LIGHTNESS_STOPS).toEqual(['lightest', 'light', 'standard', 'dark', 'deepest'])
    expect(TASK_ATTENTION_CUSTOM_PALETTE.map(row => row.id)).toEqual([...TASK_ATTENTION_CUSTOM_PALETTE_IDS])
    expect(TASK_ATTENTION_CUSTOM_PALETTE.every(row => row.colors.length === TASK_ATTENTION_LIGHTNESS_STOPS.length)).toBe(true)
    const colors = TASK_ATTENTION_CUSTOM_PALETTE.flatMap(row => row.colors)
    expect(colors).toHaveLength(60)
    expect(new Set(colors).size).toBe(colors.length)
    expect(colors.every(color => /^#[\da-f]{6}$/i.test(color))).toBe(true)
    expect(TASK_ATTENTION_CUSTOM_PALETTE.filter(row => row.metal).map(row => row.id)).toEqual(['gold', 'silver', 'white', 'black'])
    expect(TASK_ATTENTION_PALETTE_WHEEL[0]).toBe(TASK_ATTENTION_PALETTE_WHEEL.at(-1))
  })

  it('folds folded-task pulses into their space row in urgency order and honours the merge switch', () => {
    const tasks = [
      { id: 'a', spaceId: 's1' },
      { id: 'b', spaceId: 's1' },
      { id: 'c', spaceId: 's2' },
      { id: 'd', spaceId: null },
    ]
    const states: Record<string, TaskAttentionState> = {
      a: state({ unread: true, resultStatus: 'completed' }),
      b: state({ activity: 'awaiting_approval' }),
      c: state({ activity: 'running' }),
      d: state({ activity: 'awaiting_answer' }),
    }
    const kinds = collectSpaceAttentionKinds(tasks, id => states[id]!, defaults)
    expect([...kinds.keys()]).toEqual(['s1'])
    expect(kinds.get('s1')).toEqual(['approval', 'unread_completed'])
    expect(collectSpaceAttentionKinds(tasks, id => states[id]!, { ...defaults, spaceMerge: false }).size).toBe(0)
    expect(collectSpaceAttentionKinds(tasks, id => states[id]!, { ...defaults, approval: { enabled: false, color: 'warning' } }).get('s1'))
      .toEqual(['unread_completed'])
  })
})
