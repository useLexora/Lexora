// @vitest-environment jsdom
import type { BrowserSiteData } from '@buddy-shared/browser/browserData'
import type { DesktopBrowserState } from '@buddy-shared/browser/browserDesktopApi'
import type { TaskEnvironment } from '@/modules/tasks/taskContext'
import { deferred } from '@buddy-tests/deferred'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter, routerKey } from 'vue-router'
import { useProvideTaskEnvironment } from '@/modules/tasks/taskContext'
import DesktopBrowserToolbar from '../DesktopBrowserToolbar.vue'

vi.mock('@/modules/settings', () => ({
  useSettingsContext: () => ({ applicationSettings: { config: { value: { browser: { networkPermissions: {
    defaults: { access: 'allow', upload: 'deny', download: 'ask' },
    rules: [{ id: 'rule', pattern: 'shop.test', match: 'exact', access: 'deny', upload: 'ask', download: 'deny' }],
  } } } } } }),
}))

const origin = 'https://shop.test:8443'
function mount() {
  const page = shallowRef<DesktopBrowserState>({
    sessionId: 'session',
    pageId: 'page',
    conversationId: null,
    zoomFactor: 1.25,
    canGoBack: false,
    canGoForward: false,
    controlEpoch: 0,
    controller: 'human',
    error: null,
    profileMode: 'default',
    security: { kind: 'secure', origin },
    status: 'ready',
    title: '',
    url: `${origin}/private?token=secret`,
    visible: true,
  })
  const browser = {
    listSiteData: vi.fn(async (): Promise<BrowserSiteData[]> => [{ host: 'shop.test', hostCookies: 2, domainCookies: 1, origins: [origin] }]),
    passwords: { list: vi.fn(async () => [{ id: 'id', username: 'private-name', origin }]) },
    clearSiteData: vi.fn(async () => ({ ok: false, code: 'BROWSER_IN_USE' })),
  }
  const root = document.createElement('div')
  document.body.append(root)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/settings', name: 'desktop.settings.browser', component: {} }] })
  const app = createApp({ setup() {
    useProvideTaskEnvironment({ browser } as unknown as TaskEnvironment)
    return () => h(NMessageProvider, null, { default: () => h(DesktopBrowserToolbar, {
      address: page.value.url,
      state: page.value,
      language: 'zh-CN',
      busyAction: null,
      canDetach: true,
    }) })
  } })
  app.provide(routerKey, router)
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const open = async () => {
    root.querySelector<HTMLButtonElement>('button[data-testid="browser-security"]')!.click()
    await nextTick()
    return document.querySelector<HTMLElement>('[data-testid="browser-site-info"]')!
  }
  return { open, browser, page, router }
}

function button(panel: HTMLElement, label: string) {
  return [...panel.querySelectorAll('button')].find(item => item.textContent.trim() === label)!
}

it('shows the effective rules, scope and zoom, and passes only the regular HTTPS origin to settings', async () => {
  const { open, browser, router } = mount()
  const panel = await open()
  await vi.waitFor(() => expect(panel.textContent).toContain('本站 Cookie · 2'))
  expect(panel.textContent).toContain('125%')
  expect(panel.textContent).toContain('已阻止摄像头')
  expect(panel.textContent).toContain('访问网站始终拒绝')
  expect(panel.textContent).toContain('已保存 1 个账号')
  expect(panel.textContent).not.toMatch(/private|secret/)
  expect(browser.passwords.list).toHaveBeenCalledWith(origin)
  button(panel, '管理此网站的密码').click()
  await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ passwords: '1', origin }))
})

it('requires confirmation and displays an agent lock without claiming deletion', async () => {
  const { open, browser } = mount()
  const panel = await open()
  await vi.waitFor(() => expect(button(panel, '清除网站数据')).toBeTruthy())
  button(panel, '清除网站数据').click()
  await nextTick()
  expect(panel.textContent).toContain('保留共享域 Cookie')
  expect(browser.clearSiteData).not.toHaveBeenCalled()
  button(panel, '清除数据').click()
  await vi.waitFor(() => expect(panel.textContent).toContain('浏览器正在执行任务'))
  expect(browser.clearSiteData).toHaveBeenCalledWith({ kind: 'page', sessionId: 'session', pageId: 'page', origin })
})

it('closes on switching to private browsing, ignores stale counts and makes no regular requests from incognito', async () => {
  const { open, browser, page, router } = mount()
  const pending = deferred<BrowserSiteData[]>()
  browser.listSiteData.mockReturnValueOnce(pending.promise)
  await open()
  page.value = { ...page.value, profileMode: 'incognito' }
  await nextTick()
  expect(document.querySelector('[data-testid="browser-site-info"]')).toBeNull()
  const panel = await open()
  pending.resolve([{ host: 'shop.test', hostCookies: 93, domainCookies: 2, origins: [origin] }])
  await pending.promise
  await nextTick()
  expect(panel.textContent).toContain('无痕数据')
  expect(panel.textContent).not.toMatch(/93|清除网站数据|管理此网站的密码/)
  expect(browser.listSiteData).toHaveBeenCalledTimes(1)
  expect(browser.passwords.list).toHaveBeenCalledTimes(1)
  expect(router.currentRoute.value.query).toEqual({})
})

it('never queries passwords for HTTP and queries no site data during navigation', async () => {
  const { open, browser, page } = mount()
  page.value = { ...page.value, security: { kind: 'insecure', origin: 'http://shop.test' }, url: 'http://shop.test/' }
  await nextTick()
  const panel = await open()
  await vi.waitFor(() => expect(panel.textContent).toContain('本站 Cookie'))
  expect(panel.textContent).not.toContain('管理此网站的密码')
  page.value = { ...page.value, pendingUrl: `${origin}/new`, status: 'loading' }
  await nextTick()
  expect((await open()).textContent).toContain('正在加载网页')
  expect(browser.listSiteData).toHaveBeenCalledTimes(1)
  expect(browser.passwords.list).not.toHaveBeenCalled()
})
