// @vitest-environment jsdom
import type { DesktopAppInfo } from '@buddy-electron/shared/desktopApi'
import type { DesktopWindowControls } from '@buddy-electron/shared/desktopWindowControls'
import { NMessageProvider } from 'naive-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import DesktopTitleBar from '../window/DesktopTitleBar.vue'

const api = vi.hoisted(() => ({
  commands: { execute: vi.fn() },
  window: {
    controls: 'custom' as DesktopWindowControls,
    getState: async () => ({ isMaximized: false }),
    minimize: vi.fn(),
    onStateChanged: () => () => {},
    toggleMaximize: vi.fn(async () => ({ isMaximized: true })),
  },
}))
vi.mock('@/platform/desktop/desktopApi', () => ({ requireDesktopApi: () => api }))
vi.mock('@/app/workbench/desktopWorkbenchContext', () => ({
  useDesktopWorkbenchContext: () => ({ controller: { registry: { register: () => () => {} } } }),
}))
vi.mock('@/modules/updates', () => ({ useDesktopUpdatesContext: () => ({}) }))
vi.mock('vue-router', () => ({ useRouter: () => ({}) }))

let app: ReturnType<typeof createApp>
afterEach(() => {
  app.unmount()
  vi.clearAllMocks()
})

function mountTitleBar(controls: DesktopWindowControls) {
  api.window.controls = controls
  const root = document.createElement('div')
  const appInfo = shallowRef<DesktopAppInfo | null>(null)
  const toggleContext = vi.fn()
  app = createApp(() => h(NMessageProvider, null, {
    default: () => h(DesktopTitleBar, {
      appInfo: appInfo.value,
      contextAvailable: true,
      contextOpen: false,
      language: 'zh-CN',
      shortcutBindings: {},
      sidebarCollapsed: false,
      sidebarTarget: 'app',
      onToggleContext: toggleContext,
    }),
  }))
  app.mount(root)
  return { appInfo, root, toggleContext }
}

const windowButtons = (root: HTMLElement) => Array.from(root.querySelectorAll('[data-window-control-icon]'), icon => icon.getAttribute('data-window-control-icon'))

describe('desktop title bar', () => {
  it.each([
    ['windows-overlay', 'win32'],
    ['macos-traffic-lights', 'darwin'],
  ] as const)('uses the %s safe area from the first render, before app info resolves', async (controls, platform) => {
    const { appInfo, root, toggleContext } = mountTitleBar(controls)
    expect(root.querySelector('.desktop-title-bar.is-native-controls')).not.toBeNull()
    expect(windowButtons(root)).toEqual([])
    root.querySelector<HTMLButtonElement>('[data-testid="context-panel-toggle"]')!.click()
    expect(toggleContext).toHaveBeenCalledOnce()

    root.querySelector('header')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(api.window.toggleMaximize).toHaveBeenCalledTimes(platform === 'darwin' ? 0 : 1)
    appInfo.value = { platform } as DesktopAppInfo
    await nextTick()
    expect(windowButtons(root)).toEqual([])
  })

  it('keeps custom controls usable while app info is unavailable', async () => {
    const { root } = mountTitleBar('custom')
    expect(windowButtons(root)).toEqual(['minimize', 'maximize', 'close'])
    function click(name: string) {
      root.querySelector(`[data-window-control-icon="${name}"]`)!.closest('button')!.click()
    }
    click('minimize')
    click('maximize')
    await vi.waitFor(() => expect(windowButtons(root)).toEqual(['minimize', 'restore', 'close']))
    click('close')
    expect(api.window.minimize).toHaveBeenCalledOnce()
    expect(api.commands.execute).toHaveBeenCalledWith('window.close')
  })
})
