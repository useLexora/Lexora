// @vitest-environment jsdom
import type { LocalTaskMarkState } from '@buddy-shared/conversation/taskMarkApi'
import type { TaskActivity } from '@/modules/tasks/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import DesktopTaskRow from '../DesktopTaskRow.vue'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('../useTaskHistoryDrag', () => ({
  useTaskHistoryDrag: () => {},
}))

vi.mock('../useTaskMenuActions', () => ({
  useTaskMenuActions: () => ({ actions: { value: [] }, select: () => {} }),
}))

vi.mock('@/workbench/browser/useTaskTitleDrag', () => ({
  useTaskTitleDrag: () => ({
    pointerDown: () => {},
    dragStart: () => {},
    startPointer: () => {},
    startWindowDrag: () => {},
    native: { value: false },
  }),
}))

vi.mock('@/platform/desktop/contentWindows', () => ({
  contentWindows: { windows: { value: [] } },
}))

vi.hoisted(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  document.body.innerHTML = ''
})

function markState(patch: Partial<LocalTaskMarkState> = {}): LocalTaskMarkState {
  return { conversationId: 'task', markId: null, resultRunId: null, resultStatus: null, readRevision: 0, unread: false, ...patch }
}

async function mountRow(activity: TaskActivity, state: LocalTaskMarkState = markState()) {
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(DesktopTaskRow, {
      taskId: 'task',
      title: 'Task',
      active: false,
      activity,
      marks: [],
      markState: state,
      marksBusy: false,
      language: 'zh-CN',
      now: Date.parse('2026-12-25T00:00:00.000Z'),
      occurredAt: '2026-12-25T00:00:00.000Z',
    }),
  })
  app.mount(root)
  cleanups.push(() => app.unmount())
  await nextTick()
  const surface = root.querySelector<HTMLElement>('.desktop-task-row__surface')!
  return {
    kind: surface.dataset.attentionKind,
    pulsed: surface.classList.contains('is-attention'),
    color: surface.style.getPropertyValue('--task-attention-color'),
  }
}

it('pulses waiting rows in the warning colour', async () => {
  expect(await mountRow('awaiting_approval')).toEqual({ kind: 'approval', pulsed: true, color: 'var(--buddy-status-warning-text)' })
  expect(await mountRow('awaiting_answer')).toEqual({ kind: 'answer', pulsed: true, color: 'var(--buddy-status-warning-text)' })
})

it('pulses unseen finished and failed results in green and red', async () => {
  expect(await mountRow('idle', markState({ unread: true, resultRunId: 'run', resultStatus: 'completed' })))
    .toEqual({ kind: 'unread_completed', pulsed: true, color: 'var(--buddy-status-success-text)' })
  expect(await mountRow('idle', markState({ unread: true, resultRunId: 'run', resultStatus: 'failed' })))
    .toEqual({ kind: 'unread_failed', pulsed: true, color: 'var(--buddy-status-danger-text)' })
})

it('leaves read rows, running work and manually marked unread rows alone', async () => {
  expect(await mountRow('running')).toEqual({ kind: undefined, pulsed: false, color: '' })
  expect(await mountRow('idle', markState({ unread: true, resultRunId: 'run', resultStatus: null })))
    .toEqual({ kind: undefined, pulsed: false, color: '' })
  expect(await mountRow('idle', markState({ resultRunId: 'run', resultStatus: 'completed' })))
    .toEqual({ kind: undefined, pulsed: false, color: '' })
})
