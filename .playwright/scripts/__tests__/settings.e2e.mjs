import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

test('Chinese input triggers are opt-in and persist across restart', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('chinese-input-triggers')
  let desktop = await instance.launch()
  const toggle = () => desktop.page.getByTestId('chinese-input-triggers-setting').getByRole('switch')
  await openSettings(desktop.page)
  await expect(toggle()).not.toBeChecked()
  await toggle().click()
  await expect(toggle()).toBeChecked()
  await expect.poll(() => fs.readFile(path.join(instance.home, 'config.toml'), 'utf8')).toContain('chinese_input_triggers = true')
  await desktop.page.screenshot({ path: testInfo.outputPath('chinese-input-triggers.png') })
  await instance.stop()
  desktop = await instance.launch()
  await openSettings(desktop.page)
  await expect(toggle()).toBeChecked()
  await desktop.page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
  const editor = desktop.page.locator('.desktop-chat-composer__prosemirror:visible')
  await editor.fill('、rev')
  await desktop.page.getByRole('option').filter({ hasText: '/review' }).click()
  await expect(editor).toContainText('/review')
  await expect(editor).not.toContainText('、')
  await openSettings(desktop.page)
  await toggle().click()
  await expect(toggle()).not.toBeChecked()
  await desktop.page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
  await editor.fill('、rev')
  await expect(desktop.page.locator('.chat-composer-source-picker')).toBeHidden()
  await expect(editor).toHaveText('、rev')
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('prompt previews copy the current source without changing configuration or tasks', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings-prompts')
  const { page, app, diagnostics } = await instance.launch()
  const configPath = path.join(instance.home, 'config.toml')
  const originalConfig = await fs.readFile(configPath, 'utf8')
  const catalog = await page.evaluate(() => window.lexoraDesktop.localChat.prompts.get())
  const originalTasks = await page.evaluate(() => window.lexoraDesktop.localChat.conversations.list(100))
  await openSettings(page)
  await page.getByRole('link', { name: '提示词', exact: true }).click()
  const body = page.locator('.prompt-content__body')
  const content = () => body.locator('.tiptap > p').evaluateAll(paragraphs => paragraphs.map(node => node.textContent).join('\n'))
  const entry = name => page.locator('.prompt-catalog__item').filter({ has: page.getByText(name, { exact: true }) })
  await expect.poll(content).toBe(catalog.system)
  await body.locator('.tiptap > p').first().click()
  await page.keyboard.insertText('read-only probe')
  await expect.poll(content).toBe(catalog.system)

  await entry('执行模式').click()
  await expect.poll(content).toBe(catalog.execution.workspace_write)
  for (const [name, profile] of [['只读', 'read_only'], ['完全访问', 'full_access']]) {
    await page.locator('.prompt-detail__variants').getByRole('button', { name, exact: true }).click()
    await expect.poll(content).toBe(catalog.execution[profile])
  }
  await entry('审查模板').click()
  await expect.poll(content).toBe(catalog.review)
  await page.getByRole('button', { name: '复制原文', exact: true }).click()
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe(catalog.review)
  expect(await fs.readFile(configPath, 'utf8')).toBe(originalConfig)
  expect(await page.evaluate(() => window.lexoraDesktop.localChat.conversations.list(100))).toEqual(originalTasks)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('prompt loading can retry and late responses do not replace another settings page', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings-prompts-retry')
  const { page, app, diagnostics } = await instance.launch()
  const catalog = await page.evaluate(() => window.lexoraDesktop.localChat.prompts.get())
  const content = () => page.locator('.prompt-content__body .tiptap > p').evaluateAll(paragraphs => paragraphs.map(node => node.textContent).join('\n'))
  await app.evaluate(({ ipcMain }) => {
    const channel = 'lexora:buddy:prompts:get'
    const original = ipcMain._invokeHandlers.get(channel)
    globalThis.promptReadProbe = { fail: true, gate: null, reads: 0, completions: 0 }
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, input) => {
      const probe = globalThis.promptReadProbe
      probe.reads++
      if (probe.fail)
        throw new Error('Isolated prompt read failure')
      await probe.gate?.promise
      const result = await original(event, input)
      probe.completions++
      return result
    })
  })
  await openSettings(page)
  await page.getByRole('link', { name: '提示词', exact: true }).click()
  await expect(page.locator('.n-alert')).toBeVisible()
  await app.evaluate(() => globalThis.promptReadProbe.fail = false)
  await page.locator('.n-alert').getByRole('button').click()
  await expect.poll(content).toBe(catalog.system)
  await expect(page.locator('.n-alert')).toHaveCount(0)
  await page.getByRole('link', { name: '常规', exact: true }).click()
  await app.evaluate(() => globalThis.promptReadProbe.gate = Promise.withResolvers())
  await page.getByRole('link', { name: '提示词', exact: true }).click()
  await expect.poll(() => app.evaluate(() => globalThis.promptReadProbe.reads)).toBe(3)
  await page.getByRole('link', { name: '常规', exact: true }).click()
  await app.evaluate(() => {
    globalThis.promptReadProbe.gate.resolve()
    globalThis.promptReadProbe.gate = null
  })
  await expect.poll(() => app.evaluate(() => globalThis.promptReadProbe.completions)).toBe(2)
  await expect(page.locator('.desktop-settings-page__title')).toHaveText('常规')
  await page.getByRole('link', { name: '提示词', exact: true }).click()
  await expect.poll(content).toBe(catalog.system)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('personal menu shares theme and help commands across navigation layouts', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('personal-menu')
  const { page, diagnostics } = await instance.launch()
  const trigger = page.locator('.desktop-app-sidebar__profile:visible')
  const menu = page.locator('.desktop-account-menu')
  const theme = name => menu.getByRole('button', { name, exact: true })
  await page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { profile: { userName: 'Taylor' } } }))
  await trigger.click()
  await expect(menu).toContainText('Taylor')
  await expect(menu.getByText('退出登录')).toHaveCount(0)
  await expect(menu.getByRole('button', { name: /检查更新/ })).toBeVisible()
  await theme('深色').click()
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.classic-dark')
  await expect(theme('深色')).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: testInfo.outputPath('01-profile-dark.png'), animations: 'disabled' })
  await theme('浅色').click()
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.classic-light')
  await menu.getByRole('button', { name: '帮助' }).hover()
  const feedback = page.getByRole('menuitem', { name: '意见反馈' })
  await expect(feedback).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('02-profile-help.png'), animations: 'disabled' })
  await feedback.click()
  await expect(page.locator('.desktop-feedback-dialog')).toBeVisible()
  await expect(menu).toBeHidden()
  await page.locator('.desktop-feedback-dialog').getByRole('button', { name: '取消' }).click()
  for (const navigationLayout of ['compact', 'immersive']) {
    await page.evaluate(navigationLayout => window.lexoraDesktop.settings.update({ desktop: { navigationLayout } }), navigationLayout)
    await expect(page.locator('.desktop-shell')).toHaveAttribute('data-navigation-layout', navigationLayout)
    await expect(trigger).toHaveCount(1)
    await trigger.press('Enter')
    await expect(menu.getByRole('button', { name: '个人资料' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(theme('跟随系统')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(theme('跟随系统')).toHaveAttribute('aria-pressed', 'true')
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(trigger).toBeFocused()
  }
  await trigger.press('Enter')
  await menu.getByRole('button', { name: '个人资料' }).press('Enter')
  await expect(page).toHaveURL(/#\/settings\/profile$/)
  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '常规' }).click()
  await page.getByRole('button', { name: '展开任务侧栏' }).click()
  const drawer = page.locator('.desktop-history-drawer')
  await drawer.locator('.desktop-app-sidebar__profile').click()
  await menu.getByRole('button', { name: '个人资料' }).click()
  await expect(drawer).toBeHidden()
  await expect(page).toHaveURL(/#\/settings\/profile$/)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('personal settings save individual changes, preserve device identity and recover after a failed edit', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('profile-settings')
  let desktop = await instance.launch()
  const trigger = () => desktop.page.locator('.desktop-app-sidebar__profile')
  const name = () => desktop.page.getByRole('textbox', { name: '用户昵称' })
  const action = label => desktop.page.locator('.desktop-settings-page').getByRole('button', { name: label, exact: true })
  const profile = () => desktop.page.evaluate(async () => (await window.lexoraDesktop.settings.get()).desktop.profile)
  const openProfile = async () => {
    await trigger().click()
    await desktop.page.locator('.desktop-account-menu').getByRole('button', { name: '个人资料' }).click()
    await expect(desktop.page).toHaveURL(/#\/settings\/profile$/)
    await expect(action('编辑')).toBeVisible()
    await expect(name()).toHaveCount(0)
  }
  await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ desktop: { profile: { userName: 'Taylor', deviceName: 'Workstation' } } }))
  await openProfile()
  const content = desktop.page.locator('.desktop-settings-page')
  await expect(content.getByRole('heading', { name: '基本信息' })).toBeVisible()
  await expect(content.getByRole('textbox')).toHaveCount(0)
  await expect(content.getByText('在应用中使用的名称', { exact: true })).toBeVisible()
  await expect(content).not.toContainText('设备名称')
  await expect(content).not.toContainText('操作系统')
  await expect(desktop.page.locator('.desktop-settings-sidebar a').filter({ hasText: /^(常规|个人资料|外观)$/ })).toHaveText(['常规', '个人资料', '外观'])
  const win = await desktop.app.browserWindow(desktop.page)
  await win.evaluate(window => window.setContentSize(1920, 1080))
  await desktop.page.screenshot({ path: testInfo.outputPath('03-profile-settings.png'), animations: 'disabled' })
  await action('编辑').click()
  await expect(name()).toBeFocused()
  await expect(name()).toHaveAccessibleDescription('在应用中使用的名称')
  await expect(name()).toHaveAttribute('maxlength', '30')
  await expect(action('保存')).toBeDisabled()
  await name().fill('Draft')
  await content.getByRole('heading', { name: '基本信息' }).click()
  await expect(name()).toHaveValue('Draft')
  expect((await profile()).userName).toBe('Taylor')
  await action('取消').click()
  await expect(action('编辑')).toBeFocused()
  await action('编辑').click()
  await expect(name()).toHaveValue('Taylor')
  await name().fill('Discard')
  await name().press('Escape')
  await expect(action('编辑')).toBeFocused()
  expect((await profile()).userName).toBe('Taylor')
  await action('编辑').click()
  await name().fill('  Alex  ')
  await desktop.page.screenshot({ path: testInfo.outputPath('04-profile-edit.png'), animations: 'disabled' })
  await name().press('Enter')
  await expect(action('编辑')).toBeFocused()
  await expect(trigger()).toHaveAccessibleName('Alex')
  const avatar = await content.locator('.desktop-account-avatar').screenshot()
  const picker = content.locator('input[type=file]')
  await picker.setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: avatar })
  await expect(trigger().locator('img')).toHaveAttribute('src', `data:image/png;base64,${avatar.toString('base64')}`)
  await picker.setInputFiles({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('invalid') })
  await expect(desktop.page.getByText('请选择有效的 PNG、JPEG、WebP 或 GIF 图片。')).toBeVisible()
  await expect.poll(profile).toMatchObject({ userName: 'Alex', deviceName: 'Workstation', avatar: `data:image/png;base64,${avatar.toString('base64')}` })
  await content.getByRole('button', { name: '恢复默认' }).click()
  await expect.poll(profile).toMatchObject({ userName: 'Alex', deviceName: 'Workstation', avatar: '' })
  await instance.stop()
  desktop = await instance.launch()
  await expect(trigger()).toHaveAccessibleName('Alex')
  await openProfile()
  await desktop.app.evaluate(({ ipcMain }) => {
    const channel = 'lexora:settings:update'
    const original = ipcMain._invokeHandlers.get(channel)
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, patch) => {
      if (patch.desktop?.profile?.userName === 'Retry')
        throw new Error('Isolated profile write failure')
      return original(event, patch)
    })
  })
  await action('编辑').click()
  await name().fill('Retry')
  await action('保存').click()
  await expect(desktop.page.getByText('保存失败，请重试', { exact: true })).toBeVisible()
  await expect(trigger()).toHaveAccessibleName('Alex')
  await expect(name()).toHaveValue('Retry')
  await name().fill('Taylor')
  await action('保存').click()
  await expect(action('编辑')).toBeVisible()
  await expect(trigger()).toHaveAccessibleName('Taylor')
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('settings navigation returns to the last page and still allows explicit page selection', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings-navigation')
  const { page, diagnostics } = await instance.launch()
  const navigation = page.locator('.desktop-app-sidebar')
  const title = page.locator('.desktop-settings-page__title')
  await navigation.getByRole('button', { name: '设置', exact: true }).click()
  await expect(title).toHaveText('常规')

  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '快捷键', exact: true }).click()
  await expect(title).toHaveText('快捷键')
  await navigation.getByRole('button', { name: '任务', exact: true }).click()
  await expect(page).toHaveURL(/#\/tasks$/)
  await navigation.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page).toHaveURL(/#\/settings\/shortcuts$/)
  await expect(title).toHaveText('快捷键')
  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '外观', exact: true }).click()
  await expect(title).toHaveText('外观')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('builtin settings preserve legacy navigation, failed-save rollback and restart persistence', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings')
  let desktop = await instance.launch()
  await openSettings(desktop.page)
  const globalToggle = () => desktop.page.getByTestId('context-panel-global-setting').getByRole('switch')
  await expect(globalToggle()).not.toBeChecked()
  await globalToggle().click()
  await expect(globalToggle()).toBeChecked()
  await desktop.page.getByTestId('context-panel-mode-setting').locator('.n-select').click()
  await desktop.page.locator('.n-base-select-menu').getByText('独立浏览', { exact: true }).click()
  await expect.poll(() => panelSettings(desktop.page)).toEqual({ global: true, mode: 'independent' })

  await desktop.page.evaluate(() => window.location.hash = '/settings/app')
  await expect(desktop.page).toHaveURL(/#\/settings\/general$/)
  await desktop.page.evaluate(() => window.location.hash = '/settings/extensions')
  await expect(desktop.page).toHaveURL(/#\/extensions$/)
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])

  await instance.stop()
  desktop = await instance.launch()
  await openSettings(desktop.page)
  expect(await panelSettings(desktop.page)).toEqual({ global: true, mode: 'independent' })
  await expect(globalToggle()).toBeChecked()
  await expect(desktop.page.getByTestId('context-panel-mode-setting').locator('.n-base-selection-label')).toHaveText('独立浏览')
  await desktop.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('lexora:settings:update')
    ipcMain.handle('lexora:settings:update', () => {
      throw new Error('Isolated settings save failure')
    })
  })
  await globalToggle().click()
  await expect(desktop.page.getByText('保存失败，已恢复原设置', { exact: true })).toBeVisible()
  await expect(globalToggle()).toBeEnabled()
  await expect(globalToggle()).toBeChecked()
  expect(await panelSettings(desktop.page)).toEqual({ global: true, mode: 'independent' })
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('registered plugin settings share groups, roll back failed saves and withdraw without deleting values', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings-registry')
  let { app, page, diagnostics } = await instance.launch()
  const directory = path.join(instance.home, 'settings-plugin')
  await writeSettingsPlugin(directory, true)
  await app.evaluate(({ ipcMain, dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
    const original = ipcMain._invokeHandlers.get('lexora:extensions:request')
    globalThis.settingsFixtureFailures = { save: false }
    ipcMain.removeHandler('lexora:extensions:request')
    ipcMain.handle('lexora:extensions:request', async (event, request) => {
      if (request.action === 'settingConditions') {
        globalThis.settingsFixtureConditionReads = (globalThis.settingsFixtureConditionReads ?? 0) + 1
        await globalThis.settingsFixtureConditionGate
      }
      if (request.action === 'configure')
        await globalThis.settingsFixtureSaveGate
      if (globalThis.settingsFixtureFailures.save && request.action === 'configure')
        throw new Error('private-settings-fixture-detail')
      return original(event, request)
    })
  }, directory)
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
  await page.getByTestId('extension-install-options').click()
  await page.getByTestId('extension-development').click()
  await page.getByTestId('extension-confirm-install').click()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.extensions.list()).map(plugin => plugin.manifest.id))).toContain('tests.settings')
  await openSettings(page)
  const inline = () => page.locator('[data-setting-id="tests.settings.inline"]').getByRole('switch')
  await expect(page.locator('[data-settings-group="settings.general.general"] [data-setting-id="tests.settings.inline"]')).toBeVisible()
  await expect(page.locator('[data-settings-group="tests.settings.extra"]')).toContainText('附加分组')
  await page.getByRole('link', { name: '注册设置', exact: true }).click()
  const toggle = () => page.locator('[data-setting-id="tests.settings.enabled"]').getByRole('switch')
  await expect(toggle()).toBeEnabled()
  await expect(toggle()).not.toBeChecked()

  await app.evaluate(() => globalThis.settingsFixtureFailures.save = true)
  await toggle().click()
  await expect(page.locator('[data-setting-id="tests.settings.enabled"]').getByRole('alert')).toHaveText('保存失败，已恢复原设置')
  await expect(toggle()).not.toBeChecked()
  await expect(toggle()).toBeEnabled()
  await expect(page.locator('body')).not.toContainText('private-settings-fixture-detail')
  await app.evaluate(() => globalThis.settingsFixtureFailures.save = false)
  await toggle().click()
  await expect(toggle()).toBeChecked()

  const label = () => page.locator('[data-setting-id="tests.settings.label"] input')
  await expect(label()).toBeEnabled()
  await app.evaluate(() => {
    globalThis.settingsFixtureConditionReads = 0
    globalThis.settingsFixtureConditionGate = new Promise(resolve => globalThis.releaseSettingsFixtureCondition = resolve)
  })
  await label().pressSequentially('editable', { delay: 75 })
  await expect(label()).toHaveValue('editable')
  await expect(label()).toBeFocused()
  await expect(label()).toBeEnabled()
  await expect.poll(() => app.evaluate(() => globalThis.settingsFixtureConditionReads)).toBeGreaterThan(0)
  await app.evaluate(() => globalThis.releaseSettingsFixtureCondition())
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ label: '' })
  await app.evaluate(() => {
    globalThis.settingsFixtureSaveGate = new Promise(resolve => globalThis.releaseSettingsFixtureSave = resolve)
  })
  await label().press('Tab')
  await expect(label()).toBeDisabled()
  await expect(label()).toHaveValue('editable')
  await app.evaluate(() => globalThis.releaseSettingsFixtureSave())
  await expect(label()).toBeEnabled()
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ label: 'editable' })
  await app.evaluate(() => globalThis.settingsFixtureFailures.save = true)
  await label().fill('rejected')
  await expect(label()).toHaveValue('rejected')
  await label().press('Enter')
  await expect(label()).toHaveValue('editable')
  await expect(label()).toBeEnabled()
  await app.evaluate(() => globalThis.settingsFixtureFailures.save = false)
  await label().fill('')
  const ime = await page.context().newCDPSession(page)
  await ime.send('Input.imeSetComposition', { text: '组合输入', selectionStart: 4, selectionEnd: 4 })
  await expect(label()).toHaveValue('组合输入')
  await expect(label()).toBeFocused()
  await expect(label()).toBeEnabled()
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ label: 'editable' })
  await page.keyboard.insertText('组合输入')
  await expect(label()).toHaveValue('组合输入')
  await expect(label()).toBeFocused()
  await ime.detach()
  await label().fill('粘贴后的名称')
  await expect(label()).toHaveValue('粘贴后的名称')
  await label().press('Enter')
  await expect.poll(() => page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ label: '粘贴后的名称' })

  await page.getByRole('link', { name: '常规', exact: true }).click()
  const number = () => page.locator('[data-setting-id="tests.settings.extra-item"] input')
  await expect(number()).toBeEnabled()
  await app.evaluate(() => {
    globalThis.settingsFixtureSaveGate = new Promise(resolve => globalThis.releaseSettingsFixtureSave = resolve)
  })
  await number().fill('')
  await number().pressSequentially('12')
  await expect(number()).toHaveValue('12')
  await expect(number()).toBeEnabled()
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ extra: 0 })
  await number().press('Enter')
  await expect(number()).toBeDisabled()
  await expect(number()).toHaveValue('12')
  await app.evaluate(() => globalThis.releaseSettingsFixtureSave())
  await expect(number()).toBeEnabled()
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ extra: 12 })
  await app.evaluate(() => globalThis.settingsFixtureFailures.save = true)
  await number().fill('34')
  await number().press('Tab')
  await expect(number()).toHaveValue('12')
  await expect(number()).toBeEnabled()
  await app.evaluate(() => globalThis.settingsFixtureFailures.save = false)
  await number().fill('56')
  await number().press('Tab')
  await expect.poll(() => page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ extra: 56 })
  await inline().click()
  await expect(inline()).toBeChecked()
  await expect(page.getByRole('alert')).toHaveCount(0)

  await page.getByRole('link', { name: '注册设置', exact: true }).click()
  await page.evaluate(() => window.lexoraDesktop.extensions.enable('tests.settings', false))
  await expect(page.getByRole('link', { name: '注册设置', exact: true })).toHaveCount(0)
  await expect(page.locator('.desktop-settings-page').getByRole('status')).toContainText('此设置模块暂不可用')
  await page.evaluate(() => window.lexoraDesktop.extensions.enable('tests.settings', true))
  await expect(toggle()).toBeChecked()
  await expect(page.getByRole('link', { name: '注册设置', exact: true })).toHaveAttribute('aria-current', 'page')

  await instance.stop()
  const workbenchPath = path.join(instance.home, 'buddy/workbench.json')
  const retainedWorkbench = JSON.parse(await fs.readFile(workbenchPath, 'utf8'))
  retainedWorkbench.configuration['workbench.controls.model.reasoning'] = 'tests.settings.retired-control'
  retainedWorkbench.configuration['workbench.slots.composer.accessory'] = JSON.stringify(['tests.settings.retired-slot', 'tests.settings-other.retained'])
  await fs.writeFile(workbenchPath, JSON.stringify(retainedWorkbench))
  ;({ app, page, diagnostics } = await instance.launch())
  await openSettings(page)
  await expect(inline()).toBeChecked()
  await expect(number()).toHaveValue('56')
  await page.getByRole('link', { name: '注册设置', exact: true }).click()
  await expect(toggle()).toBeChecked()
  await expect(label()).toHaveValue('粘贴后的名称')
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
  await page.locator('[data-extension-id="tests.settings"]').getByTestId('extension-card-more').click()
  await page.getByTestId('extension-uninstall').click()
  const regularDialog = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '卸载并清理', exact: true }) })
  await expect(regularDialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await regularDialog.getByRole('button', { name: '卸载', exact: true }).click()
  await expect(page.locator('[data-extension-id="tests.settings"]')).toHaveCount(0)
  expect(JSON.parse(await fs.readFile(path.join(instance.home, 'buddy/extensions/data/tests.settings/configuration.json'), 'utf8'))).toMatchObject({ enabled: true, inline: true })
  await openSettings(page)
  await expect(page.getByRole('link', { name: '注册设置', exact: true })).toHaveCount(0)
  await page.getByRole('link', { name: '常规', exact: true }).click()
  await expect(page.locator('[data-setting-id="tests.settings.inline"]')).toHaveCount(0)
  await expect(page.getByTestId('context-panel-global-setting')).toBeVisible()

  async function reinstall() {
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
    }, directory)
    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
    await page.getByTestId('extension-install-options').click()
    await page.getByTestId('extension-development').click()
    await page.getByTestId('extension-confirm-install').click()
    await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.extensions.list()).map(plugin => plugin.manifest.id))).toContain('tests.settings')
    await expect(page.locator('[data-extension-id="tests.settings"]')).toBeVisible()
  }
  const card = () => page.locator('[data-extension-id="tests.settings"]')
  await reinstall()
  await card().getByRole('button', { name: '打开', exact: true }).click()
  await expect(page).toHaveURL(/#\/settings\/plugins\/tests.settings.module$/)
  await expect(toggle()).toBeChecked()
  await page.evaluate(() => window.lexoraDesktop.extensions.execute('tests.settings', 'tests.settings.open', null))
  await expect.poll(() => page.evaluate(async () => Object.values((await window.lexoraDesktop.workbench.read()).layout.views).filter(view => view.resource.data.extensionId === 'tests.settings').length)).toBe(1)
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
  const showUninstall = async () => {
    await card().getByTestId('extension-card-more').click()
    await page.getByTestId('extension-uninstall').click()
  }
  await showUninstall()
  const uninstallDialog = () => page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '卸载并清理', exact: true }) })
  await expect(uninstallDialog()).toContainText('无法撤销')
  await expect(uninstallDialog().getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await uninstallDialog().getByRole('button', { name: '取消', exact: true }).press('Enter')
  await expect(uninstallDialog()).toHaveCount(0)
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ enabled: true })
  await app.evaluate(({ ipcMain }) => {
    const write = ipcMain._invokeHandlers.get('lexora:workbench:write')
    globalThis.failCleanupCheckpoint = true
    ipcMain.removeHandler('lexora:workbench:write')
    ipcMain.handle('lexora:workbench:write', (event, state, options) => {
      if (options?.resetRecovery && globalThis.failCleanupCheckpoint)
        throw new Error('Isolated cleanup persistence failure')
      return write(event, state, options)
    })
  })
  await showUninstall()
  await uninstallDialog().getByRole('button', { name: '卸载并清理', exact: true }).click()
  await expect(page.getByText('操作未完成: EXTENSION_DATA_CLEANUP_FAILED', { exact: true })).toBeVisible()
  await expect(uninstallDialog()).toBeVisible()
  expect(JSON.parse(await fs.readFile(path.join(instance.home, 'buddy/extensions/data/tests.settings/state.json'), 'utf8'))).toMatchObject({ value: { retained: true } })
  await app.evaluate(() => globalThis.failCleanupCheckpoint = false)
  await uninstallDialog().getByRole('button', { name: '卸载并清理', exact: true }).click()
  await expect(card()).toHaveCount(0)
  await expect(uninstallDialog()).toHaveCount(0)
  await expect(fs.stat(path.join(instance.home, 'buddy/extensions/data/tests.settings'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const filename of ['workbench.json', 'workbench.previous.json']) {
    const snapshot = JSON.parse(await fs.readFile(path.join(instance.home, 'buddy', filename), 'utf8'))
    expect(Object.values(snapshot.layout.views).filter(view => view.resource.data.extensionId === 'tests.settings')).toEqual([])
    expect(snapshot.configuration['workbench.controls.model.reasoning']).toBeUndefined()
    expect(JSON.parse(snapshot.configuration['workbench.slots.composer.accessory'])).toEqual(['tests.settings-other.retained'])
  }
  await instance.stop()
  ;({ app, page, diagnostics } = await instance.launch())
  await reinstall()
  await card().getByRole('button', { name: '打开', exact: true }).click()
  await expect(toggle()).not.toBeChecked()
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ enabled: false, inline: false })
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('scoped wildcard observers coexist with explicit configuration application and recover incompatible upgrades', async ({ buddy }) => {
  const instance = await buddy.createInstance('settings-events')
  let { app, page, diagnostics } = await instance.launch()
  const directory = path.join(instance.home, 'event-plugin')
  await writeSettingsPlugin(directory)
  await fs.writeFile(path.join(directory, 'extension.js'), `
export function activate(context) {
  let once = 0;
  let aliases = 0;
  context.events.on(['configuration:*', 'configuration:changed'], () => { once++; }, { once: true });
  context.configuration.onChange(() => { aliases++; });
  const stopped = new AbortController();
  context.events.on('configuration:**', () => { throw new Error('disposed listener'); }, { signal: stopped.signal });
  stopped.abort();
  context.events.on('configuration:**', async event => {
    await Promise.resolve();
    await context.storage.set({ once, aliases, configuration: event.data.configuration, changedKeys: event.data.changedKeys });
    await context.views.broadcast({ label: event.data.configuration.label });
  });
  context.commands.register('tests.settings.open', () => context.views.open('tests.settings.view', { state: {} }));
}`)
  await fs.writeFile(path.join(directory, 'view.js'), `
export function render(context, container) {
  container.dataset.instance = crypto.randomUUID();
  const output = document.createElement('output');
  output.textContent = 'waiting';
  container.append(output);
  let deliveries = 0;
  context.events.on(['view:**', 'view:message:received'], event => {
    if (event.type === 'view:message:received') {
      output.textContent = event.data.message.label;
      container.dataset.deliveries = String(++deliveries);
    }
  });
}`)
  async function install(updating = false) {
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
    }, directory)
    await page.locator('.desktop-app-sidebar').getByRole('button', { name: '插件', exact: true }).click()
    await page.getByTestId('extension-install-options').click()
    await page.getByTestId('extension-development').click()
    if (updating)
      await page.getByRole('checkbox', { name: '安装完成后立即切换插件版本' }).uncheck()
    await page.getByTestId('extension-confirm-install').click()
    await expect.poll(() => page.evaluate(async (updating) => {
      const plugin = (await window.lexoraDesktop.extensions.list()).find(item => item.manifest.id === 'tests.settings')
      return !!plugin && (!updating || !!plugin.pending)
    }, updating)).toBe(true)
  }
  await install()
  await page.evaluate(() => window.lexoraDesktop.extensions.execute('tests.settings', 'tests.settings.open', null))
  await expect.poll(() => page.frames().some(frame => frame.url().includes('/__view.html'))).toBe(true)
  const frame = page.frames().find(frame => frame.url().includes('/__view.html'))
  await expect(frame.locator('output')).toHaveText('waiting')
  const viewInstance = await frame.locator('main').getAttribute('data-instance')
  const generation = await page.evaluate(async () => (await window.lexoraDesktop.extensions.list()).find(item => item.manifest.id === 'tests.settings').generation)
  await openSettings(page)
  await page.getByRole('link', { name: '注册设置', exact: true }).click()
  const label = page.locator('[data-setting-id="tests.settings.label"] input')
  for (const value of ['first', 'retained']) {
    await expect(label).toBeEnabled()
    await label.fill(value)
    await label.press('Enter')
    await expect(frame.locator('output')).toHaveText(value)
    await expect(label).toBeEnabled()
  }
  expect(await frame.locator('main').getAttribute('data-instance')).toBe(viewInstance)
  expect(await frame.locator('main').getAttribute('data-deliveries')).toBe('2')
  expect(await page.evaluate(async () => (await window.lexoraDesktop.extensions.list()).find(item => item.manifest.id === 'tests.settings').generation)).toBe(generation)
  const stored = JSON.parse(await fs.readFile(path.join(instance.home, 'buddy/extensions/data/tests.settings/state.json'), 'utf8'))
  expect(stored.value).toMatchObject({ once: 1, aliases: 2, configuration: { label: 'retained' }, changedKeys: ['label'] })
  await page.evaluate(() => window.lexoraDesktop.extensions.configure('tests.settings', { extra: 56 }))
  const manifestPath = path.join(directory, 'extension.json')
  const upgraded = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  upgraded.version = '1.1.0'
  upgraded.contributes.settings.items.find(item => item.key === 'extra').max = 10
  await fs.writeFile(manifestPath, JSON.stringify(upgraded))
  await install(true)
  await page.evaluate(() => window.lexoraDesktop.extensions.applyUpdate('tests.settings'))
  await openSettings(page)
  const number = page.locator('[data-setting-id="tests.settings.extra-item"]')
  await expect(number.getByRole('status')).toContainText('原值已保留')
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configurationSnapshot('tests.settings'))).toMatchObject({ values: { extra: 56, label: 'retained' }, invalidKeys: ['extra'] })
  await number.getByRole('button', { name: '恢复默认值', exact: true }).click()
  await expect(number.getByRole('status')).toHaveCount(0)
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configuration('tests.settings'))).toMatchObject({ extra: 0, label: 'retained' })
  await instance.stop()
  ;({ app, page, diagnostics } = await instance.launch())
  expect(await page.evaluate(() => window.lexoraDesktop.extensions.configurationSnapshot('tests.settings'))).toMatchObject({ values: { extra: 0, label: 'retained' }, invalidKeys: [] })
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('codemode modes preserve concurrency preferences and survive restart', async ({ buddy }) => {
  const instance = await buddy.createInstance('codemode-settings')
  let desktop = await instance.launch()
  const open = async () => {
    await openSettings(desktop.page)
    await desktop.page.locator('.desktop-settings-sidebar').getByRole('link', { name: '运行时', exact: true }).click()
  }
  const row = () => desktop.page.getByTestId('codemode-setting')
  const select = name => row().getByRole('button', { name, exact: true })
  const runtime = () => desktop.page.evaluate(async () => (await window.lexoraDesktop.settings.get()).runtime)
  await open()
  await expect(select('混合调用')).toHaveAttribute('aria-pressed', 'true')
  await expect(row()).toContainText('简单操作可直接调用工具')
  await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { codemodeWorkerLimit: 3, codemodeOverflow: 'reject' } }))
  await select('代码编排').press('Space')
  await expect.poll(runtime).toMatchObject({ codemode: 'only', codemodeWorkerLimit: 3, codemodeOverflow: 'reject' })
  await expect(row()).toContainText('普通工具必须通过代码编排调用')
  await instance.stop()
  desktop = await instance.launch()
  await open()
  await expect(select('代码编排')).toHaveAttribute('aria-pressed', 'true')
  await select('关闭').click()
  await expect.poll(runtime).toMatchObject({ codemode: 'off', codemodeWorkerLimit: 3, codemodeOverflow: 'reject' })
  await expect(desktop.page.getByTestId('codemode-concurrency-setting')).toHaveCount(0)
  await expect(desktop.page.getByTestId('codemode-worker-limit-setting')).toHaveCount(0)
  await instance.stop()
  desktop = await instance.launch()
  await open()
  await expect(select('关闭')).toHaveAttribute('aria-pressed', 'true')
  await select('混合调用').click()
  await expect.poll(runtime).toMatchObject({ codemode: 'on', codemodeWorkerLimit: 3, codemodeOverflow: 'reject' })
  await expect(desktop.page.getByTestId('codemode-worker-limit-setting').locator('input.n-input__input-el')).toHaveValue('3')
  await expect(desktop.page.getByTestId('codemode-overflow-setting').getByRole('button', { name: '返回繁忙', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(await fs.readFile(path.join(instance.home, 'config.toml'), 'utf8')).toContain('codemode = "on"')
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('global model retry settings preserve finite, unlimited and disabled values across restart', async ({ buddy }) => {
  const instance = await buddy.createInstance('model-retry-settings')
  let desktop = await instance.launch()
  await openSettings(desktop.page)
  await desktop.page.locator('.desktop-settings-sidebar').getByRole('link', { name: '运行时', exact: true }).click()
  const row = () => desktop.page.getByTestId('model-retry-limit-setting')
  const countRow = () => desktop.page.getByTestId('model-retry-count-setting')
  const input = () => countRow().locator('input.n-input__input-el')
  const limit = () => desktop.page.evaluate(async () => (await window.lexoraDesktop.settings.get()).runtime.modelRetryLimit)
  const mode = label => row().getByRole('button', { name: label, exact: true })
  const select = label => mode(label).click()
  await expect(mode('次数')).toHaveAttribute('aria-pressed', 'true')
  await expect(input()).toHaveValue('3')
  await input().fill('12')
  expect(await limit()).toBe(3)
  await input().press('Enter')
  await expect.poll(limit).toBe(12)
  await expect(input()).toBeEnabled()
  await mode('无限').press('Space')
  await expect.poll(limit).toBe('unlimited')
  await expect(mode('无限')).toHaveAttribute('aria-pressed', 'true')
  await expect(countRow()).toHaveCount(0)
  await select('禁用')
  await expect.poll(limit).toBe(0)
  await select('无限')
  await expect.poll(limit).toBe('unlimited')
  await instance.stop()
  desktop = await instance.launch()
  await openSettings(desktop.page)
  await desktop.page.locator('.desktop-settings-sidebar').getByRole('link', { name: '运行时', exact: true }).click()
  await expect(mode('无限')).toHaveAttribute('aria-pressed', 'true')
  await expect(countRow()).toHaveCount(0)
  expect(await limit()).toBe('unlimited')
  await select('次数')
  await expect(input()).toHaveValue('3')
  await input().fill('5')
  await input().press('Tab')
  await expect.poll(limit).toBe(5)
  await expect(input()).toBeEnabled()
  await select('禁用')
  await expect.poll(limit).toBe(0)
  await expect(countRow()).toHaveCount(0)
  expect(await fs.readFile(path.join(instance.home, 'config.toml'), 'utf8')).toContain('model_retry_limit = 0')
  await desktop.app.evaluate(({ ipcMain }) => {
    const gate = new Promise(resolve => globalThis.releaseRetrySettingFailure = resolve)
    ipcMain.removeHandler('lexora:settings:update')
    ipcMain.handle('lexora:settings:update', async () => {
      await gate
      throw new Error('Isolated retry-setting save failure')
    })
  })
  await select('次数')
  try {
    await expect(mode('次数')).toHaveAttribute('aria-pressed', 'true')
    await expect(mode('无限')).toBeDisabled()
    await expect(input()).toHaveValue('3')
    await expect(input()).toBeDisabled()
    expect(await limit()).toBe(0)
  }
  finally {
    await desktop.app.evaluate(() => globalThis.releaseRetrySettingFailure())
  }
  await expect(desktop.page.getByText('保存失败，已恢复原设置', { exact: true })).toBeVisible()
  await expect(mode('禁用')).toHaveAttribute('aria-pressed', 'true')
  await expect(mode('次数')).toBeEnabled()
  await expect(countRow()).toHaveCount(0)
  expect(await limit()).toBe(0)
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('MCP quick controls require execution confirmation, read caches offline and preserve credentials and policy', async ({ buddy }) => {
  const instance = await buddy.createInstance('mcp-quick-controls')
  const desktop = await instance.launch()
  await desktop.page.evaluate(() => window.lexoraDesktop.settings.update({ runtime: { codemode: 'off' } }))
  await useSyntheticCredentialStorage(desktop)
  const { page } = desktop
  const fixtureServer = fileURLToPath(new URL('../../../apps/buddy/service/src/connectors/mcp/__tests__/fixtures/process-contract-server.mjs', import.meta.url))
  const pidFile = path.join(instance.home, 'mcp-server.pid')
  const barePidFile = path.join(instance.home, 'mcp-bare-server.pid')
  await page.evaluate(async ({ command, fixtureServer, pidFile, barePidFile }) => {
    const connectors = window.lexoraDesktop.localChat.connectors
    await connectors.upsert({
      config: { id: 'local-fixture', name: '本地验收', transport: 'stdio', command, args: [fixtureServer, `--pid-file=${pidFile}`], cwd: null, enabled: false, toolExposure: 'deferred' },
      credential: { mode: 'replace', value: { type: 'stdio', env: { MCP_TOKEN: 'fixture-token' } } },
    })
    await connectors.upsert({
      config: { id: 'bare-fixture', name: '无凭据验收', transport: 'stdio', command, args: [fixtureServer, `--pid-file=${barePidFile}`], cwd: null, enabled: false, toolExposure: 'deferred' },
      credential: { mode: 'clear' },
    })
    await connectors.upsert({
      config: { id: 'legacy-hidden', name: '原隐藏连接', transport: 'streamable-http', url: 'https://mcp.example.test/mcp?key=fixture-only', enabled: false, toolExposure: 'hidden' },
      credential: { mode: 'keep' },
    })
  }, { command: process.execPath, fixtureServer, pidFile, barePidFile })
  const savedCredentials = async () => {
    const directory = path.join(instance.home, 'buddy/secrets/connectors')
    return Promise.all((await fs.readdir(directory)).sort().map(async name => [name, (await fs.readFile(path.join(directory, name))).toString('base64')]))
  }
  const originalCredentials = await savedCredentials()
  const quick = page.locator('.mcp-quick-panel')
  const local = quick.getByRole('article', { name: '本地验收', exact: true })
  const editor = page.locator('.desktop-chat-composer__prosemirror:visible')
  await editor.fill('/mcp 待继续的草稿')
  await editor.press('Enter')
  await expect(quick).toBeVisible()
  await expect(editor).toContainText('待继续的草稿')
  await expect(quick).not.toContainText('fixture-only')
  await expect(quick).not.toContainText(fixtureServer)
  const toggle = local.getByRole('switch')
  const confirmation = page.locator('.n-dialog').filter({ hasText: '运行这个本地命令？' })
  await toggle.click()
  await expect(confirmation).toContainText(fixtureServer)
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await expect(toggle).not.toBeChecked()
  expect(await fs.stat(pidFile).then(() => true, () => false)).toBe(false)
  await toggle.click()
  await confirmation.getByRole('button', { name: '确认并继续', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.connectors.list()).find(connector => connector.id === 'local-fixture'))).toMatchObject({ enabled: true, runtime: { status: 'ready', toolCount: 4 } })
  await expect(local.getByRole('button', { name: /4 个工具/ })).toBeEnabled()
  const originalPid = await fs.readFile(pidFile, 'utf8')
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect.poll(() => page.evaluate(async () => (await window.lexoraDesktop.localChat.connectors.list()).find(connector => connector.id === 'local-fixture'))).toMatchObject({ enabled: false, runtime: { status: 'disabled', toolCount: 4 } })
  await local.getByRole('button', { name: /4 个缓存工具/ }).click()
  const tools = page.locator('.n-modal').filter({ has: page.getByPlaceholder('搜索工具名称或能力') })
  await expect(tools.locator('.mcp-settings__tool')).toHaveCount(4)
  expect(await fs.readFile(pidFile, 'utf8')).toBe(originalPid)
  await page.keyboard.press('Escape')
  await expect(tools).toBeHidden()
  await quick.getByRole('button', { name: '管理连接', exact: true }).click()
  const card = page.getByRole('article', { name: '本地验收', exact: true })
  await card.getByRole('button', { name: '编辑连接', exact: true }).click()
  const form = page.locator('.mcp-editor')
  await form.getByText('工具设置（高级）', { exact: true }).click()
  await form.locator('.n-form-item').filter({ hasText: '工具使用方式' }).locator('.n-select').click()
  await page.locator('.n-base-select-menu:visible').getByText('仅通过代码编排', { exact: true }).click()
  await form.getByRole('button', { name: '保存', exact: true }).click()
  await expect(form).toBeHidden()
  const bare = page.getByRole('article', { name: '无凭据验收', exact: true })
  await bare.getByRole('switch').click()
  await confirmation.getByRole('button', { name: '确认并继续', exact: true }).click()
  await expect(bare).toContainText('已连接')
  const barePid = await fs.readFile(barePidFile, 'utf8')
  await bare.getByRole('button', { name: '编辑连接', exact: true }).click()
  await form.getByRole('textbox', { name: '名称', exact: true }).fill('无凭据验收已更新')
  await form.getByText('工具设置（高级）', { exact: true }).click()
  await form.locator('.n-form-item').filter({ hasText: '工具使用方式' }).locator('.n-select').click()
  await page.locator('.n-base-select-menu:visible').getByText('仅通过代码编排', { exact: true }).click()
  await form.getByRole('button', { name: '保存', exact: true }).click()
  await expect(form).toBeHidden()
  await expect(page.getByRole('article', { name: '无凭据验收已更新', exact: true })).toContainText('已连接')
  expect(await fs.readFile(barePidFile, 'utf8')).toBe(barePid)
  expect(() => process.kill(Number.parseInt(barePid, 10), 0)).not.toThrow()
  expect(await page.evaluate(async () => (await window.lexoraDesktop.localChat.connectors.list()).find(connector => connector.id === 'bare-fixture'))).toMatchObject({ enabled: true, executionConfirmed: true, credentialConfigured: false, runtime: { toolCount: 4 } })
  expect(await page.evaluate(async () => Object.fromEntries((await window.lexoraDesktop.localChat.connectors.list()).map(({ id, toolExposure }) => [id, toolExposure])))).toEqual({
    'local-fixture': 'codemode',
    'bare-fixture': 'codemode',
    'legacy-hidden': 'hidden',
  })
  expect(await page.evaluate(async () => (await window.lexoraDesktop.settings.get()).runtime.codemode)).toBe('off')
  expect(await savedCredentials()).toEqual(originalCredentials)
  expect(await page.evaluate(() => window.lexoraDesktop.localChat.conversations.list(100))).toEqual([])
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

async function openSettings(page) {
  await page.locator('.desktop-app-sidebar').getByRole('button', { name: '设置', exact: true }).click()
  await page.locator('.desktop-settings-sidebar').getByRole('link', { name: '常规', exact: true }).click()
  await expect(page).toHaveURL(/#\/settings\/general$/)
}

test('resource panel automatic collapse is opt-in and persists across restart', async ({ buddy }) => {
  const instance = await buddy.createInstance('resource-panel-collapse')
  let desktop = await instance.launch()
  const panel = () => desktop.page.getByTestId('task-context-panel')
  const autoCollapse = () => desktop.page.getByTestId('context-panel-auto-collapse-setting').getByRole('switch')
  async function closeBrowser() {
    await desktop.page.locator('.desktop-app-sidebar').getByRole('button', { name: '任务', exact: true }).click()
    if (!await panel().isVisible())
      await desktop.page.getByTestId('context-panel-toggle').click()
    await panel().getByRole('button', { name: '浏览器', exact: true }).click()
    await expect(panel().getByRole('tab')).toHaveCount(1)
    await expect.poll(() => desktop.page.evaluate(async () => (await window.lexoraDesktop.browser.listGuests()).length)).toBe(1)
    await panel().locator('.desktop-task-context-panel__tab-close').click()
    await expect.poll(() => desktop.page.evaluate(async () => (await window.lexoraDesktop.browser.listGuests()).length)).toBe(0)
  }
  await openSettings(desktop.page)
  await expect(autoCollapse()).not.toBeChecked()
  await closeBrowser()
  await expect(panel()).toBeVisible()
  await expect(panel().getByRole('tab')).toHaveCount(0)
  await openSettings(desktop.page)
  await autoCollapse().click()
  await expect(autoCollapse()).toBeChecked()
  await instance.stop()
  desktop = await instance.launch()
  await openSettings(desktop.page)
  await expect(autoCollapse()).toBeChecked()
  await closeBrowser()
  await expect(panel()).toBeHidden()
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

function panelSettings(page) {
  return page.evaluate(async () => {
    const { desktop } = await window.lexoraDesktop.settings.get()
    return { global: desktop.contextPanelGlobal, mode: desktop.contextPanelMode }
  })
}
async function writeSettingsPlugin(directory, conditional = false) {
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, 'extension.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'tests.settings',
    name: '注册设置',
    version: '1.0.0',
    apiVersion: 3,
    engines: { lexora: '*' },
    entry: 'extension.js',
    contributes: { conditions: conditional ? [{ id: 'tests.settings.available', inputs: ['form'] }] : [], commands: [{ id: 'tests.settings.open', title: 'Open fixture' }], views: [{ id: 'tests.settings.view', title: 'Fixture view', resource: 'none', entry: 'view.js' }], settings: {
      modules: [{ id: 'tests.settings.module', title: '注册设置' }],
      groups: [
        { id: 'tests.settings.group', module: 'tests.settings.module', title: '插件分组' },
        { id: 'tests.settings.extra', module: 'settings.general', title: '附加分组', order: 5 },
      ],
      items: [
        { id: 'tests.settings.enabled', key: 'enabled', group: 'tests.settings.group', type: 'boolean', title: '启用', default: false },
        { id: 'tests.settings.label', key: 'label', group: 'tests.settings.group', type: 'string', title: '名称', default: '', ...(conditional ? { enabledWhen: { condition: 'tests.settings.available' } } : {}) },
        { id: 'tests.settings.inline', key: 'inline', group: 'settings.general.general', type: 'boolean', title: '分组内单项', default: false },
        { id: 'tests.settings.extra-item', key: 'extra', group: 'tests.settings.extra', type: 'number', title: '数值', default: 0 },
      ],
    } },
  }))
  await fs.writeFile(path.join(directory, 'extension.js'), `export function activate(context) { ${conditional ? 'context.conditions.register(\'tests.settings.available\', () => true);' : ''} context.commands.register('tests.settings.open', async () => { await context.storage.set({ retained: true }); await context.views.open('tests.settings.view', { state: { position: 17 } }); }); }\n`)
  await fs.writeFile(path.join(directory, 'view.js'), 'export function render(context, container) { container.textContent = "Fixture view"; }\n')
}
