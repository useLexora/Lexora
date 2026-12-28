// @vitest-environment jsdom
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

async function mountRow() {
  const menus: string[] = []
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(DesktopTaskSpaceRow, {
      expanded: true,
      language: 'zh-CN',
      pinMode: 'pin',
      space: space(),
      onMenu: (action: string) => menus.push(action),
    }),
  })
  app.mount(root)
  cleanups.push(() => app.unmount())
  await nextTick()
  return { root, menus }
}

it('places a new-task control at the end of the space-row actions and emits new-task', async () => {
  const { root, menus } = await mountRow()
  const actions = root.querySelector('.desktop-task-space-row__actions')
  expect(actions).not.toBeNull()
  // Dropdown wraps the more button; the new-task control must remain the rightmost action.
  const actionButtons = [...actions!.querySelectorAll<HTMLButtonElement>('button')]
  expect(actionButtons.at(-1)?.getAttribute('data-testid')).toBe('space-row-new-task')
  expect(actionButtons.at(-1)?.getAttribute('aria-label')).toBe('新任务')
  actionButtons.at(-1)!.click()
  await nextTick()
  expect(menus).toEqual(['new-task'])
})
