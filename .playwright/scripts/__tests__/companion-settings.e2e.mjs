import { expect, test } from '../fixtures/electron.mjs'

test('cancelled selections leave the companion unchanged and a pending draft survives creation and external removal', async ({ buddy }) => {
  const instance = await buddy.createInstance('companion-settings')
  const { page } = await instance.launch({ storageAuthority: 'sqlite' })
  const action = (scope, name) => scope.getByRole('button', { name, exact: true })
  await action(page.locator('#desktop-app-sidebar nav'), '伙伴').click()
  const settings = page.getByTestId('buddy-settings')
  const save = action(page, '保存配置')
  const discard = action(page, '放弃更改')
  const list = page.getByTestId('buddy-list')
  const team = page.locator('.buddy-npc-team-toggle').getByRole('switch')
  const dialog = page.getByRole('dialog')
  await expect(settings).toBeVisible()
  for (const name of ['直接工具', '可用 Skills']) {
    const group = settings.getByRole('group', { name, exact: true })
    await action(group, '指定').click()
    await action(dialog, '清空').click()
    await action(dialog, '取消').click()
    await expect(action(group, '全部')).toHaveAttribute('aria-pressed', 'true')
    await expect(save).toBeDisabled()
    await expect(discard).toHaveCount(0)
  }
  const tools = settings.getByRole('group', { name: '直接工具', exact: true })
  await action(tools, '指定').click()
  await action(dialog, '清空').click()
  await action(dialog, '确认').click()
  await expect(action(tools, '无')).toHaveAttribute('aria-pressed', 'true')
  await expect(save).toBeEnabled()
  await action(list, '添加伙伴 · 主角').click()
  await dialog.getByLabel('名称', { exact: true }).fill('临时伙伴')
  await action(dialog, '创建伙伴').click()
  const created = list.getByRole('link', { name: /临时伙伴/ })
  await expect(created).toHaveCount(1)
  await expect(list.getByRole('link', { name: /Lexora/ })).toHaveAttribute('aria-current', 'page')
  await expect(action(tools, '无')).toHaveAttribute('aria-pressed', 'true')
  await discard.click()
  await created.click()
  await expect(page.getByRole('heading', { name: '临时伙伴', exact: true })).toBeVisible()
  await team.click()
  await expect(action(page.getByTestId('buddy-profile-actions'), '删除伙伴')).toBeDisabled()
  await page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat.buddies
    const target = (await api.list()).buddies.find(value => value.name === '临时伙伴')
    await api.delete({ buddyId: target.id, expectedRevision: target.revision })
  })
  await expect(created).toHaveCount(0)
  await expect(save).toBeDisabled()
  await discard.click()
  await list.getByRole('link', { name: /Lexora/ }).click()
  await expect(page.getByRole('heading', { name: 'Lexora', exact: true })).toBeVisible()
  await expect(action(tools, '全部')).toHaveAttribute('aria-pressed', 'true')
})

test('a gallery larger than one RPC frame keeps the actor selectable after a Core restart', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'The daemon Desktop fixture requires Linux')
  const instance = await buddy.createInstance('companion-gallery')
  const options = { storageAuthority: 'sqlite', serviceMode: 'daemon' }
  await instance.launch({ storageAuthority: 'sqlite' })
  await instance.stop()
  const desktop = await instance.launch(options)
  const result = await desktop.page.evaluate(async () => {
    const api = window.lexoraDesktop.localChat.buddies
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext('2d')
    const pixels = ctx.createImageData(256, 256)
    const customAvatars = Array.from({ length: 6 }, () => {
      for (let i = 0; i < pixels.data.length; i += 65536)
        crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
      ctx.putImageData(pixels, 0, 0)
      return canvas.toDataURL()
    })
    const profile = await api.create({ kind: 'actor', name: '图库测试', avatar: customAvatars[0], customAvatars })
    const updated = await api.update({ buddyId: profile.id, expectedRevision: profile.revision, avatar: profile.customAvatars[1] })
    const catalog = await api.list()
    return {
      uploadBytes: customAvatars.reduce((total, source) => total + atob(source.split(',')[1]).length, 0),
      summary: catalog.buddies.find(buddy => buddy.id === profile.id),
      gallery: updated.customAvatars,
    }
  })
  expect(result.uploadBytes).toBeGreaterThan(1024 * 1024)
  expect(result.gallery).toHaveLength(6)
  expect(result.summary.avatar).toBe(result.gallery[1])
  expect(result.summary).not.toHaveProperty('customAvatars')
  await instance.stop()
  const { page } = await instance.launch(options)
  await page.locator('#desktop-app-sidebar nav').getByRole('button', { name: '伙伴', exact: true }).click()
  const list = page.getByTestId('buddy-list')
  await list.getByText('图库测试', { exact: true }).click()
  const image = list.locator(`img[src="lexora-avatar://image/${result.summary.avatar.slice(6)}"]`)
  await expect.poll(() => image.evaluate(element => element.naturalWidth)).toBe(256)
  const profile = await page.evaluate(id => window.lexoraDesktop.localChat.buddies.get(id), result.summary.id)
  expect(profile.customAvatars).toEqual(result.gallery)
})
