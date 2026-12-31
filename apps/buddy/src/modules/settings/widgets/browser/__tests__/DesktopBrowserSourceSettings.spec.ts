// @vitest-environment jsdom
import type { DesktopBrowserApi, LexoraConfigPatch } from '@buddy-electron/shared/desktopApi'
import { join } from 'node:path'
import { LexoraConfigStore } from '@buddy-electron/main/config/LexoraConfigStore'
import { lexoraConfigPatchSchema } from '@buddy-electron/shared/desktopApiSchemas'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import DesktopBrowserSettings from '../DesktopBrowserSettings.vue'

async function mount() {
  const directory = await createTemporaryDirectory('browser-source-settings-')
  const store = new LexoraConfigStore({ configPath: join(directory, 'config.toml') })
  const config = shallowRef(await store.read())
  const updateSettings = vi.fn(async (patch: LexoraConfigPatch) => {
    config.value = await store.update(lexoraConfigPatchSchema.parse(patch))
    return true
  })
  const revokeSource = vi.fn<DesktopBrowserApi['revokeSource']>().mockResolvedValue(undefined)
  const discoverForUser = vi.fn()
  const browser = {
    revokeSource,
    discoverForUser,
    downloadDirectory: async () => null,
    passwords: { settings: async () => ({ enabled: false, authorized: [] }), list: async () => [] },
    getDataSummary: async () => ({ cacheBytes: 0, cookieSiteCount: 0 }),
  } as unknown as DesktopBrowserApi
  const app = createApp(() => h(NMessageProvider, { duration: 0 }, {
    default: () => h(DesktopBrowserSettings, { config: config.value, language: 'zh-CN', error: null, browser, updateSettings }),
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] })
  app.use(router)
  await router.isReady()
  const root = document.body.appendChild(document.createElement('div'))
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const source = Array.from(root.querySelectorAll<HTMLElement>('.n-select')).find(element =>
    document.getElementById(element.getAttribute('aria-labelledby') ?? '')?.textContent === '引用网页时的首选浏览器',
  )!
  const revoke = Array.from(root.querySelectorAll('button')).find(element => element.textContent?.trim() === '选择浏览器…')!
  return { source, revoke, config, updateSettings, revokeSource, discoverForUser }
}

async function choose(trigger: HTMLElement, selector: string, label: string) {
  trigger.click()
  await nextTick()
  const item = () => Array.from(document.querySelectorAll<HTMLElement>(selector)).find(element => element.textContent?.trim() === label && !element.closest('[style*="display: none"]'))
  await vi.waitFor(() => expect(item()).toBeTruthy())
  item()!.click()
  await nextTick()
}

function messages() {
  return Array.from(document.querySelectorAll('.n-message')).map(element => element.textContent)
}

it('keeps the saved browser on failure and only changes the mention preference on retry, without discovering tabs', async () => {
  const { source, config, updateSettings, revokeSource, discoverForUser } = await mount()
  const saved = config.value.browser
  if (!('scrollTo' in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} })
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
    })
  }
  const save = Promise.withResolvers<boolean>()
  updateSettings.mockReturnValueOnce(save.promise)
  const select = () => source.querySelector<HTMLElement>('.n-base-selection')!
  await choose(select(), '.n-base-select-option', 'Firefox')
  expect(source.textContent).toContain('内置浏览器')
  expect(select().classList.contains('n-base-selection--disabled')).toBe(true)
  save.resolve(false)
  await vi.waitFor(() => expect(messages()).toEqual(['保存失败，已恢复原设置']))
  expect(source.textContent).toContain('内置浏览器')
  await choose(select(), '.n-base-select-option', 'Chromium')
  await vi.waitFor(() => expect(source.textContent).toContain('Chromium'))
  expect(config.value.browser).toEqual({ ...saved, preferredSource: 'chromium' })
  expect(discoverForUser).not.toHaveBeenCalled()
  expect(revokeSource).not.toHaveBeenCalled()
})

it('releases only the explicitly selected source, disables repeat requests and shows a safe failure with retry', async () => {
  const { revoke, revokeSource, discoverForUser, updateSettings } = await mount()
  const release = Promise.withResolvers<void>()
  const releaseFirefox = () => choose(revoke, '.n-dropdown-option-body', '撤销对 Firefox 标签页的接管')
  revokeSource.mockReturnValueOnce(release.promise)
  await releaseFirefox()
  expect(revokeSource.mock.calls).toEqual([['firefox']])
  expect(revoke.disabled).toBe(true)
  expect(messages()).toEqual([])
  release.reject(new Error('private browser details'))
  await vi.waitFor(() => expect(messages()).toEqual(['未能完成对 Firefox 标签页的撤销操作，请重试。']))
  expect(revoke.disabled).toBe(false)
  await releaseFirefox()
  await vi.waitFor(() => expect(messages()).toContain('已撤销对 Firefox 标签页的接管。'))
  expect(revokeSource.mock.calls).toEqual([['firefox'], ['firefox']])
  expect(discoverForUser).not.toHaveBeenCalled()
  expect(updateSettings).not.toHaveBeenCalled()
})
