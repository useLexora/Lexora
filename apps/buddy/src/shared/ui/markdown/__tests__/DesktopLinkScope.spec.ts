// @vitest-environment jsdom
import type { FileLinkMenuAction, FileLinkMenuProvider, WebLinkOpenMode } from '../fileLinkMenu'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { contentWindowScopeKey } from '@/platform/desktop/useContentWindowScope'
import DesktopLinkScope from '../DesktopLinkScope.vue'

vi.mock('naive-ui', () => vi.importActual('naive-ui/es/index.mjs'))

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).reverse().forEach(cleanup => cleanup()))

function mount(href: string, webLinkMenu?: FileLinkMenuProvider, doc = document) {
  const root = doc.createElement('div')
  const overlay = doc.createElement('div')
  doc.body.append(root, overlay)
  const identity = shallowRef({})
  const opened: [string, WebLinkOpenMode | undefined][] = []
  const app = createApp({
    render: () => h(DesktopLinkScope, {
      class: 'native-links',
      identity: identity.value,
      webLinkMenu,
      openWebLink: (url, mode) => opened.push([url, mode]),
    }, {
      default: () => h('a', { href }, [h('bdi', 'Article'), h('span', 'example.test')]),
    }),
  })
  app.provide(contentWindowScopeKey, { ownerDocument: shallowRef(doc), overlayTarget: shallowRef(overlay) })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
    overlay.remove()
  })
  const anchor = root.querySelector<HTMLAnchorElement>('.native-links > a')!
  const child = anchor.querySelector('bdi')!
  return {
    anchor,
    identity,
    opened,
    overlay,
    preview: () => overlay.querySelector('[data-link-preview]'),
    mouse: (type: string, options: MouseEventInit = {}) => !child.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...options })),
  }
}

describe('desktop link scope for native anchors', () => {
  it('previews the canonical origin before a bounded path without credentials, markup or bidi controls', async () => {
    const href = `https://trusted.test:secret@real.test:8443/read/\u202E<em>?q=${'x'.repeat(1000)}`
    const f = mount(href)
    f.mouse('mouseover')
    await nextTick()
    const preview = f.preview()!
    expect(preview.textContent).toMatch(/^https:\/\/real\.test:8443\/read\//)
    expect(preview.textContent).not.toMatch(/trusted|secret|\p{Bidi_Control}/u)
    expect(preview.textContent!.length).toBeLessThan(600)
    expect(preview.querySelector('em')).toBeNull()
    expect(f.opened).toEqual([])
    expect(f.mouse('click')).toBe(true)
    await nextTick()
    expect(f.preview()).toBeNull()
    expect(f.opened).toEqual([[href, 'default']])
  })

  it('uses the anchor URL for gestures and the context menu on nested link text', async () => {
    const href = 'https://example.test/path'
    const f = mount(href, async url => [{ key: 'copy', label: url }])
    expect(f.mouse('click', { metaKey: true })).toBe(true)
    expect(f.mouse('click', { altKey: true })).toBe(true)
    expect(f.mouse('auxclick', { button: 1 })).toBe(true)
    expect(f.mouse('auxclick', { button: 2 })).toBe(false)
    expect(f.opened).toEqual([[href, 'in-app-new-tab'], [href, 'system'], [href, 'in-app-new-tab']])
    f.anchor.focus()
    await nextTick()
    expect(f.preview()?.textContent).toBe(href)
    expect(f.mouse('contextmenu')).toBe(true)
    await vi.waitFor(() => expect(f.overlay.querySelector('[role="menuitem"]')?.textContent).toBe(href))
    expect(f.preview()).toBeNull()
    expect(f.overlay.querySelector('[role="menu"]')).not.toBeNull()
  })

  it('invalidates pending web actions on result replacement and keeps previews in the owning window', async () => {
    const frame = document.createElement('iframe')
    document.body.append(frame)
    cleanups.push(() => frame.remove())
    const doc = frame.contentDocument!
    const pending = Promise.withResolvers<readonly FileLinkMenuAction[]>()
    const f = mount('https://example.test/path', () => pending.promise, doc)
    f.mouse('mouseover')
    await nextTick()
    expect(f.preview()?.textContent).toBe('https://example.test/path')
    expect(document.querySelector('[data-link-preview]')).toBeNull()
    window.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(f.preview()).not.toBeNull()
    doc.defaultView!.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(f.preview()).toBeNull()
    expect(f.mouse('contextmenu')).toBe(true)
    f.identity.value = {}
    await nextTick()
    pending.resolve([{ key: 'stale', label: 'Stale menu' }])
    await pending.promise
    await nextTick()
    expect(doc.querySelector('[role="menu"]')).toBeNull()
    expect(f.opened).toEqual([])
  })
})
