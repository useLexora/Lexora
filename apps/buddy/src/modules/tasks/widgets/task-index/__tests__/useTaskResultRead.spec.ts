// @vitest-environment jsdom
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalTaskMarkState } from '@buddy-shared/conversation/taskMarkApi'
import type { TaskResultIntent } from '../../../contracts'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, expect, it, vi } from 'vitest'
import { effectScope, nextTick, shallowRef } from 'vue'
import { useTaskMarks } from '../../../state/task-index/useTaskMarks'
import { useTaskResultRead } from '../useTaskResultRead'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(cleanup => cleanup())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function fixture() {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const root = document.createElement('main')
  root.style.overflowY = 'auto'
  document.body.append(root)
  cleanups.push(() => root.remove())
  const bounds = (top: number, height = 20) => DOMRect.fromRect({ x: 0, y: top, width: 300, height })
  for (const ancestor of [root, document.body, document.documentElement])
    vi.spyOn(ancestor, 'getBoundingClientRect').mockImplementation(() => bounds(0, 300))
  function result(runId: string, top: number) {
    const element = document.createElement('p')
    element.dataset.taskResultRunId = runId
    root.append(element)
    const rect = vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() => bounds(top))
    return { element, move: (y: number) => rect.mockImplementation(() => bounds(y)) }
  }
  const a = result('old-A', 400)
  const b = result('latest-B', 70)
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: (_x: number, y: number) => [a, b].find(({ element }) => {
    const rect = element.getBoundingClientRect()
    return y >= rect.top && y <= rect.bottom
  })?.element ?? root })
  cleanups.push(() => Reflect.deleteProperty(document, 'elementFromPoint'))
  const unseenRunIds = shallowRef<ReadonlySet<string>>(new Set())
  const branchId = shallowRef('old-branch')
  const conversationId = shallowRef<string | null>('task')
  const resultIntent = shallowRef<TaskResultIntent | null>({
    conversationId: 'task',
    resultRunId: 'old-A',
    current: () => true,
    cancel: () => { resultIntent.value = null },
  })
  const state: LocalTaskMarkState = { conversationId: 'task', resultRunId: 'latest-B', unread: true, readRevision: 6, markId: null }
  const source = shallowRef(new Map([['task', state]]))
  const acknowledge = vi.fn(async (input: { resultRunId: string }) => input.resultRunId === 'latest-B' ? { ...state, unread: false, readRevision: 7 } : state)
  const gate = deferred<void>()
  const api = {
    list: async () => [],
    acknowledgeRunResult: acknowledge,
    create: async () => {
      await gate.promise
      return { id: 'mark' }
    },
  } as unknown as LocalChatApi['taskMarks']
  const scope = effectScope()
  const store = scope.run(() => {
    const store = useTaskMarks({ api, stateSource: source, conversations: shallowRef([]), ready: shallowRef(true), language: shallowRef('en-US') })
    useTaskResultRead({ root: shallowRef(root), branchId, conversationId, resultIntent, unseenRunIds, marks: () => store, disabled: shallowRef(false) })
    return store
  })!
  cleanups.push(() => scope.stop())
  async function frame() {
    await nextTick()
    const pending = [...frames.values()]
    frames.clear()
    pending.forEach(cb => cb(0))
    await nextTick()
  }
  function located() {
    resultIntent.value = { ...resultIntent.value!, location: { branchId: 'old-branch', triggeringMessageId: 'trigger-A' } }
  }
  return { a, b, root, acknowledge, branchId, unseenRunIds, resultIntent, store, gate, frame, located, visibility }
}

it('does not consume B while opening historical A; reads A once only when its result is foreground and actually visible', async () => {
  const f = fixture()
  await f.frame()
  window.dispatchEvent(new Event('focus'))
  await f.frame() // Awaiting the run lookup; B is already visible.
  f.located()
  await f.frame() // A has a rendered (virtual overscan) row but is clipped.
  f.visibility.mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  f.a.move(30)
  f.root.dispatchEvent(new Event('scroll'))
  await f.frame()
  window.dispatchEvent(new Event('blur'))
  f.visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  await f.frame()
  f.branchId.value = 'different-branch'
  window.dispatchEvent(new Event('focus'))
  await f.frame()
  expect(f.acknowledge).not.toHaveBeenCalled()
  f.branchId.value = 'old-branch'
  await f.frame()
  await vi.waitFor(() => expect(f.store.busy.value).toBe(false))
  f.root.dispatchEvent(new Event('scroll'))
  await f.frame()
  expect(f.acknowledge.mock.calls).toEqual([[{ conversationId: 'task', resultRunId: 'old-A', readRevision: 6 }]])
  expect(f.store.states.value.get('task')?.unread).toBe(true)
  f.resultIntent.value?.cancel()
  await f.frame()
  expect(f.acknowledge).toHaveBeenLastCalledWith({ conversationId: 'task', resultRunId: 'latest-B', readRevision: 6 })
})

it('a normal sidebar visit can consume a visible historical inbox result without clearing offscreen B or reading arbitrary history', async () => {
  const f = fixture()
  f.resultIntent.value = null
  f.a.move(30)
  f.b.move(400)
  await nextTick()
  window.dispatchEvent(new Event('focus'))
  await f.frame()
  expect(f.acknowledge).not.toHaveBeenCalled()
  f.unseenRunIds.value = new Set(['old-A'])
  await f.frame()
  await vi.waitFor(() => expect(f.store.busy.value).toBe(false))
  f.root.dispatchEvent(new Event('scroll'))
  await f.frame()
  expect(f.acknowledge.mock.calls).toEqual([[{ conversationId: 'task', resultRunId: 'old-A', readRevision: 6 }]])
  expect(f.store.states.value.get('task')?.unread).toBe(true)
})

it.each(['blur', 'scroll-away', 'cancel'])('rechecks the exact observation after a queued mutation (%s)', async (reason) => {
  const f = fixture()
  const busy = f.store.save({ name: 'Mark', color: '#3979d6', description: '' })
  f.located()
  f.a.move(30)
  await nextTick()
  window.dispatchEvent(new Event('focus'))
  await f.frame()
  if (reason === 'blur')
    window.dispatchEvent(new Event('blur'))
  else if (reason === 'scroll-away')
    f.a.move(400)
  else
    f.resultIntent.value = null
  f.gate.resolve()
  await busy
  await vi.waitFor(() => expect(f.store.busy.value).toBe(false))
  expect(f.acknowledge).not.toHaveBeenCalled()
})
