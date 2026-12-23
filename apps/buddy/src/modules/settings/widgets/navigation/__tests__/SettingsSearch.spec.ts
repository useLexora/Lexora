// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { builtinSettings } from '../../../model/builtinSettings'
import { SettingsRegistry } from '../../../model/settingsRegistry'
import SettingsSearch from '../SettingsSearch.vue'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('../../../state/useSettingsSearchNavigation', () => ({ useSettingsSearchNavigation: () => navigate }))

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  navigate.mockClear()
})

async function flush() {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

function isVisible(element: Element | null | undefined): boolean {
  if (!element?.isConnected)
    return false
  for (let current = element as HTMLElement | null; current; current = current.parentElement) {
    if (current.hidden || current.style.display === 'none' || current.style.visibility === 'hidden')
      return false
  }
  return true
}

function buttonByLabel(root: HTMLElement, label: string) {
  return Array.from(root.querySelectorAll('button')).find(button => button.getAttribute('aria-label') === label) ?? null
}

function mount(language: 'zh-CN' | 'en-US', labels: { open: string, close: string }) {
  const registry = new SettingsRegistry()
  registry.register('settings', builtinSettings)
  const modules = registry.modules.filter(module => module.category === 'general')
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    render: () => h(SettingsSearch, { language, modules }, {
      title: () => h('span', { 'data-testid': 'title-slot' }, language === 'zh-CN' ? '设置标题' : 'Settings title'),
      default: () => h('div', { 'data-testid': 'navigation-slot' }, 'navigation'),
    }),
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })

  const getInput = () => root.querySelector<HTMLInputElement>('input')
  const titleSlot = () => root.querySelector('[data-testid="title-slot"]')
  const navigationSlot = () => root.querySelector('[data-testid="navigation-slot"]')
  const openButton = () => buttonByLabel(root, labels.open)
  const closeButton = () => buttonByLabel(root, labels.close)

  async function openByClick() {
    openButton()!.click()
    await flush()
  }

  async function openByShortcut() {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }))
    await flush()
  }

  async function type(value: string) {
    const input = getInput()!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
  }

  async function key(key: string, init: KeyboardEventInit = {}) {
    getInput()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
    await flush()
  }

  function expectClosed() {
    expect(isVisible(titleSlot())).toBe(true)
    expect(isVisible(openButton())).toBe(true)
    expect(isVisible(getInput())).toBe(false)
  }

  function expectOpen() {
    expect(isVisible(titleSlot())).toBe(false)
    expect(isVisible(getInput())).toBe(true)
  }

  return {
    root,
    labels,
    getInput,
    titleSlot,
    navigationSlot,
    openButton,
    closeButton,
    openByClick,
    openByShortcut,
    type,
    key,
    expectClosed,
    expectOpen,
  }
}

const locales: Array<{
  language: 'zh-CN' | 'en-US'
  labels: { open: string, close: string }
}> = [
  { language: 'zh-CN', labels: { open: '搜索设置', close: '关闭搜索' } },
  { language: 'en-US', labels: { open: 'Search settings', close: 'Close search' } },
]

describe.each(locales)('settingsSearch ($language)', ({ language, labels }) => {
  it('shows only the title slot and search button by default, opens on click and exits on blank blur', async () => {
    const view = mount(language, labels)
    view.expectClosed()
    expect(isVisible(view.navigationSlot())).toBe(true)

    await view.openByClick()
    view.expectOpen()
    expect(document.activeElement).toBe(view.getInput())

    view.getInput()!.blur()
    await flush()
    view.expectClosed()
  })

  it('opens and focuses the input on Ctrl+F, and keeps non-blank blur and result clicks open', async () => {
    const view = mount(language, labels)
    await view.openByShortcut()
    view.expectOpen()
    expect(document.activeElement).toBe(view.getInput())

    await view.type(language === 'zh-CN' ? '面板' : '退出行为')
    const input = view.getInput()!
    input.blur()
    await flush()
    view.expectOpen()
    expect(view.getInput()!.value).toBe(language === 'zh-CN' ? '面板' : '退出行为')

    const option = view.root.querySelector<HTMLElement>('[role="option"]')!
    option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    option.click()
    await flush()

    expect(navigate).toHaveBeenCalledTimes(1)
    view.expectOpen()
    expect(view.getInput()!.value).toBe(language === 'zh-CN' ? '面板' : '退出行为')
  })

  it('protects IME composition and supports keyboard result selection', async () => {
    const view = mount(language, labels)
    await view.openByShortcut()
    await view.type('面板')
    const options = view.root.querySelectorAll('[role="option"]')
    expect(options.length).toBeGreaterThan(1)

    const input = view.getInput()!
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    await view.key('ArrowDown')
    await view.key('Enter')
    await view.key('Escape')
    expect(navigate).not.toHaveBeenCalled()
    view.expectOpen()
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await flush()

    await view.key('ArrowDown', { isComposing: true })
    await view.key('Enter', { isComposing: true })
    await view.key('Escape', { isComposing: true })
    await view.key('ArrowDown', { keyCode: 229 })
    await view.key('Enter', { keyCode: 229 })
    await view.key('Escape', { keyCode: 229 })

    expect(navigate).not.toHaveBeenCalled()
    view.expectOpen()
    expect(view.getInput()!.value).toBe('面板')
    expect(view.getInput()!.getAttribute('aria-activedescendant')).toBe(options[0]!.id)

    await view.key('ArrowDown')
    expect(view.getInput()!.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
    await view.key('ArrowUp')
    expect(view.getInput()!.getAttribute('aria-activedescendant')).toBe(options[0]!.id)
    await view.key('ArrowDown')
    await view.key('Enter')

    expect(navigate).toHaveBeenCalledTimes(1)
    view.expectOpen()
    expect(view.getInput()!.value).toBe('面板')
  })

  it('clears and exits on a single Escape and restores focus to the search button', async () => {
    const view = mount(language, labels)
    await view.openByClick()
    await view.type('面板')

    await view.key('Escape')
    view.expectClosed()
    expect(document.activeElement).toBe(view.openButton())

    await view.openByShortcut()
    expect(view.getInput()!.value).toBe('')

    await view.key('Escape')
    view.expectClosed()
    expect(document.activeElement).toBe(view.openButton())
  })

  it('exits and restores button focus via the labelled close button', async () => {
    const view = mount(language, labels)
    await view.openByClick()
    await view.type('面板')

    const close = view.closeButton()
    expect(close).not.toBeNull()
    expect(isVisible(close)).toBe(true)
    close!.click()
    await flush()

    view.expectClosed()
    expect(document.activeElement).toBe(view.openButton())

    await view.openByClick()
    expect(view.getInput()!.value).toBe('')
  })
})

it('keeps cross-language result navigation and empty-result feedback', async () => {
  const view = mount('en-US', { open: 'Search settings', close: 'Close search' })
  await view.openByClick()
  await view.type('退出行为')

  view.root.querySelector<HTMLElement>('[role="option"]')!.click()
  await flush()
  expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ target: 'settings.general.exitBehavior' }))

  await view.type('.*[missing]')
  expect(view.root.textContent).toContain('No settings found')
  expect(view.getInput()!.hasAttribute('aria-activedescendant')).toBe(false)
  view.expectOpen()
})
