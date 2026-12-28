// @vitest-environment jsdom
import type { WorkbenchContext } from '@/workbench/browser/workbenchContext'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { clearActiveHeading, setActiveHeading } from '@/shared/ui/markdown/markdownActiveHeading'
import { workbenchKey } from '@/workbench/browser/workbenchContext'
import DesktopFileOutline from '../DesktopFileOutline.vue'
import { setOutlineDocumentPinned } from '../outlinePinState'

vi.mock('@/platform/desktop/contentWindowOverlays', async () => {
  const { defineComponent, h } = await import('vue')
  return {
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
    render: () => h(DesktopFileOutline, {
      resource: { ...resource, data: { ...resource.data, path: options.path ?? 'README.md' } },
      viewKey: options.viewKey,
      language: 'zh-CN',
      visible: visible.value,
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

function toolbar(host: HTMLElement): HTMLElement {
  return host.querySelector<HTMLElement>('[data-outline-toolbar]')!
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
  setOutlineDocumentPinned('file:::README.md', false)
  setOutlineDocumentPinned('file:::docs/guide.md', false)
})

describe('trigger of the file outline', () => {
  it('uses the table of contents SVG resource, keeps the tooltip text out of the button', () => {
    const harness = mountOutline()
    const trigger = harness.root.querySelector<HTMLButtonElement>('button')!
    expect(trigger.getAttribute('aria-label')).toBe('显示目录')
    expect(trigger.textContent?.trim()).toBe('')
    expect(trigger.querySelector('svg')).toBeNull()
    const icons = trigger.querySelectorAll<HTMLElement>('.desktop-icon')
    expect(icons).toHaveLength(1)
    expect(icons[0]!.style.getPropertyValue('--desktop-icon-mask')).toContain('table-of-contents')
    expect(harness.root.querySelector('[data-tooltip]')?.textContent).toContain('显示目录')
  })
})

describe('file outline panel', () => {
  it('offers pin, drag and opacity controls without an update button', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const host = panel()
    const bar = toolbar(host)
    expect(bar.querySelectorAll('button')).toHaveLength(2)
    const slider = bar.querySelector<HTMLInputElement>('input[type=range]')!
    expect(slider.min).toBe('0.35')
    expect(slider.max).toBe('1')
    expect(bar.textContent).toContain('固定显示')
    expect(bar.textContent).toContain('拖拽移动')
    expect(bar.textContent).toContain('透明度')
    expect(host.textContent).not.toContain('更新目录')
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

  it('stays open on outside clicks while pinned and closes once unpinned', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const pin = toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!
    pin.click()
    await flush()
    expect(pin.getAttribute('aria-pressed')).toBe('true')

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    await flush()
    expect(document.querySelector('.file-outline')).not.toBeNull()

    pin.click()
    await flush()
    expect(pin.getAttribute('aria-pressed')).toBe('false')
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
  })

  it('captures the pointer while dragging and clamps the panel inside the window', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const host = panel()
    const handle = toolbar(host).querySelectorAll<HTMLButtonElement>('button')[1]!
    const capture = vi.fn()
    const release = vi.fn()
    Object.assign(handle, {
      setPointerCapture: capture,
      releasePointerCapture: release,
      hasPointerCapture: () => true,
    })

    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 60 }))
    expect(capture).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 4_000, clientY: 4_000 }))
    await flush()
    expect(host.style.left).toBe('1016px')
    expect(host.style.top).toBe('760px')

    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 4_000, clientY: 4_000 }))
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('applies the opacity slider without blocking pointer input', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const host = panel()
    const slider = toolbar(host).querySelector<HTMLInputElement>('input[type=range]')!
    slider.value = '0.5'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(host.style.opacity).toBe('0.5')
    expect(host.style.pointerEvents).toBe('')
  })

  it('emits the heading location and closes after selecting an entry', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const rows = panel().querySelectorAll<HTMLElement>('[role=treeitem]')
    rows[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(harness.jumps).toEqual([{ line: 3, column: 1, length: 3 }])
    expect(document.querySelector('.file-outline')).toBeNull()
  })

  it('keeps the pinned panel open after selecting an entry', async () => {
    const harness = mountOutline()
    await open(harness.root)
    const pin = toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!
    pin.click()
    await flush()
    const rows = panel().querySelectorAll<HTMLElement>('[role=treeitem]')
    rows[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(harness.jumps).toEqual([{ line: 1, column: 1, length: 3 }])
    expect(document.querySelector('.file-outline')).not.toBeNull()
    expect(pin.getAttribute('aria-pressed')).toBe('true')
  })

  it('marks the heading reported by the document view as current', async () => {
    setActiveHeading(viewKey, 1)
    const harness = mountOutline({ viewKey })
    await open(harness.root)
    const rows = panel().querySelectorAll<HTMLElement>('[role=treeitem]')
    expect(rows[1]!.getAttribute('aria-current')).toBe('location')
    expect(rows[1]!.classList.contains('is-current')).toBe(true)
    expect(rows[0]!.getAttribute('aria-current')).toBeNull()
  })
})

describe('pinned state anchored to the document', () => {
  it('reopens the pinned panel when the same document mounts again', async () => {
    const first = mountOutline()
    await open(first.root)
    const pin = toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!
    pin.click()
    await flush()
    expect(pin.getAttribute('aria-pressed')).toBe('true')
    first.unmount()
    expect(document.querySelector('.file-outline')).toBeNull()

    mountOutline({ viewKey: 'view-outline-reopened' })
    await flush()
    await new Promise(resolve => setTimeout(resolve, 30))
    await flush()
    const host = panel()
    expect(toolbar(host).querySelectorAll<HTMLButtonElement>('button')[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelectorAll('[role=treeitem]')).toHaveLength(2)
  })

  it('keeps the pinned document independent from other documents', async () => {
    const first = mountOutline()
    await open(first.root)
    toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!.click()
    await flush()
    first.unmount()

    const other = mountOutline({ path: 'docs/guide.md' })
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
    expect(other.root.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')
  })

  it('hides the pinned panel while the file view is hidden and shows it again afterwards', async () => {
    const harness = mountOutline()
    await open(harness.root)
    toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!.click()
    await flush()
    expect(document.querySelector('.file-outline')).not.toBeNull()

    harness.visible.value = false
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
    expect(harness.root.querySelector('button')!.getAttribute('aria-expanded')).toBe('false')

    harness.visible.value = true
    await flush()
    await flush()
    expect(document.querySelector('.file-outline')).not.toBeNull()
    expect(toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!.getAttribute('aria-pressed')).toBe('true')
  })

  it('drops the anchor when the panel is closed explicitly', async () => {
    const first = mountOutline()
    await open(first.root)
    const pin = toolbar(panel()).querySelectorAll<HTMLButtonElement>('button')[0]!
    pin.click()
    await flush()
    pin.click()
    await flush()
    expect(pin.getAttribute('aria-pressed')).toBe('false')
    first.unmount()

    mountOutline({ viewKey: 'view-outline-again' })
    await flush()
    expect(document.querySelector('.file-outline')).toBeNull()
  })
})
