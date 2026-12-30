// @vitest-environment jsdom
import type { ExtensionApi, ExtensionProgramDetection, ExtensionStatus } from '@buddy-shared/extensions/extensionApi'
import type { PluginSettingField } from '../../../model/settingsRegistry'
import type { SettingsContext } from '../../../settingsContext'
import { deferred } from '@buddy-tests/deferred'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, shallowRef } from 'vue'
import { useProvideModelsContext } from '@/modules/models'
import { useProvideSettingsContext } from '../../../settingsContext'
import { usePluginSettings } from '../../../state/usePluginSettings'
import DesktopPluginExecutableSetting from '../DesktopPluginExecutableSetting.vue'
import DesktopPluginSetting from '../DesktopPluginSetting.vue'

const auto = { path: '/usr/bin/git', version: '2.46.1' }
const custom = { path: '/opt/custom/git', version: '2.50.2' }
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

function mountProgram(detect: ExtensionApi['detectProgramExecutable'], initial = '') {
  const id = 'tests.reader'
  const field: PluginSettingField = {
    extensionId: id,
    revision: 'first',
    item: { id: `${id}.executable`, group: `${id}.group`, title: '可执行文件', key: 'executable', description: '', type: 'string', program: 'git', default: '', order: 0 },
  }
  const installed = shallowRef([{ enabled: true, compatible: true, revision: field.revision, manifest: { id, contributes: { settings: { items: [field.item] } } } }] as ExtensionStatus[])
  let executable = initial
  let settings!: ReturnType<typeof usePluginSettings>
  const pick = vi.fn<ExtensionApi['selectProgramExecutable']>().mockResolvedValue(custom.path)
  const configure = vi.fn<ExtensionApi['configure']>(async (_id, patch) => {
    executable = String(patch.executable)
  })
  const root = document.createElement('div')
  const app = createApp({ setup() {
    settings = usePluginSettings(installed, {
      detectProgramExecutable: detect,
      selectProgramExecutable: pick,
      configure,
      configurationSnapshot: async () => ({ values: { executable }, invalidKeys: [] }),
      detectShells: async () => [],
      selectShellExecutable: async () => null,
      onConditionsChanged: () => () => {},
      settingConditions: async () => ({}),
    })
    useProvideSettingsContext({ pluginSettings: settings, applicationSettings: { language: shallowRef('zh-CN') } } as unknown as SettingsContext)
    useProvideModelsContext({ chatModelCatalog: { models: shallowRef([]), providers: shallowRef([]) } } as unknown as Parameters<typeof useProvideModelsContext>[0])
    return () => h(DesktopPluginSetting, { field })
  } })
  app.mount(root)
  onTestFinished(() => app.unmount())
  async function click(label: string) {
    const button = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === label)
    expect(button?.disabled).toBe(false)
    button!.click()
    await settle()
  }
  async function reload(value: string) {
    executable = value
    await settings.reload(id)
    await settle()
  }
  return { root, click, reload, pick, configure }
}

it('shows the local path and version on entry, rechecks on request, and tracks committed selection and reset', async () => {
  const detect = vi.fn<ExtensionApi['detectProgramExecutable']>()
    .mockResolvedValueOnce(auto)
    .mockResolvedValueOnce({ ...auto, version: '2.47.0' })
    .mockResolvedValueOnce(custom)
    .mockResolvedValue(auto)
  const { root, click, configure } = mountProgram(detect)
  await settle()
  expect(root.querySelector('strong')?.textContent).toBe('Git 2.46.1')
  expect(root.querySelector('code')?.textContent).toBe(auto.path)
  expect(root.textContent).toContain('本机自动检测')
  expect(root.querySelector('[role="group"]')?.getAttribute('aria-labelledby')).toBe(root.querySelector('strong')?.id)
  await click('重新检测')
  expect(root.textContent).toContain('Git 2.47.0')
  expect(configure).not.toHaveBeenCalled()
  await click('选择文件')
  expect(root.textContent).toContain('Git 2.50.2')
  expect(root.textContent).toContain('本机指定路径')
  expect(root.querySelector('code')?.textContent).toBe(custom.path)
  await click('恢复自动检测')
  expect(root.textContent).toContain('Git 2.46.1')
  expect(root.querySelector('code')?.textContent).toBe(auto.path)
  expect(configure.mock.calls.map(([, patch]) => patch)).toEqual([{ executable: custom.path }, { executable: '' }])
  expect(detect).toHaveBeenCalledTimes(4)
})

it('keeps the invalid configured path visible and makes missing installations and detection failures recoverable', async () => {
  const detect = vi.fn<ExtensionApi['detectProgramExecutable']>()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('internal failure'))
    .mockResolvedValue({ path: auto.path })
  const { root, click } = mountProgram(detect, custom.path)
  await settle()
  expect(root.textContent).toContain('指定的本机 Git 不可用')
  expect(root.querySelector('code')?.textContent).toBe(custom.path)
  await click('恢复自动检测')
  expect(root.textContent).toContain('未在本机找到 Git')
  expect(root.querySelector('code')).toBeNull()
  await click('重新检测')
  expect(root.textContent).toContain('本机检测失败')
  await click('重新检测')
  expect(root.textContent).toContain('仅检查路径')
  expect(root.querySelector('code')?.textContent).toBe(auto.path)
})

it('ignores a late probe and preserves the saved path on cancelled picks and rejected saves', async () => {
  const first = deferred<ExtensionProgramDetection | null>()
  const detect = vi.fn<ExtensionApi['detectProgramExecutable']>().mockReturnValueOnce(first.promise).mockResolvedValue(custom)
  const { root, click, reload, pick, configure } = mountProgram(detect)
  await settle()
  expect(root.textContent).toContain('正在检测')
  await reload(custom.path)
  first.resolve(auto)
  await settle()
  expect(root.textContent).toContain('Git 2.50.2')
  pick.mockResolvedValueOnce(null)
  await click('选择文件')
  expect(configure).not.toHaveBeenCalled()
  configure.mockRejectedValueOnce(new Error('cannot save'))
  await click('恢复自动检测')
  expect(root.querySelector('[role="alert"]')?.textContent).toBeTruthy()
  expect(root.querySelector('code')?.textContent).toBe(custom.path)
  expect(root.textContent).toContain('Git 2.50.2')
})

it('keeps the previous path on a picker error and rechecks when the same file is selected again', async () => {
  const detect = vi.fn<ExtensionApi['detectProgramExecutable']>().mockResolvedValueOnce(null).mockResolvedValue(custom)
  const { root, click, pick } = mountProgram(detect, custom.path)
  await settle()
  pick.mockRejectedValueOnce(new Error('not executable'))
  await click('选择文件')
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('原有配置未改变')
  expect(root.querySelector('code')?.textContent).toBe(custom.path)
  await click('选择文件')
  expect(root.querySelector('[role="alert"]')).toBeNull()
  expect(root.textContent).toContain('Git 2.50.2')
})

it('continues to render externally detected shell paths without an extra detection action', async () => {
  const root = document.createElement('div')
  const value = shallowRef('')
  const app = createApp({ render: () => h(DesktopPluginExecutableSetting, {
    value: value.value,
    detectedPath: '/bin/sh',
    language: 'zh-CN',
    disabled: false,
    controlAttrs: { 'aria-labelledby': 'shell', 'aria-describedby': undefined },
    pick: async () => null,
    save: async (next) => {
      value.value = String(next)
      return 'saved' as const
    },
  }) })
  app.mount(root)
  onTestFinished(() => app.unmount())
  expect(root.querySelector('output code')?.textContent).toBe('/bin/sh')
  expect(root.textContent).toContain('自动检测')
  expect(root.textContent).not.toContain('重新检测')
  value.value = '/opt/bin/sh'
  await settle()
  const buttons = root.querySelectorAll('button')
  expect([...buttons].map(button => button.textContent?.trim())).toEqual(['选择文件', '恢复自动检测'])
  buttons[1]!.click()
  await settle()
  expect(root.querySelector('output code')?.textContent).toBe('/bin/sh')
})
