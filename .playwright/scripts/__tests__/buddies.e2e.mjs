import { expect, test, useSyntheticCredentialStorage } from '../fixtures/electron.mjs'

async function openBuddies(page) {
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '伙伴', exact: true }).click()
  await expect(page.getByRole('heading', { name: '伙伴配置' })).toBeVisible()
}

test('NPC team collaboration preserves members and concurrency across disable, restart and restore', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('npc-team-switch')
  let desktop = await instance.launch()
  let { page } = desktop
  await openBuddies(page)
  const original = await page.evaluate(() => window.lexoraDesktop.localChat.buddies.get('default'))
  const team = page.getByTestId('buddy-npc-team')
  const toggle = team.getByRole('switch', { name: '小队协作', exact: true })
  await expect(toggle).toBeChecked()
  await expect(team.locator('header')).not.toContainText('已停用')
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(team.locator('header')).toContainText('已停用')
  await expect.poll(() => team.locator('[data-npc-id] img').evaluateAll(images => images.every(image => getComputedStyle(image).filter === 'grayscale(1)'))).toBe(true)
  const save = page.getByTestId('buddy-settings-actions').getByRole('button', { name: '保存配置', exact: true })
  await save.click()
  await expect(save).toBeDisabled()
  expect((await page.evaluate(() => window.lexoraDesktop.localChat.buddies.get('default'))).settings)
    .toEqual({ ...original.settings, npcTeamEnabled: false })
  await team.screenshot({ animations: 'disabled', path: testInfo.outputPath('npc-team-disabled.png') })

  await instance.stop()
  desktop = await instance.launch()
  page = desktop.page
  await openBuddies(page)
  const restoredTeam = page.getByTestId('buddy-npc-team')
  const restoredToggle = restoredTeam.getByRole('switch', { name: '小队协作', exact: true })
  await expect(restoredToggle).not.toBeChecked()
  await expect(restoredTeam.locator('[data-npc-id]')).toHaveCount(original.settings.npcIds.length)
  await restoredToggle.click()
  const restoredSave = page.getByTestId('buddy-settings-actions').getByRole('button', { name: '保存配置', exact: true })
  await restoredSave.click()
  await expect(restoredSave).toBeDisabled()
  expect((await page.evaluate(() => window.lexoraDesktop.localChat.buddies.get('default'))).settings).toEqual(original.settings)
  await expect(restoredTeam.locator('header')).not.toContainText('已停用')
  await expect.poll(() => restoredTeam.locator('[data-npc-id] img').evaluateAll(images => images.every(image => getComputedStyle(image).filter === 'grayscale(0)'))).toBe(true)
  await restoredTeam.screenshot({ animations: 'disabled', path: testInfo.outputPath('npc-team-enabled.png') })
  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
  await restoredToggle.click()
  await restoredTeam.screenshot({ animations: 'disabled', path: testInfo.outputPath('npc-team-disabled-dark.png') })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => restoredTeam.locator('[data-npc-id] img').evaluateAll(images => images.every(image => getComputedStyle(image).transitionDuration === '0s'))).toBe(true)
  await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.getTitle().includes('Lexora')).setSize(980, 640))
  await expect(restoredToggle).toBeVisible()
  await restoredTeam.screenshot({ animations: 'disabled', path: testInfo.outputPath('npc-team-disabled-narrow.png') })
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('companion profiles persist through restart and the default stays protected from deletion', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('buddies-catalog')
  let desktop = await instance.launch()
  let { page } = desktop
  await openBuddies(page)
  await page.getByRole('button', { name: '添加伙伴 · 主角', exact: true }).click()
  await expect(page.getByRole('button', { name: '创建伙伴', exact: true })).toBeDisabled()
  await page.getByLabel('名称', { exact: true }).fill('星野')
  await page.getByRole('button', { name: '创建伙伴', exact: true }).click()
  await expect(page.getByRole('heading', { name: '星野', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '编辑资料', exact: true }).click()
  await page.getByLabel('名称', { exact: true }).fill('星野助手')
  await page.getByLabel('简介', { exact: true }).fill('一起整理思路。')
  await page.getByRole('button', { name: '保存更改', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.getByRole('heading', { name: '星野助手', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '设为默认', exact: true }).click()
  await expect(page.getByTestId('buddy-list').getByRole('link', { name: /星野助手/ })).toContainText('默认')
  await expect(page.getByTestId('buddy-profile-actions').getByRole('button', { name: '删除伙伴', exact: true })).toBeDisabled()
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])

  await instance.stop()
  desktop = await instance.launch()
  page = desktop.page
  await openBuddies(page)
  const list = page.getByTestId('buddy-list')
  const companion = list.getByRole('link', { name: /星野助手/ })
  await expect(companion).toContainText('默认')
  await companion.click()
  await page.getByRole('button', { name: '编辑资料', exact: true }).click()
  await expect(page.getByLabel('名称', { exact: true })).toHaveValue('星野助手')
  await expect(page.getByLabel('简介', { exact: true })).toHaveValue('一起整理思路。')
  await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
  await page.screenshot({ animations: 'disabled', path: testInfo.outputPath('companion-restored.png') })
  await list.getByRole('link', { name: /Lexora/ }).click()
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '设为默认', exact: true }).click()
  await expect(list.getByRole('link', { name: /Lexora/ })).toContainText('默认')
  await companion.click()
  await page.getByTestId('buddy-profile-actions').getByRole('button', { name: '删除伙伴', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '删除伙伴', exact: true }).click()
  await expect(companion).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Lexora', exact: true })).toBeVisible()
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('cancelling companion profile edits leaves the saved profile unchanged', async ({ buddy }) => {
  const instance = await buddy.createInstance('buddy-profile-cancel')
  const desktop = await instance.launch()
  const { page } = desktop
  await openBuddies(page)
  await page.getByRole('button', { name: '添加伙伴 · 主角', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await page.getByLabel('名称', { exact: true }).fill('未保存的新伙伴')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('buddy-list').getByRole('link', { name: /未保存的新伙伴/ })).toHaveCount(0)
  await page.getByRole('button', { name: '编辑资料', exact: true }).click()
  const name = page.getByLabel('名称', { exact: true })
  const description = page.getByLabel('简介', { exact: true })
  const savedName = await name.inputValue()
  const savedDescription = await description.inputValue()
  await name.fill('未保存的名称')
  await description.fill('未保存的简介')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: '编辑资料', exact: true }).click()
  await expect(name).toHaveValue(savedName)
  await expect(description).toHaveValue(savedDescription)
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('buddy and composer offer the same enabled chat models and follow catalog changes', async ({ buddy }) => {
  const instance = await buddy.createInstance('buddy-model-candidates')
  const { page } = await instance.launch()
  await page.evaluate(async () => {
    const { providers } = window.lexoraDesktop.localChat
    const provider = {
      id: 'picker-fixture',
      displayName: 'Picker fixture',
      api: 'openai-completions',
      authentication: 'none',
      baseUrl: 'http://127.0.0.1:9/v1',
      enabled: true,
    }
    const model = (id, type = 'chat', input = ['text']) => ({ id, type, input, reasoning: false })
    await providers.upsertCustom({
      ...provider,
      models: [
        model('vision-chat', 'chat', ['text', 'image']),
        model('second-chat'),
        model('image', 'image-generation'),
        model('listen', 'transcription'),
        model('speak', 'speech'),
      ],
    })
    await providers.setModelEnabled(provider.id, 'second-chat', false)
    await providers.upsertCustom({ ...provider, id: 'picker-off', displayName: 'Picker fixture offline', enabled: false, models: [model('off-chat')] })
  })
  const picker = page.locator('.desktop-model-picker')
  const candidates = picker.getByRole('menuitemradio')
  async function expectFixtureChoices() {
    await picker.getByRole('textbox').fill('Picker fixture')
    await expect(picker.getByRole('button', { name: /Picker fixture/ })).toHaveCount(1)
    await expect(candidates).toHaveCount(1)
    await expect(candidates).toHaveAccessibleName('vision-chat vision-chat')
  }
  await page.locator('.desktop-model-selector__trigger:visible').click()
  await page.locator('.desktop-model-selector__advanced').click()
  await page.locator('.desktop-model-selector__panel--advanced').getByRole('button', { name: /^模型/ }).click()
  await expectFixtureChoices()
  await candidates.click()
  await page.keyboard.press('Escape')
  await openBuddies(page)
  await page.getByTestId('buddy-settings').locator('.buddy-model-picker').click()
  await expectFixtureChoices()
  await page.evaluate(() => window.lexoraDesktop.localChat.providers.setModelEnabled('picker-fixture', 'second-chat', true))
  await expect(candidates).toHaveCount(2)
  await expect(picker.getByRole('menuitemradio', { name: 'second-chat second-chat' })).toBeVisible()
  await page.evaluate(() => window.lexoraDesktop.localChat.providers.setEnabled('picker-fixture', false))
  await expect(picker).toBeVisible()
  await expect(candidates).toHaveCount(0)
})

for (const kind of ['actor', 'npc']) {
  test(`${kind} reasoning preferences persist and adapt to model capabilities`, async ({ buddy }, testInfo) => {
    const instance = await buddy.createInstance(`${kind}-reasoning`)
    let desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    let { page } = desktop
    const companion = await page.evaluate(async (kind) => {
      const { providers, buddies } = window.lexoraDesktop.localChat
      await providers.upsertCustom({
        id: 'reasoning-fixture',
        displayName: 'Reasoning fixture',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:9/v1',
        enabled: true,
        models: ['wide', 'compatible', 'limited', 'plain'].map(id => ({
          id: `reasoning-${id}`,
          name: `Reasoning ${id}`,
          input: ['text'],
          reasoning: id !== 'plain',
          contextWindow: 128000,
          maxTokens: 1024,
        })),
      })
      const stop = providers.onAuthChallenge((challenge) => {
        if (challenge.providerId === 'reasoning-fixture' && challenge.type === 'secret')
          void providers.respondToAuth(challenge.challengeId, 'offline-fixture-key')
      })
      try {
        await providers.login('reasoning-fixture', 'api_key')
      }
      finally {
        stop()
      }
      for (const id of ['wide', 'compatible', 'limited']) {
        await providers.setModelCapabilities('reasoning-fixture', `reasoning-${id}`, {
          reasoningOptions: id === 'limited' ? ['low', 'medium'] : ['off', 'low', 'medium', 'high'],
        })
      }
      return kind === 'actor' ? buddies.get('default') : buddies.create({ kind: 'npc', name: '推理核验员' })
    }, kind)
    await page.reload()
    await openBuddies(page)
    if (kind === 'npc')
      await page.getByTestId('buddy-list').getByRole('link', { name: /推理核验员/ }).click()
    const settings = () => page.getByTestId('buddy-settings')
    const effort = () => settings().getByRole('button', { name: /^推理强度/ })
    const save = () => page.getByTestId('buddy-settings-actions').getByRole('button', { name: '保存配置', exact: true })
    const stored = () => page.evaluate(id => window.lexoraDesktop.localChat.buddies.get(id), companion.id)
    const selectModel = async (id) => {
      await settings().locator('.buddy-model-picker').click()
      await page.locator('.desktop-model-picker').getByRole('menuitemradio', { name: `Reasoning ${id} reasoning-${id}`, exact: true }).click()
    }
    await expect(effort()).toHaveCount(0)
    await selectModel('wide')
    await expect(effort()).toHaveText('Medium')
    await effort().click()
    await expect(page.locator('.desktop-reasoning-picker').getByRole('menuitemradio')).toHaveText(['Off', 'Low', 'Medium', 'High'])
    await page.getByRole('menuitemradio', { name: 'High', exact: true }).click()
    await expect(effort()).toHaveText('High')
    expect((await stored()).settings.model).toBeNull()
    await save().click()
    await expect(save()).toBeDisabled()
    expect((await stored()).settings.model).toEqual({ providerId: 'reasoning-fixture', modelId: 'reasoning-wide', reasoning: 'high', serviceTier: null })
    await selectModel('wide')
    await expect(effort()).toHaveText('High')
    await expect(save()).toBeDisabled()
    await selectModel('compatible')
    await expect(effort()).toHaveText('High')
    await selectModel('limited')
    await expect(effort()).toHaveText('Medium')
    await effort().click()
    await expect(page.locator('.desktop-reasoning-picker').getByRole('menuitemradio')).toHaveText(['Low', 'Medium'])
    await page.getByRole('menuitemradio', { name: 'Low', exact: true }).click()
    await selectModel('plain')
    await expect(effort()).toHaveCount(0)
    await save().click()
    await expect(save()).toBeDisabled()
    expect((await stored()).settings.model.reasoning).toBeNull()
    await page.getByTestId('buddy-settings').getByRole('button', { name: kind === 'npc' ? '继承调用者当前请求模型' : '使用应用默认模型', exact: true }).click()
    await save().click()
    await expect(save()).toBeDisabled()
    expect((await stored()).settings.model).toBeNull()
    await selectModel('wide')
    await effort().click()
    await page.getByRole('menuitemradio', { name: 'High', exact: true }).click()
    await save().click()
    await expect(save()).toBeDisabled()
    await settings().screenshot({ animations: 'disabled', path: testInfo.outputPath(`${kind}-reasoning-light.png`) })

    await instance.stop()
    desktop = await instance.launch()
    await useSyntheticCredentialStorage(desktop)
    page = desktop.page
    await openBuddies(page)
    if (kind === 'npc')
      await page.getByTestId('buddy-list').getByRole('link', { name: /推理核验员/ }).click()
    await expect(effort()).toHaveText('High')
    expect((await stored()).settings.model.reasoning).toBe('high')
    await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-dark' } }))
    await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'dark')
    await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => window.getTitle().includes('Lexora')).setSize(980, 640))
    await effort().click()
    await expect(page.getByRole('menuitemradio', { name: 'High', exact: true })).toBeChecked()
    await page.screenshot({ animations: 'disabled', path: testInfo.outputPath(`${kind}-reasoning-dark-narrow.png`) })
    await page.getByRole('menuitemradio', { name: 'Off', exact: true }).click()
    await page.getByTestId('buddy-settings-actions').getByRole('button', { name: '放弃更改', exact: true }).click()
    await expect(effort()).toHaveText('High')
    expect(desktop.diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  })
}
