import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalTaskMark, LocalTaskMarkState } from '@buddy-shared/conversation/taskMarkApi'
import { formatLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, shallowRef } from 'vue'
import { useTaskMarks } from '../useTaskMarks'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))
const custom: LocalTaskMark = { id: 'mark', name: '需要验证', description: '', color: '#3979d6', taskCount: 0, createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:00.000Z' }
function fixture(withSource = false) {
  let state: LocalTaskMarkState = { conversationId: 'a', markId: null, resultRunId: 'result', unread: true, readRevision: 0 }
  const api: LocalChatApi['taskMarks'] = {
    list: vi.fn(async () => [{ ...custom, taskCount: Number(state.markId === custom.id) }]),
    states: vi.fn(async () => [state]),
    create: async input => ({ ...custom, ...input }),
    update: async input => ({ ...custom, ...input }),
    delete: async () => true,
    assign: async (_id, markId) => state = { ...state, markId },
    clear: async (input) => {
      const read = input.resultRunId === state.resultRunId && input.readRevision === state.readRevision
      return state = { ...state, markId: null, unread: read ? false : state.unread, readRevision: state.readRevision + Number(read) }
    },
    acknowledgeRunResult: vi.fn(async input => input.resultRunId === state.resultRunId && input.readRevision === state.readRevision && state.unread
      ? state = { ...state, unread: false, readRevision: state.readRevision + 1 }
      : state),
    setRead: vi.fn(async (input) => {
      if (input.read && (input.resultRunId !== state.resultRunId || input.readRevision !== state.readRevision))
        return state
      return state = { ...state, unread: !input.read, readRevision: state.readRevision + 1 }
    }),
  }
  const scope = effectScope()
  const stateSource = withSource ? shallowRef<ReadonlyMap<string, LocalTaskMarkState>>(new Map([['a', state]])) : undefined
  const store = scope.run(() => useTaskMarks({ api, stateSource, conversations: shallowRef([]), activeConversationId: shallowRef('a'), ready: shallowRef(true), language: shallowRef('zh-CN') }))!
  cleanups.push(() => scope.stop())
  return { api, store, stateSource, getState: () => state, replace: (value: Partial<LocalTaskMarkState>) => state = { ...state, ...value } }
}

describe('task mark owner', () => {
  it('acknowledges only visible historical A while current B remains unread, coalescing duplicate observations', async () => {
    const f = fixture(true)
    const observation = { targeted: true, current: () => true }
    const first = f.store.readResult('a', 'old-A', 0, observation)
    const second = f.store.readResult('a', 'old-A', 0, observation)
    await Promise.all([first, second])
    expect(f.api.acknowledgeRunResult).toHaveBeenCalledTimes(1)
    expect(f.api.acknowledgeRunResult).toHaveBeenCalledWith({ conversationId: 'a', resultRunId: 'old-A', readRevision: 0 })
    expect(f.store.states.value.get('a')).toMatchObject({ resultRunId: 'result', unread: true, readRevision: 0 })
    expect(f.api.setRead).not.toHaveBeenCalled()
  })

  it.each(['cancel', 'manual-unread'])('does not dispatch a queued observation after %s', async (reason) => {
    const f = fixture(true)
    let current = true
    const read = f.store.readResult('a', 'result', 0, { targeted: true, current: () => current })
    if (reason === 'cancel')
      current = false
    else
      await f.store.setRead('a', false)
    await read
    expect(f.api.acknowledgeRunResult).not.toHaveBeenCalled()
    expect(f.getState().unread).toBe(true)
  })

  it('keeps the assignment version captured before waiting for an earlier operation', async () => {
    const f = fixture(true)
    f.replace({ assignmentRevision: 1, markId: 'mark' })
    f.stateSource!.value = new Map([['a', f.getState()]])
    const gate = deferred<void>()
    f.api.create = async (input) => {
      await gate.promise
      return { ...custom, ...input }
    }
    f.api.assign = async (_id, markId, expectedRevision) => {
      if (expectedRevision === undefined || expectedRevision !== f.getState().assignmentRevision)
        throw new Error('SOURCE_CHANGED')
      f.replace({ markId, assignmentRevision: expectedRevision + 1 })
      return f.getState()
    }
    const creating = f.store.save({ name: 'Other', description: '', color: '#3979d6' })
    const assigning = f.store.assign('a', null)
    f.replace({ assignmentRevision: 2 })
    f.stateSource!.value = new Map([['a', f.getState()]])
    gate.resolve()
    expect(await creating).toBe(true)
    expect(await assigning).toBe(false)
    expect(f.getState()).toMatchObject({ markId: 'mark', assignmentRevision: 2 })
  })

  it.each([
    { resultRunId: 'result', unread: false },
    { resultRunId: 'result', unread: true },
    { resultRunId: 'next', unread: true },
  ])('reconciles a stale visible read with the authoritative state %o', async (change) => {
    const f = fixture(true)
    await f.store.refresh()
    f.replace({ ...change, readRevision: 1 })
    vi.mocked(f.api.acknowledgeRunResult).mockRejectedValueOnce(new Error(formatLocalChatPublicError({ code: 'SOURCE_CHANGED', retryable: false })))
    await f.store.readResult('a', 'result', 0)
    expect(f.store.states.value.get('a')).toEqual(f.getState())
    expect(f.store.error.value).toBeNull()
    if (change.unread && change.resultRunId === 'result') {
      await f.store.readResult('a', 'result', 1)
      expect(f.getState().unread).toBe(true)
    }
  })

  it('keeps manual unread during a visit, reads it on a later visit, and clears both states without deleting the mark', async () => {
    const f = fixture()
    await f.store.refresh()
    await f.store.assign('a', 'mark')
    await f.store.setRead('a', false)
    const state = f.store.states.value.get('a')!
    await f.store.readResult('a', state.resultRunId!, state.readRevision)
    expect(f.store.states.value.get('a')).toMatchObject({ unread: true, markId: 'mark' })
    f.store.beginVisit('a')
    await f.store.readResult('a', state.resultRunId!, state.readRevision)
    expect(f.store.states.value.get('a')).toMatchObject({ unread: false, markId: 'mark' })
    await f.store.setRead('a', false)
    const before = f.store.states.value.get('a')!
    expect(await f.store.clear('a')).toBe(true)
    expect(f.store.states.value.get('a')).toEqual({ ...before, markId: null, unread: false, readRevision: before.readRevision + 1 })
    expect(f.store.items.value).toEqual([custom])
  })

  it('retains later manual unread queued behind a clear during the same visit', async () => {
    const f = fixture()
    await f.store.refresh()
    await f.store.assign('a', 'mark')
    const clearing = f.store.clear('a')
    const marking = f.store.setRead('a', false)
    await Promise.all([clearing, marking])
    const manual = f.store.states.value.get('a')!
    await f.store.readResult('a', manual.resultRunId!, manual.readRevision)
    expect(f.store.states.value.get('a')).toMatchObject({ markId: null, unread: true })
    f.store.beginVisit('a')
    await f.store.readResult('a', manual.resultRunId!, manual.readRevision)
    expect(f.store.states.value.get('a')?.unread).toBe(false)
  })

  it('uses the clear request snapshot without marking a later result as read', async () => {
    const f = fixture()
    await f.store.refresh()
    await f.store.assign('a', 'mark')
    const clearing = f.store.clear('a')
    f.replace({ resultRunId: 'new-result' })
    expect(await clearing).toBe(true)
    expect(f.store.states.value.get('a')).toMatchObject({ markId: null, unread: true, resultRunId: 'new-result' })
    expect(f.store.items.value).toEqual([custom])
  })

  it('keeps both states and reports a failed clear without changing the assignment count', async () => {
    const f = fixture()
    await f.store.refresh()
    await f.store.assign('a', 'mark')
    const before = f.store.states.value.get('a')!
    f.api.clear = async () => {
      throw new Error('clear failed')
    }
    expect(await f.store.clear('a')).toBe(false)
    expect(f.store.states.value.get('a')).toEqual(before)
    expect(f.store.items.value[0]?.taskCount).toBe(1)
    expect(f.store.busy.value).toBe(false)
    expect(f.store.error.value).toBeTruthy()
  })

  it('does not clear new results using the visible identity of a previous result', async () => {
    const f = fixture()
    await f.store.refresh()
    const previous = f.store.states.value.get('a')!
    f.replace({ resultRunId: 'new-result' })
    await f.store.refresh()
    await f.store.readResult('a', previous.resultRunId!, previous.readRevision)
    expect(f.store.states.value.get('a')).toMatchObject({ resultRunId: 'new-result', unread: true })
    await f.store.readResult('a', 'new-result', previous.readRevision)
    expect(f.store.states.value.get('a')?.unread).toBe(false)
  })

  it('rejects stale refresh snapshots while applying a mark and then recovers the current snapshot', async () => {
    const f = fixture()
    await f.store.refresh()
    const delayed = deferred<readonly LocalTaskMarkState[]>()
    const previous = f.getState()
    vi.mocked(f.api.states).mockReturnValueOnce(delayed.promise)
    const refresh = f.store.refresh()
    await f.store.assign('a', 'mark')
    delayed.resolve([previous])
    await refresh
    await vi.waitFor(() => expect(f.store.states.value.get('a')?.markId).toBe('mark'))
    await f.store.remove('mark')
    expect(f.store.items.value).toEqual([])
    expect(f.store.states.value.get('a')).toMatchObject({ markId: null, unread: true })
  })

  it('preserves a newer unread result when an earlier read receipt arrives after the page source updated', async () => {
    const f = fixture(true)
    await f.store.refresh()
    const delayed = deferred<LocalTaskMarkState>()
    const oldReceipt = { ...f.getState(), unread: false, readRevision: 1 }
    vi.mocked(f.api.acknowledgeRunResult).mockReturnValueOnce(delayed.promise)
    const reading = f.store.readResult('a', 'result', 0)
    await Promise.resolve()
    f.replace({ resultRunId: 'new-result', unread: true, readRevision: 1 })
    f.stateSource!.value = new Map([['a', f.getState()]])
    delayed.resolve(oldReceipt)
    await reading
    expect(f.store.states.value.get('a')).toEqual(f.getState())
    expect(f.store.states.value.get('a')).toMatchObject({ resultRunId: 'new-result', unread: true })
  })
})
