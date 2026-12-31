// @vitest-environment jsdom
import type { DesktopUpdateApi, DesktopUpdateCheckResult, DesktopUpdateState } from '@buddy-electron/shared/desktopUpdates'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { join } from 'node:path'
import { LexoraConfigStore } from '@buddy-electron/main/config/LexoraConfigStore'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { NDialogProvider, NMessageProvider } from 'naive-ui'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { useDesktopUpdates, useProvideDesktopUpdates } from '@/modules/updates'
import { DesktopUpdateHost } from '@/modules/updates/ui'
import DesktopAboutSettings from '../DesktopAboutSettings.vue'
import DesktopUpdateSettings from '../DesktopUpdateSettings.vue'

const version = '0.28.0'
const result: DesktopUpdateCheckResult = { currentVersion: '0.27.1', latestVersion: version, status: 'update_available', releaseUrl: `https://github.com/useLexora/Lexora/releases/tag/v${version}`, releaseNotes: '' }
const ready = { status: 'ready', mode: 'restart', reason: 'system-package', version, progressPercent: 100 } as const
const failed = { version, outcome: 'failed', reason: 'application-running', unread: true } as const
const manualInstallation = { version, command: 'install fixture', packageName: 'fixture.deb', packagePath: '/test/fixture.deb', manager: 'apt' }
const notice = '[data-testid="update-installation-result"]'
const dialog = '.desktop-update-dialog'
const cleanups: (() => void)[] = []

afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function button(scope: string, name: string) {
  const match = Array.from(document.querySelectorAll<HTMLButtonElement>(`${scope} button`)).find(node => node.textContent?.trim() === name)
  if (!match)
    throw new Error(`Missing button ${name} in ${scope}`)
  return match
}

async function fixture(overrides: Partial<DesktopUpdateState> = {}, language: BuddyLocale = 'zh-CN', visible = true) {
  const directory = await createTemporaryDirectory('update-about-')
  const config = await new LexoraConfigStore({ configPath: join(directory, 'config.toml') }).read()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visible ? 'visible' : 'hidden')
  vi.spyOn(document, 'hasFocus').mockReturnValue(visible)
  let state: DesktopUpdateState = {
    channel: 'stable',
    checking: false,
    checkFailed: false,
    enabled: false,
    revision: 1,
    lastCheckedAt: 100,
    lastSuccessfulCheckAt: 100,
    notification: null,
    reminderDueAt: null,
    ignoredVersion: null,
    result,
    delivery: ready,
    ...overrides,
  }
  let change = (_next: DesktopUpdateState) => {}
  function publish(patch: Partial<DesktopUpdateState>) {
    state = { ...state, ...patch, revision: state.revision + 1 }
    change(state)
  }
  const seen: (string | null | undefined)[] = []
  const check = vi.fn(async () => {
    publish({ checkFailed: false, checkFailure: null, result })
    return result
  })
  const install = vi.fn(async () => {
    publish({ delivery: { ...ready, status: 'installing' } })
    await nextTick()
    publish({ delivery: ready })
  })
  const api: DesktopUpdateApi = {
    getState: async () => state,
    onChanged: (listener) => {
      change = listener
      return () => {}
    },
    acknowledge: async (action) => {
      if (action.action === 'installation-seen' && action.version === state.installation?.version) {
        seen.push(document.querySelector(`${notice}, [data-testid="update-installation-failure"]`)?.textContent)
        publish({ installation: { ...state.installation, unread: false } })
      }
      return state
    },
    install,
    download: async () => {},
    cancelDownload: async () => {},
    openPackage: async () => {},
    openDownloadDirectory: async () => {},
    getCacheSummary: async () => ({ files: 0, bytes: 0 }),
    clearCache: async () => {},
    takeReminder: async () => state.reminderDueAt == null ? null : state.result,
  }
  const appApi = { checkForUpdates: check, updates: api }
  vi.stubGlobal('lexoraDesktop', { app: appApi, clipboard: { writeText: async () => {} }, localChat: { chat: { onRunEvent: () => () => {} } } })
  const store = useDesktopUpdates(appApi)
  await store.load()
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup() {
      useProvideDesktopUpdates(store)
      return () => h(NMessageProvider, { duration: 0 }, { default: () => h(NDialogProvider, null, {
        default: () => [
          h(DesktopUpdateHost, { language }),
          h(DesktopAboutSettings, { language, appInfo: null }),
          h(DesktopUpdateSettings, { language, config, error: null, updateSettings: async () => true }),
        ],
      }) })
    },
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    store.dispose()
    root.remove()
  })
  await nextTick()
  return { store, check, install, publish, visibility, seen }
}

it('opens a postponed installer without a request, then explicitly checks and keeps the installer usable when limited', async () => {
  const { store, check, install, publish } = await fixture({ manualInstallation, reminderDeferredUntil: Date.now() + 1_800_000 })
  const retryAt = Date.now() + 300_000
  check.mockImplementationOnce(async () => {
    publish({ checkFailed: true, checkFailure: { kind: 'rate-limit', retryAt } })
    throw new Error('private failure detail')
  })
  button('.desktop-about-settings', '检查更新').click()
  await nextTick()
  expect(button(dialog, '安装并重启').disabled).toBe(false)
  expect(document.querySelector(dialog)?.textContent).toContain('已安排')
  expect(check).not.toHaveBeenCalled()
  button(dialog, '重新检查').click()
  await vi.waitFor(() => expect(document.querySelector('[data-testid="update-check-failure"]')?.textContent).toContain('上次检查结果'))
  expect(document.querySelector(dialog)?.textContent).toContain(new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' }).format(retryAt))
  for (const time of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Date.now() - 60_000]) {
    publish({ checkFailure: { kind: 'rate-limit', retryAt: time } })
    await nextTick()
    const description = document.querySelector('[data-testid="update-check-failure"]')?.textContent
    expect(description).toContain('稍后重试')
    expect(description).not.toMatch(/\d{1,2}:\d{2}/)
  }
  expect(document.querySelector('.n-message')).toBeNull()
  button(dialog, '安装并重启').click()
  await vi.waitFor(() => expect(button(dialog, '安装并重启').disabled).toBe(false))
  expect(install).toHaveBeenCalledWith(version)
  expect(document.querySelector(dialog)?.textContent).not.toContain('安装未完成')
  store.closeDetails()
  await nextTick()
  button('.desktop-update-settings', '重试检查').click()
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2))
  expect(store.checkFailure.value).toBeNull()
  expect(document.querySelector('.n-message')).toBeNull()
})

it('shows one actionable error instead of presenting an earlier up-to-date result as current', async () => {
  const { check, publish } = await fixture({ result: { ...result, status: 'up_to_date', latestVersion: result.currentVersion }, delivery: undefined })
  check.mockImplementationOnce(async () => {
    publish({ checkFailed: true, checkFailure: { kind: 'network' } })
    throw new Error('private failure detail')
  })
  button('.desktop-about-settings', '检查更新').click()
  await vi.waitFor(() => expect(document.querySelector('.n-message')?.textContent).toContain('检查网络后重试'))
  expect(document.querySelectorAll('.n-message')).toHaveLength(1)
  expect(document.querySelector(dialog)).toBeNull()
  expect(document.body.textContent).not.toMatch(/当前通道无更新|上次检查结果|private failure detail/)
})

it('marks the installation result only after it is visible and opens the matching retained installer', async () => {
  const { visibility, seen, check, publish } = await fixture({ installation: failed, manualInstallation }, 'zh-CN', false)
  window.dispatchEvent(new Event('focus'))
  await nextTick()
  expect(seen).toEqual([])
  expect(document.querySelector(notice)).toBeNull()
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(seen).toEqual([expect.stringContaining('安装包已保留')]))
  expect(document.querySelector(notice)?.textContent).toContain('仍在运行')
  button(notice, '查看更新').click()
  await nextTick()
  expect(check).not.toHaveBeenCalled()
  expect(document.querySelector('[data-testid="update-installation-failure"]')?.textContent).toContain('重试安装')
  expect(button(dialog, '安装并重启')).toBeTruthy()
  expect(document.querySelector(notice)).toBeNull()
  publish({ delivery: { ...ready, status: 'available', progressPercent: 0 }, manualInstallation: undefined })
  await nextTick()
  expect(document.querySelector(dialog)?.textContent).toContain('重新下载')
  expect(document.querySelector(dialog)?.textContent).not.toContain('安装包已保留')
  expect(button(dialog, '下载更新')).toBeTruthy()
  expect(seen).toHaveLength(1)
})

it('distinguishes a version mismatch from an unconfirmed installation and keeps the manual steps for the same version', async () => {
  const { publish } = await fixture({
    delivery: { ...ready, mode: 'manual', reason: 'installer-unavailable' },
    manualInstallation,
    installation: { ...failed, reason: 'version-mismatch' },
  })
  expect(document.querySelector(notice)?.textContent).toContain('仍是旧版')
  button(notice, '查看更新').click()
  await nextTick()
  expect(button(dialog, '查看安装步骤')).toBeTruthy()
  publish({ installation: { ...failed, unread: false, reason: 'package-manager' }, result: { ...result, currentVersion: version, status: 'up_to_date' } })
  await nextTick()
  expect(document.querySelector(dialog)?.textContent).toContain('系统未确认安装完成')
  expect(document.body.textContent).not.toMatch(/仍是旧版|当前通道无更新/)
  expect(button(dialog, '查看安装步骤')).toBeTruthy()
})

it('drops an old notice on a channel change and does not show a second ordinary reminder for the same version', async () => {
  const { publish, seen } = await fixture({
    installation: failed,
    reminderDueAt: 0,
    notification: {
      id: 'desktop.update',
      revision: version,
      kind: 'app.update-available',
      origin: 'desktop',
      occurredAt: new Date().toISOString(),
      action: { type: 'open-app-update' },
      attention: 'unseen',
      payload: { version },
    },
  })
  await vi.waitFor(() => expect(seen).toHaveLength(1))
  expect(document.querySelector(notice)).not.toBeNull()
  vi.useFakeTimers()
  publish({ channel: 'beta' })
  await vi.advanceTimersByTimeAsync(1)
  expect(document.querySelector(notice)).toBeNull()
  expect(document.querySelector('[data-testid="update-reminder"]')).toBeNull()
  publish({ reminderDeferredUntil: Date.now() - 1 })
  await vi.advanceTimersByTimeAsync(1)
  expect(document.querySelector('[data-testid="update-reminder"]')?.textContent).toContain(version)
  expect(seen).toHaveLength(1)
})

it('reports a failed reopen as a successful installation only once, without interrupting normal success', async () => {
  const installed = { ...failed, outcome: 'installed' as const, reason: undefined }
  const { publish, seen } = await fixture({ installation: installed, result: null, delivery: undefined }, 'en-US')
  expect(document.querySelector(notice)).toBeNull()
  publish({ installation: { ...installed, reopenFailed: true } })
  await vi.waitFor(() => expect(seen).toEqual([expect.stringContaining('could not reopen automatically')]))
  expect(document.querySelector(notice)?.textContent).toContain(`Lexora updated to v${version}`)
  window.dispatchEvent(new Event('blur'))
  await nextTick()
  window.dispatchEvent(new Event('focus'))
  await nextTick()
  expect(document.querySelector(notice)).toBeNull()
  expect(seen).toHaveLength(1)
})
