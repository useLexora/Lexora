// @vitest-environment jsdom
import type { TaskAttentionMessageType } from '@buddy-electron/shared/desktopApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import DesktopTaskSpaceRow from '../DesktopTaskSpaceRow.vue'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('../useTaskHistoryDrag', () => ({
  useTaskHistoryDrag: () => {},
}))

vi.hoisted(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

const cleanups: (() => void)[] = []
beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true }))
})
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  document.body.innerHTML = ''
})

function space(): LocalSpace {
  return {
    id: 'space-home',
    name: 'Home',
    revokedAt: null,
    icon: 'folder',
    iconColor: 'default',
    activeRunCount: 0,
    additionalDirectories: [],
    primaryDirectory: null,
    memoryScope: 'space_only',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
  }
}

async function mountRow(options: { attentionKinds?: readonly TaskAttentionMessageType[] } = {}) {
  const menus: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(DesktopTaskSpaceRow, {
      expanded: true,
      language: 'zh-CN',
      pinMode: 'pin',
      space: space(),
      ...options,
      onMenu: (action: string) => menus.push(action),
    }),
  })
  app.mount(root)
  cleanups.push(() => app.unmount())
  await nextTick()
  return { root, menus, row: root.querySelector<HTMLElement>('.desktop-task-space-row')! }
}

it('pulses a folded space row with its merged colours and cycles them each breath', async () => {
  vi.useFakeTimers()
  try {
    const { row } = await mountRow({ attentionKinds: ['approval', 'unread_completed'] })
    expect(row.classList.contains('is-attention')).toBe(true)
    expect(row.dataset.attentionKinds).toBe('approval unread_completed')
    expect(row.querySelector('.desktop-task-space-row__attention')).not.toBeNull()
    expect(row.style.getPropertyValue('--task-attention-color')).toBe('var(--buddy-status-warning-text)')
    vi.advanceTimersByTime(1600)
    await nextTick()
    expect(row.style.getPropertyValue('--task-attention-color')).toBe('var(--buddy-status-success-text)')
    vi.advanceTimersByTime(1600)
    await nextTick()
    expect(row.style.getPropertyValue('--task-attention-color')).toBe('var(--buddy-status-warning-text)')
  }
  finally {
    vi.useRealTimers()
  }
})

it('keeps a single steady colour when reduced motion is requested', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media === '(prefers-reduced-motion: reduce)',
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }))
  vi.useFakeTimers()
  try {
    const { row } = await mountRow({ attentionKinds: ['approval', 'unread_completed'] })
    vi.advanceTimersByTime(3200)
    await nextTick()
    expect(row.style.getPropertyValue('--task-attention-color')).toBe('var(--buddy-status-warning-text)')
  }
  finally {
    vi.useRealTimers()
  }
})

it('leaves a space row without folded notifications unmarked', async () => {
  const { row } = await mountRow()
  expect(row.classList.contains('is-attention')).toBe(false)
  expect(row.getAttribute('data-attention-kinds')).toBeNull()
  expect(row.querySelector('.desktop-task-space-row__attention')).toBeNull()
})