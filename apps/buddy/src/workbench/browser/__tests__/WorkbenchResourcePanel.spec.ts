// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, shallowRef } from 'vue'
import { ContributionRegistry } from '../../services/ContributionRegistry'
import { WorkbenchController } from '../../services/WorkbenchController'
import { useWorkbenchLaunchers } from '../useWorkbenchLaunchers'
import WorkbenchResourcePanel from '../WorkbenchResourcePanel.vue'

vi.hoisted(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

it('offers all tabs before the add button only while the strip overflows', async () => {
  const observers = new Set<ResizeObserverCallback>()
  vi.stubGlobal('ResizeObserver', class {
    private callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) { this.callback = callback }
    observe() { observers.add(this.callback) }
    unobserve() {}
    disconnect() { observers.delete(this.callback) }
  })
  Element.prototype.scrollIntoView = () => {}
  const element = document.createElement('div')
  document.body.append(element)
  const select = vi.fn()
  const close = vi.fn()
  const tabs = [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }, { id: 'c', title: 'Gamma' }]
  const app = createApp({ render: () => h(WorkbenchResourcePanel, {
    activeTabId: 'a',
    tabs,
    actions: [{ id: 'files', label: 'Files', disabled: false }],
    language: 'en-US',
    onSelectTab: select,
    onCloseTab: close,
  }) })
  app.mount(element)
  try {
    await nextTick()
    const strip = element.querySelector<HTMLElement>('.desktop-task-context-panel__tabs-scroll')!
    const trigger = () => element.querySelector<HTMLButtonElement>('[data-testid="resource-tabs-overflow"]')
    const menu = () => document.querySelector<HTMLElement>('[data-testid="resource-tabs-menu"]')
    let width = 420
    const available = () => width - (trigger()?.offsetWidth ?? 0)
    Object.defineProperties(strip, {
      clientWidth: { get: available },
      scrollWidth: { get: () => Math.max(available(), 380) },
    })
    async function resize(value: number) {
      width = value
      for (const notify of [...observers])
        notify([], {} as ResizeObserver)
      await nextTick()
      await nextTick()
    }
    await resize(420)
    expect(trigger()).toBeNull()
    await resize(240)
    expect(trigger()).toBeTruthy()
    expect(strip.classList.contains('fade-right')).toBe(true)
    expect(strip.classList.contains('fade-left')).toBe(false)
    strip.scrollLeft = 140
    strip.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(strip.classList.contains('fade-left')).toBe(true)
    expect(strip.classList.contains('fade-right')).toBe(false)
    const add = element.querySelector('[data-testid="context-add-tab"]')!
    expect(add.previousElementSibling?.contains(trigger())).toBe(true)
    trigger()!.click()
    await vi.waitFor(() => expect(menu()?.textContent).toContain('Gamma'))
    expect(menu()?.textContent).toContain('Alpha')
    expect(menu()?.textContent).toContain('Beta')
    const buttons = () => [...menu()!.querySelectorAll('button')]
    expect(menu()?.querySelector('[aria-current="true"]')?.textContent).toContain('Alpha')
    buttons()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement?.textContent).toBe('Beta')
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(trigger())
    trigger()!.click()
    await vi.waitFor(() => expect(trigger()?.getAttribute('aria-expanded')).toBe('true'))
    buttons()[3]!.click()
    expect(close).toHaveBeenCalledWith('b')
    expect(select).not.toHaveBeenCalled()
    buttons().find(button => button.textContent?.includes('Gamma'))!.click()
    expect(select).toHaveBeenCalledWith('c')
    expect(close).toHaveBeenCalledTimes(1)
    await nextTick()
    expect(trigger()?.getAttribute('aria-expanded')).toBe('false')
    Object.defineProperty(trigger()!, 'offsetWidth', { value: 32 })
    await resize(379)
    expect(trigger()).toBeTruthy()
    await resize(380)
    expect(trigger()).toBeNull()
  }
  finally {
    app.unmount()
    element.remove()
    vi.unstubAllGlobals()
  }
})

it('uses the same registered launcher list for the empty state and add menu, including withdrawal and disabled dispatch', async () => {
  Element.prototype.scrollIntoView = () => {}
  const registry = new ContributionRegistry()
  const controller = new WorkbenchController(registry)
  const selected: string[] = []
  registry.register('base', (scope) => {
    scope.command({ id: 'browser.open', label: 'Browser', execute() {} })
    scope.command({ id: 'disabled.open', label: 'Unavailable', enabled: () => false, execute() {} })
    scope.launcher({ id: 'browser', command: 'browser.open', label: 'Browser', icon: 'browser', order: -1 })
    scope.launcher({ id: 'disabled', command: 'disabled.open', label: 'Unavailable' })
  })
  const remove = registry.register('plugin', (scope) => {
    scope.command({ id: 'plugin.player.open', label: 'Player', execute() {} })
    scope.launcher({ id: 'plugin.player', command: 'plugin.player.open', label: 'Player', icon: { url: 'data:image/png;base64,a' } })
  })
  const active = shallowRef<string | null>(null)
  const element = document.createElement('div')
  document.body.append(element)
  const app = createApp({
    setup() {
      const { actions } = useWorkbenchLaunchers(controller)
      return () => h(WorkbenchResourcePanel, { activeTabId: active.value, tabs: active.value ? [{ id: 'open', title: 'Open' }] : [], actions: actions.value, language: 'en-US', onAdd: id => selected.push(id) })
    },
  })
  app.mount(element)
  try {
    const empty = [...element.querySelectorAll<HTMLButtonElement>('[data-testid^="task-context-open-"]')]
    expect(empty.map(button => button.textContent)).toEqual(['Browser', 'Unavailable', 'Player'])
    empty[1]!.click()
    empty[2]!.click()
    expect(selected).toEqual(['plugin.player'])
    active.value = 'open'
    await nextTick()
    element.querySelector<HTMLButtonElement>('[data-testid="context-add-tab"]')!.click()
    await vi.waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3))
    const menu = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(menu.map(button => button.textContent)).toEqual(empty.map(button => button.textContent))
    expect(menu[1]!.disabled).toBe(true)
    menu[1]!.click()
    expect(selected).toEqual(['plugin.player'])
    remove()
    await nextTick()
    expect([...document.querySelectorAll('[role="menuitem"]')].map(button => button.textContent)).toEqual(['Browser', 'Unavailable'])
    active.value = null
    await nextTick()
    expect([...element.querySelectorAll('[data-testid^="task-context-open-"]')].map(button => button.textContent)).toEqual(['Browser', 'Unavailable'])
  }
  finally {
    app.unmount()
    element.remove()
  }
})

it('can move a tab from the keyboard menu even when no resource is selected', async () => {
  const tabs = shallowRef([{ id: 'first', title: 'First' }, { id: 'second', title: 'Second' }])
  const element = document.createElement('div')
  document.body.append(element)
  const app = createApp({ render: () => h(WorkbenchResourcePanel, {
    activeTabId: null,
    tabs: tabs.value,
    actions: [],
    language: 'en-US',
    onMoveTab: (id, target) => {
      expect([id, target]).toEqual(['first', 'second'])
      tabs.value = tabs.value.toReversed()
    },
  }) })
  app.mount(element)
  try {
    const first = element.querySelector<HTMLButtonElement>('[role="tab"][tabindex="0"]')!
    first.focus()
    const press = (key: string, shiftKey = false) => first.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
    press('F10', true)
    await vi.waitFor(() => expect(document.querySelector('.n-dropdown-menu')?.textContent).toContain('Move Tab Right'))
    press('ArrowDown')
    press('ArrowDown')
    press('Enter')
    await vi.waitFor(() => expect([...element.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual(['Second', 'First']))
    expect(document.activeElement).toBe(first)
    expect(element.querySelector('[aria-selected="true"]')).toBeNull()
  }
  finally {
    app.unmount()
    element.remove()
  }
})

it('retains a resource surface while switching through an empty task scope', async () => {
  Element.prototype.scrollIntoView = () => {}
  const Surface = defineComponent({
    setup() {
      const expanded = shallowRef(false)
      return () => h('button', { 'data-directory-toggle': '', 'onClick': () => expanded.value = !expanded.value }, expanded.value ? 'Expanded directory' : 'Collapsed directory')
    },
  })
  const active = shallowRef<string | null>('files')
  const element = document.createElement('div')
  document.body.append(element)
  const app = createApp({ render: () => h(WorkbenchResourcePanel, { activeTabId: active.value, tabs: active.value ? [{ id: 'files', title: 'Files' }] : [], actions: [], language: 'en-US' }, { default: () => h(Surface) }) })
  app.mount(element)
  try {
    element.querySelector<HTMLButtonElement>('[data-directory-toggle]')!.click()
    active.value = null
    await nextTick()
    expect(element.querySelector<HTMLElement>('[role="tabpanel"]')!.style.display).toBe('none')
    active.value = 'files'
    await nextTick()
    expect(element.querySelector<HTMLElement>('[role="tabpanel"]')!.style.display).not.toBe('none')
    expect(element.querySelector('[data-directory-toggle]')!.textContent).toBe('Expanded directory')
  }
  finally {
    app.unmount()
    element.remove()
  }
})
