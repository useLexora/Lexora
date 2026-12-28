// @vitest-environment jsdom
import type { WorkbenchContext } from '@/workbench/browser/workbenchContext'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { clearActiveHeading, setActiveHeading } from '@/shared/ui/markdown/markdownActiveHeading'
import { workbenchKey } from '@/workbench/browser/workbenchContext'
import { resourceKey } from '@/workbench/common/workbench'
import DesktopFileOutline from '../DesktopFileOutline.vue'
import { setPinnedOutline } from '../outlinePinState'

vi.mock('@/platform/desktop/contentWindowOverlays', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    ContentWindowPopover: defineComponent({
      inheritAttrs: false,
      props: ['show'],
      emits: ['update:show'],
      setup(props, { slots, emit }) {
        return () => [
          h('span', { onClick: () => emit('update:show', !props.show) }, slots.trigger?.()),
          props.show ? slots.default?.() : null,
        ]
      },
    }),
    ContentWindowTooltip: defineComponent({
      props: ['show', 'delay', 'animated', 'keepAliveOnHover', 'trigger', 'placement'],
      setup(_, { slots }) {
        return () => h('span', { 'data-tooltip': '' }, [slots.trigger?.(), slots.default?.()])
      },
    }),
  }
})

vi.mock('naive-ui', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    NIcon: defineComponent({
      setup(_, { slots }) {
        return () => h('span', { class: 'n-icon' }, slots.default?.())
      },
    }),
    NSpin: defineComponent({
      setup: () => () => h('span', { 'data-spin': '' }),
    }),
    NVirtualList: defineComponent({
      props: ['items', 'itemSize', 'role'],
      setup(props, { slots, expose }) {
        const scrollTo = vi.fn()
        expose({ scrollTo })
        return () => h('div', { role: props.role }, props.items.map((item: unknown, index: number) => slots.default?.({ item, index })))
      },
    }),
  }
})

interface CopyState {
  incarnation: string
  contentVersion: number
  text: string
  loading: boolean
  etag: string
}

const resource = { scheme: 'file', id: 'outline-doc', data: { path: 'README.md' } }
const viewKey = 'view-outline'
const cleanups: Array<() => void> = []

function mountOutline(options: { viewKey?: string, path?: string, visible?: boolean } = {}) {
  const listeners = new Set<(event: unknown) => void>()
  const state = shallowRef<CopyState>({ incarnation: 'a', contentVersion: 1, text: '# One\n\n## Two\n', loading: false, etag: 'etag' })
  const visible = shallowRef(options.visible ?? true)
  const copies = {
    get: () => state.value,
    onDidChangeResource: () => (listener: (event: unknown) => void) => {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
  }
  const jumps: Array<{ line: number, column: number, length: number }> = []
  const root = document.body.appendChild(document.createElement('div'))
  const app = createApp({
    render: () => visible.value && h(DesktopFileOutline, {
      resource: { ...resource, id: options.path ?? resource.id, data: { path: options.path ?? resource.data.path } },
      viewKey: options.viewKey ?? viewKey,
      language: 'zh-CN',
      host: root,
      onJump: (location: { line: number, column: number, length: number }) => jumps.push(location),
    }),
  })
  app.provide(workbenchKey, { copies } as unknown as WorkbenchContext)
  app.mount(root)
  let unmounted = false
  const unmount = () => {
    if (unmounted)
      return
    unmounted = true
    app.unmount()
    root.remove()
    document.querySelectorAll('.file-outline').forEach(element => element.remove())
  }
  cleanups.push(unmount)
  return {
    root,
    state,
    jumps,
    visible,
    unmount,
    edit(text: string) {
      const previous = state.value
      state.value = { ...previous, contentVersion: previous.contentVersion + 1, text }
      for (const listener of listeners)
        listener({ kind: 'edited', copy: state.value, previous })
    },
  }
}

async function flush() {
  await nextTick()
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

function panel(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.file-outline')
  expect(element).not.toBeNull()
  return element!
}

function pin() {
  panel().querySelector<HTMLButtonElement>('[aria-label="固定大纲"]')!.click()
}

async function open(root: HTMLElement) {
  const trigger = root.querySelector<HTMLButtonElement>('button')!
  trigger.click()
  await flush()
  await nextTick()
  await flush()
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse())
    cleanup()
  clearActiveHeading(viewKey)
  setPinnedOutline(resourceKey(resource), null)
})

describe('file outline panel', () => {
  it('opens the current heading for keyboard navigation and returns focus to the trigger', async () => {
    setActiveHeading(viewKey, 1)
    const harness = mountOutline()
    await open(harness.root)
    const tree = panel().querySelector<HTMLElement>('[role=tree]')!
    expect(document.activeElement).toBe(tree)
    expect(tree.querySelector('[aria-current=location]')?.textContent).toContain('Two')
    tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flush()
    expect(harness.jumps).toEqual([{ line: 1, column: 3, length: 3 }])
    expect(document.activeElement).toBe(harness.root.querySelector('button'))
  })

  it('lists headings with line numbers and refreshes while the document changes', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const host = panel()
    let rows = host.querySelectorAll<HTMLElement>('[role=treeitem]')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('One')
    expect(rows[0]!.textContent).toContain('1')
    expect(rows[1]!.textContent).toContain('Two')
    expect(rows[1]!.textContent).toContain('3')

    harness.edit('# One\n\n## Two\n\n### Three\n')
    await new Promise(resolve => setTimeout(resolve, 180))
    await flush()
    rows = panel().querySelectorAll<HTMLElement>('[role=treeitem]')
    expect(rows).toHaveLength(3)
    expect(rows[2]!.textContent).toContain('Three')
    expect(rows[2]!.textContent).toContain('5')
  })

  it('only handles Escape inside the outline', async () => {
    const harness = mountOutline()
    await open(harness.root)
    pin()
    await flush()
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(panel().querySelector('[aria-label="取消固定"]')).not.toBeNull()
    panel().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
  })

  it('keeps opacity and pin state through temporary dismissal but releases the pin explicitly', async () => {
    const { root } = mountOutline()
    await open(root)
    const slider = () => panel().querySelector<HTMLInputElement>('input[type=range]')!
    slider().value = '0.65'
    slider().dispatchEvent(new Event('input', { bubbles: true }))
    pin()
    await flush()
    expect(slider().valueAsNumber).toBe(0.65)
    const trigger = root.querySelector<HTMLButtonElement>('button')!
    trigger.click()
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelector('[role=tree]')).toBeNull()
    await open(root)
    expect(slider().valueAsNumber).toBe(0.65)
    panel().querySelector<HTMLButtonElement>('[aria-label="取消固定"]')!.click()
    await flush()
    expect(slider().valueAsNumber).toBe(0.65)
    panel().querySelector<HTMLElement>('[role=treeitem]')!.click()
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('emits the heading location and closes after selecting an entry', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const rows = panel().querySelectorAll<HTMLElement>('[role=treeitem]')
    rows[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(harness.jumps).toEqual([{ line: 3, column: 4, length: 3 }])
    expect(document.querySelector('.file-outline')).toBeNull()
  })

  it('keeps the pinned panel and follows the current heading after navigation', async () => {
    const harness = mountOutline()
    await open(harness.root)
    pin()
    await flush()
    panel().querySelector<HTMLElement>('[role=treeitem]')!.click()
    await flush()
    expect(harness.jumps).toEqual([{ line: 1, column: 3, length: 3 }])
    setActiveHeading(viewKey, 1)
    await flush()
    expect(panel().querySelector('[aria-current=location]')?.textContent).toContain('Two')
  })

  it('scopes the pin to the document and hides it when the host is hidden', async () => {
    const first = mountOutline()
    await open(first.root)
    pin()
    await flush()
    first.visible.value = false
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
    first.unmount()
    const other = mountOutline({ path: 'docs/guide.md' })
    await flush()
    expect(other.root.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
    other.unmount()

    const restored = mountOutline({ viewKey: 'another-view' })
    await flush()
    expect(panel().querySelectorAll('[role=treeitem]')).toHaveLength(2)
    panel().querySelector<HTMLButtonElement>('[aria-label="取消固定"]')!.click()
    await flush()
    restored.unmount()
    mountOutline()
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
  })
})
