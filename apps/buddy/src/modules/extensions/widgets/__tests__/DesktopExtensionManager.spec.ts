// @vitest-environment jsdom
import type { ExtensionApi, ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { ExtensionContext } from '../../extensionContext'
import { extensionManifestSchema } from '@buddy-shared/extensions/extensionManifest'
import { NMessageProvider } from 'naive-ui'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { useProvideExtensionContext } from '../../extensionContext'
import { useExtensionOperations } from '../../state/useExtensionOperations'
import DesktopExtensionManager from '../DesktopExtensionManager.vue'

vi.hoisted(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  document.body.innerHTML = ''
})

function status(channel: boolean): ExtensionStatus {
  const manifest = extensionManifestSchema.parse({
    schemaVersion: 1,
    id: channel ? 'test.channel' : 'test.reader',
    name: channel ? 'Messenger' : 'Reader',
    version: '1.0.0',
    apiVersion: 5,
    engines: { lexora: '*' },
    entry: 'plugin.js',
    executionScope: 'service',
    permissions: channel ? { messageChannels: ['telegram-bot'] } : {},
    contributes: channel ? { messageChannels: [{ id: 'news', name: 'News', protocol: 'telegram-bot' }] } : {},
  })
  return { manifest, revision: 'first', enabled: true, compatible: true, development: false, pending: { manifest: { ...manifest, version: '1.1.0' }, revision: 'second' }, state: 'inactive', generation: null, error: null, activationMs: null, logs: [] }
}

async function mount(channel = true) {
  const installed = shallowRef([status(channel)])
  const enable = vi.fn(async () => {})
  const applyUpdate = vi.fn(async () => {})
  const api = { enable, applyUpdate, catalog: async () => ({ plugins: [] }) } as unknown as ExtensionApi
  const state = { api, installed, unavailable: shallowRef([]), installations: shallowRef([]), pendingActions: new Map(), error: shallowRef(''), ...useExtensionOperations(api, async () => {}) }
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ setup() {
    useProvideExtensionContext({ state, language: shallowRef('en-US'), workbench: shallowRef({ values: {} }), settingsLocation: () => null } as unknown as ExtensionContext)
    return () => h(NMessageProvider, null, { default: () => h(DesktopExtensionManager) })
  } })
  app.use(createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: DesktopExtensionManager }] }))
  app.mount(root)
  cleanup.push(() => app.unmount())
  await nextTick()
  const click = async (testId: string) => {
    root.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
    await nextTick()
  }
  const choose = async (label: string) => {
    const dialog = document.querySelector('[data-testid="extension-channel-revocation"]')!.closest('[role="dialog"]')!
    ;[...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === label)!.click()
    await nextTick()
  }
  return { click, choose, enable, applyUpdate, installed }
}

it('warns before disabling a channel or switching versions and ignores cancelled or stale confirmation', async () => {
  const f = await mount()
  await f.click('extension-disable')
  expect(document.body.textContent).toContain('saved connection credentials will be cleared')
  expect(f.enable).not.toHaveBeenCalled()
  await f.choose('Cancel')
  expect(f.enable).not.toHaveBeenCalled()
  await f.click('extension-apply-update')
  expect(f.applyUpdate).not.toHaveBeenCalled()
  f.installed.value = [{ ...status(true), revision: 'replaced' }]
  await f.choose('Update')
  expect(f.applyUpdate).not.toHaveBeenCalled()
  await f.click('extension-disable')
  await f.choose('Disable')
  expect(f.enable).toHaveBeenCalledWith('test.channel', false)
})

it('keeps the existing direct toggle for unrelated plugins', async () => {
  const f = await mount(false)
  await f.click('extension-disable')
  expect(document.querySelector('[data-testid="extension-channel-revocation"]')).toBeNull()
  expect(f.enable).toHaveBeenCalledWith('test.reader', false)
})
