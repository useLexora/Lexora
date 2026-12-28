// @vitest-environment jsdom
import type { BrowserPasswordsApi } from '@buddy-shared/browser/browserPasswords'
import { NMessageProvider } from 'naive-ui'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import DesktopBrowserPasswordSettings from '../DesktopBrowserPasswordSettings.vue'

it('updates an open password list when other pages start or stop autofill, keeping both saved logins', async () => {
  const accounts = ['work', 'home'].map(username => ({ id: username, username, origin: 'https://example.test' }))
  const active = new Set<string>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(listener => listener())
  const api: BrowserPasswordsApi = {
    list: async () => accounts,
    settings: async () => ({ configured: true, enabled: true, authorized: [...active] }),
    onAutofillChanged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async change(command) {
      if (command.action !== 'revoke')
        throw new Error('Unexpected password change')
      active.delete(command.id)
      notify()
      return 'ok'
    },
    respond: vi.fn(),
    reveal: vi.fn(),
  }
  const app = createApp(() => h(NMessageProvider, null, {
    default: () => h(DesktopBrowserPasswordSettings, { language: 'zh-CN', api }),
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: {} }] })
  const root = document.body.appendChild(document.createElement('div'))
  app.use(router)
  await router.isReady()
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  const manage = () => root.querySelector<HTMLButtonElement>('[data-testid="browser-password-manage"]')
  const stops = () => document.querySelectorAll<HTMLButtonElement>('[data-testid="browser-password-revoke"]')
  await vi.waitFor(() => expect(manage()).not.toBeNull())
  manage()!.click()
  await nextTick()
  await vi.waitFor(() => expect(document.body.textContent).toContain('work'))
  expect(stops()).toHaveLength(0)
  active.add('work')
  active.add('home')
  notify()
  await vi.waitFor(() => expect(stops()).toHaveLength(2))
  expect(stops()[0]!.textContent).toContain('停止自动填入')
  stops()[0]!.click()
  await vi.waitFor(() => expect(stops()).toHaveLength(1))
  expect([...active]).toEqual(['home'])
  active.clear()
  notify()
  await vi.waitFor(() => expect(stops()).toHaveLength(0))
  expect(document.body.textContent).toContain('work')
  expect(document.body.textContent).toContain('home')
})
