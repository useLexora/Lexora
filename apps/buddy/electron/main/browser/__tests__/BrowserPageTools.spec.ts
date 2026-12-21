import type { DesktopBrowserChildTab } from '../../../../shared/browser/browserDesktopApi'
import type { BrowserHost } from '../BrowserHost'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { browserFindInputSchema } from '../../../../shared/browser/browserDesktopSchemas'
import { browserPageCommand } from '../../../../shared/browser/browserPageTools'
import { browserPageMenu } from '../browserPageMenu'
import { createFixture } from './browserHostFixture'

const source = 'https://source.test/document'
const link = 'https://target.test/report'
const params = { formControlType: 'none', isEditable: false, editFlags: { canCopy: true }, linkURL: link, selectionText: 'sample' } as const

async function visiblePage(tabId = 'tab') {
  const shortcuts: string[] = []
  const opened: DesktopBrowserChildTab[] = []
  const options: ConstructorParameters<typeof BrowserHost>[0] = {
    onPageShortcut: (_, command) => shortcuts.push(command),
    onChildTabOpened: child => opened.push(child),
  }
  const f = createFixture(options)
  const { host } = f
  onTestFinished(() => host.dispose())
  const { sessionId, pageId } = host.ensureSession(null, tabId)
  const requests: { text: string, forward: boolean, findNext: boolean }[] = []
  const page = Object.assign(f.webContents, {
    findInPage: (text: string, options: { forward: boolean, findNext: boolean }) => requests.push({ text, ...options }),
    stopFindInPage: vi.fn(),
  })
  await host.navigate(sessionId, source)
  host.setSurface({ sessionId, visible: true })
  const state = host.getState(sessionId)
  const identity = { sessionId, pageId, documentVersion: state.documentVersion! }
  return { host, page, identity, shortcuts, requests, opened, state }
}

describe('browser page tools', () => {
  it('limits keyboard routing to human keydown and an active search, and ignores modified or composing events', async () => {
    const { page, host, identity, shortcuts } = await visiblePage()
    const key = (key: string, control = false, type = 'keyDown') => {
      const event = { preventDefault: vi.fn() }
      page.emit('before-input-event', event, { key, control, type })
      return event.preventDefault.mock.calls.length
    }
    expect(key('Escape')).toBe(0)
    expect(key('l', true)).toBe(1)
    expect(key('r', true)).toBe(1)
    expect(key('F5')).toBe(1)
    expect(key('f', true, 'keyUp')).toBe(0)
    expect(key('f', true)).toBe(1)
    await host.findInPage({ ...identity, action: 'open' })
    expect(key('Escape')).toBe(1)
    expect(shortcuts).toEqual(['address', 'reload', 'reload', 'find', 'close-find'])
    const command = { meta: true, shift: false, control: false, alt: false, isComposing: false }
    expect(browserPageCommand('F', command, false)).toBe('find')
    expect(browserPageCommand('f', { ...command, isComposing: true }, false)).toBeUndefined()
    expect(browserPageCommand('l', { ...command, alt: true }, false)).toBeUndefined()
    expect(browserPageCommand('R', { ...command, shift: true }, false)).toBeUndefined()
    host.setSurface({ sessionId: identity.sessionId, visible: false })
    expect(key('F5')).toBe(0)
  })

  it('correlates final counts, cancels superseded results, supports reverse search and clears selection on close', async () => {
    const { page, host, identity, requests } = await visiblePage()
    const result = (requestId: number, finalUpdate: boolean, matches: number) => page.emit('found-in-page', {}, { requestId, finalUpdate, activeMatchOrdinal: 2, matches })
    await host.findInPage({ ...identity, action: 'open' })
    const first = host.findInPage({ ...identity, action: 'search', text: 'a' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    const second = host.findInPage({ ...identity, action: 'search', text: 'ab' })
    await expect(first).resolves.toBeNull()
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    result(1, true, 100)
    result(2, false, 7)
    result(2, true, 9)
    await expect(second).resolves.toEqual({ active: 2, matches: 9 })
    const previous = host.findInPage({ ...identity, action: 'previous', text: 'ab' })
    await vi.waitFor(() => expect(requests.at(-1)).toEqual({ text: 'ab', forward: false, findNext: false }))
    expect(requests[0]).toEqual({ text: 'a', forward: true, findNext: true })
    await host.findInPage({ ...identity, action: 'close' })
    await expect(previous).resolves.toBeNull()
    expect(page.stopFindInPage).toHaveBeenCalledWith('clearSelection')
    expect(page.focus).toHaveBeenCalledOnce()
    await expect(host.findInPage({ ...identity, action: 'search', text: 'x' })).rejects.toMatchObject({ code: 'BROWSER_CONTROL_REQUIRED' })
    expect(browserFindInputSchema.safeParse({ ...identity, action: 'close', text: 'unexpected' }).success).toBe(false)
    expect(browserFindInputSchema.safeParse({ ...identity, action: 'search', text: 'x'.repeat(2049) }).success).toBe(false)
  })

  it('expires searches on navigation and rejects commands targeting old pages and hidden surfaces', async () => {
    const { page, host, identity, requests } = await visiblePage()
    await host.findInPage({ ...identity, action: 'open' })
    const pending = host.findInPage({ ...identity, action: 'search', text: 'text' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    page.emit('did-start-navigation', {}, link, false, true)
    await expect(pending).resolves.toBeNull()
    expect(page.stopFindInPage).toHaveBeenCalledOnce()
    await expect(host.findInPage({ ...identity, action: 'open' })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    host.setSurface({ sessionId: identity.sessionId, visible: false })
    const version = host.getState(identity.sessionId).documentVersion!
    await expect(host.findInPage({ ...identity, documentVersion: version, action: 'open' })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
  })

  it('offers only context-appropriate actions and never exposes editable values or unsafe protocols', async () => {
    const { state } = await visiblePage()
    const labels = (overrides: Partial<Parameters<typeof browserPageMenu>[1]>) => browserPageMenu(state, { ...params, ...overrides }, 'zh-CN', () => {}).map(item => item.label)
    expect(labels({})).toEqual(expect.arrayContaining(['复制', '在新标签页打开链接', '复制链接地址', '用默认浏览器打开链接']))
    expect(labels({ linkURL: '', selectionText: '' })).toEqual(expect.arrayContaining(['刷新', '在网页中查找', '复制网页地址']))
    for (const context of [{ isEditable: true }, { formControlType: 'input-password' }, { formControlType: 'text-area' }] as const) {
      expect(labels(context).filter(label => label?.includes('复制') || label?.includes('打开'))).toEqual([])
    }
    for (const linkURL of ['javascript:alert(1)', 'file:///tmp/hidden', 'https://user:secret@target.test/', 'custom:example'])
      expect(labels({ linkURL }).filter(label => label?.includes('链接'))).toEqual([])
  })

  it('keeps the parent partition and task on manual child pages', async () => {
    const children: DesktopBrowserChildTab[] = []
    const { host } = createFixture({ onChildTabOpened: child => children.push(child) })
    onTestFinished(() => host.dispose())
    const { sessionId } = host.ensureSession(null, 'tab', 'current-task')
    await host.navigate(sessionId, source)
    host.setSurface({ sessionId, visible: true })
    const state = host.getState(sessionId)
    await host.openMenuLink(state, link)
    const child = children[0]!.state
    expect(host.getGuestDescriptor(child.sessionId).partition).toBe(host.getGuestDescriptor(sessionId).partition)
    expect(host.manualTabTask(child.sessionId)).toBe('current-task')
    expect(() => host.setManualTabTask(child.sessionId, 'other-task')).toThrow()
  })

  it('keeps right-click child tabs in the private partition and refuses stale or unsafe link targets', async () => {
    const { state, host, opened } = await visiblePage('incognito:private')
    const items = browserPageMenu(state, params, 'en-US', () => {})
    expect(items.some(item => item.label?.includes('default browser'))).toBe(false)
    await host.openMenuLink(state, 'file:///tmp/hidden')
    expect(opened).toEqual([])
    await host.openMenuLink(state, link)
    const child = opened[0]!
    expect(child.browserKey).toMatch(/^incognito:/)
    expect(child.state.profileMode).toBe('incognito')
    expect(host.getGuestDescriptor(child.state.sessionId).partition).toBe(host.getGuestDescriptor(state.sessionId).partition)
    expect(host.getState(child.state.sessionId).url).toBe(link)
    host.takeControl(state.sessionId)
    await host.openMenuLink(state, link)
    expect(opened).toHaveLength(1)
  })
})
