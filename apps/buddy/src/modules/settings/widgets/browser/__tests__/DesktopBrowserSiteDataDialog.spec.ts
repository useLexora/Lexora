// @vitest-environment jsdom
import type { DesktopBrowserApi } from '@buddy-shared/browser/browserDesktopApi'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import DesktopBrowserSiteDataDialog from '../DesktopBrowserSiteDataDialog.vue'

const sites = [
  { host: 'shop.test', hostCookies: 2, domainCookies: 1, origins: [] },
  { host: 'elsewhere.test', hostCookies: 1, domainCookies: 0, origins: [] },
]
function mount() {
  const browser = {
    listSiteData: vi.fn<DesktopBrowserApi['listSiteData']>().mockResolvedValue(sites),
    clearSiteData: vi.fn<DesktopBrowserApi['clearSiteData']>().mockResolvedValue({ ok: true }),
  }
  const refresh = vi.fn()
  const app = createApp(() => h(NMessageProvider, null, { default: () => h(DesktopBrowserSiteDataDialog, {
    browser,
    language: 'zh-CN',
    onRefresh: refresh,
  }) }))
  const root = document.createElement('div')
  document.body.append(root)
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  return { browser, refresh }
}
function button(label: string) {
  return [...document.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent.trim()) === label)!
}
function list() {
  return document.querySelector('[data-testid="browser-site-list"]')
}
async function search(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder^="搜索域名"]')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await nextTick()
}

it('filters by host and distinguishes shared cookies before confirming or canceling a deletion', async () => {
  const { browser, refresh } = mount()
  await vi.waitFor(() => expect(list()?.textContent).toContain('elsewhere.test'))
  await search('SHOP')
  expect(list()?.textContent).not.toContain('elsewhere.test')
  button('清除共享 Cookie').click()
  await nextTick()
  expect(document.body.textContent).toContain('可能影响多个网站')
  button('取消').click()
  await nextTick()
  expect(browser.clearSiteData).not.toHaveBeenCalled()
  button('清除 Cookie').click()
  await nextTick()
  expect(document.body.textContent).toContain('保留共享域 Cookie 和网站存储')
  browser.listSiteData.mockResolvedValue([{ ...sites[0]!, hostCookies: 0 }])
  button('清除数据').click()
  await vi.waitFor(() => expect(list()?.textContent).toContain('共享 Cookie · 1'))
  expect(button('清除 Cookie')).toBeUndefined()
  expect(browser.clearSiteData).toHaveBeenCalledWith({ kind: 'hostCookies', host: 'shop.test' })
  expect(refresh).toHaveBeenCalledTimes(1)
})

it('allows clearing a missing site only by explicit HTTP(S) origin', async () => {
  const { browser } = mount()
  await vi.waitFor(() => expect(list()?.textContent).toContain('shop.test'))
  browser.listSiteData.mockResolvedValue([])
  button('刷新').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('暂无网站数据'))
  await search('https://shop.test/path?private=1')
  expect(button('清除网站数据')).toBeUndefined()
  await search('https://shop.test:8443')
  button('清除网站数据').click()
  await nextTick()
  expect(document.querySelector('[data-testid="browser-site-confirm"]')?.textContent).toContain('https://shop.test:8443')
  button('清除数据').click()
  await vi.waitFor(() => expect(browser.clearSiteData).toHaveBeenCalledWith({ kind: 'origin', origin: 'https://shop.test:8443' }))
})
