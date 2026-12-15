import { popupDocument } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'

test('resource tabs move by pointer and keyboard without activating, detaching, or crossing the pin boundary', async ({ buddy }) => {
  const instance = await buddy.createInstance('context-panel-order')
  const { app, page } = await instance.launch()
  const panel = page.getByTestId('task-context-panel')
  const toggle = page.getByTestId('context-panel-toggle')
  if (await toggle.getAttribute('aria-expanded') === 'false')
    await toggle.click()
  await panel.getByTestId('context-panel-maximize').click()
  await expect(panel.getByTestId('context-panel-maximize')).toHaveAttribute('aria-pressed', 'true')
  await panel.getByRole('button', { name: '浏览器', exact: true }).click()
  for (let i = 0; i < 2; i++) {
    await panel.getByTestId('context-add-tab').click()
    const popup = await popupDocument(page, '.desktop-task-context-panel__menu')
    await popup.getByRole('menuitem', { name: '浏览器', exact: true }).click()
  }

  const tabs = panel.getByRole('tab')
  const order = () => tabs.evaluateAll(nodes => nodes.map(node => node.id))
  await expect(tabs).toHaveCount(3)
  const [first, second, third] = await order()
  const windows = app.windows().length
  const tab = id => panel.locator(`[role="tab"][id="${id}"]`)
  const row = id => panel.locator('[data-resource-tab]').filter({ has: page.locator(`[role="tab"][id="${id}"]`) })
  await expect(tab(third)).toHaveAttribute('aria-selected', 'true')
  await tab(first).click({ button: 'right' })
  const menu = await popupDocument(page)
  await menu.locator('.n-dropdown-menu:visible').getByText('固定', { exact: true }).click()
  await expect(row(first)).toHaveAttribute('data-pinned', 'true')
  await expect(menu.locator('.n-dropdown-menu')).toHaveCount(0)

  async function holdOver(source, destination) {
    const from = await tab(source).boundingBox()
    const to = await tab(destination).boundingBox()
    const x = from.x + from.width / 2
    const y = from.y + from.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 10, y, { steps: 4 })
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
  }

  await holdOver(second, first)
  await page.mouse.up()
  await expect.poll(order).toEqual([first, second, third])
  await holdOver(second, third)
  await expect(row(third)).toHaveAttribute('data-drop-edge', 'right')
  await page.mouse.up()
  await expect.poll(order).toEqual([first, third, second])
  await expect(tab(third)).toHaveAttribute('aria-selected', 'true')

  await tab(second).focus()
  await page.keyboard.press('Shift+F10')
  await expect((await popupDocument(page)).locator('.n-dropdown-menu:visible').getByText('向左移动标签')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(order).toEqual([first, second, third])
  await expect(tab(second)).toBeFocused()
  await expect(tab(third)).toHaveAttribute('aria-selected', 'true')
  expect(app.windows()).toHaveLength(windows)
})
