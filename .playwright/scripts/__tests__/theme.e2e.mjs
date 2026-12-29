import fs from 'node:fs/promises'
import path from 'node:path'
import { expect, test } from '../fixtures/electron.mjs'

const archive = { schemaVersion: 1, label: 'Isolated theme', appearance: 'dark', document: { schemaVersion: 1, colors: { accent: '#96304d' } } }

test('theme selector follows system appearance, searches the catalog and persists its choice', async ({ buddy }) => {
  const instance = await buddy.createInstance('theme-selector')
  let { app, page, diagnostics } = await instance.launch()
  const readWindowColor = async () => (await app.browserWindow(page)).evaluate(window => window.getBackgroundColor().toLowerCase())
  const selectTheme = id => page.evaluate(id => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id } }), id)
  await selectTheme('system')
  const systemDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors)
  await app.evaluate(({ nativeTheme }, dark) => {
    globalThis.systemThemeDescriptor = Object.getOwnPropertyDescriptor(nativeTheme, 'shouldUseDarkColors')
    Object.defineProperty(nativeTheme, 'shouldUseDarkColors', { configurable: true, get: () => !dark })
    nativeTheme.emit('updated')
  }, systemDark)
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', systemDark ? 'light' : 'dark')
  expect(await page.evaluate(() => !!document.activeViewTransition)).toBe(false)
  await selectTheme(`lexora.themes.classic-${systemDark ? 'dark' : 'light'}`)
  await app.evaluate(({ nativeTheme }) => {
    Object.defineProperty(nativeTheme, 'shouldUseDarkColors', globalThis.systemThemeDescriptor)
    delete globalThis.systemThemeDescriptor
    nativeTheme.emit('updated')
  })
  await selectTheme('system')
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', systemDark ? 'dark' : 'light')
  expect(await app.evaluate(({ nativeTheme }) => ({ source: nativeTheme.themeSource, dark: nativeTheme.shouldUseDarkColors }))).toEqual({ source: 'system', dark: systemDark })
  await page.evaluate(() => window.location.hash = '/settings/appearance')
  const select = () => page.getByTestId('desktop-theme-select')
  await select().click()
  await expect(page.locator('.n-base-select-menu:visible')).toHaveCount(1)
  await select().locator('.n-base-suffix').click()
  await expect(page.locator('.n-base-select-menu:visible')).toHaveCount(0)
  await select().click()
  await select().locator('input').fill('鸢尾')
  await select().locator('input').click()
  await expect(select().locator('input')).toHaveValue('鸢尾')
  await expect(page.locator('.n-base-select-menu:visible')).toHaveCount(1)
  await select().locator('input').press('Escape')
  await expect(page.locator('.n-base-select-menu:visible')).toHaveCount(0)
  await select().click()
  await select().locator('input').fill('鸢尾')
  await page.locator('.n-base-select-option').filter({ hasText: '鸢尾 · 深色' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.violet-dark')
  const selectedCanvas = await page.evaluate(async () => (await window.lexoraDesktop.themes.request({ action: 'active' })).active.colors.canvas.slice(0, 7).toLowerCase())
  await expect.poll(readWindowColor).toBe(selectedCanvas)
  const { token } = await page.evaluate(archive => window.lexoraDesktop.themes.request({ action: 'beginPreview', archive }), {
    ...archive,
    document: { schemaVersion: 1, colors: { canvas: '#21354bce', muted: '#abcfde' } },
  })
  await expect.poll(readWindowColor).toBe('#21354b')
  await page.evaluate(token => window.lexoraDesktop.themes.request({ action: 'cancelPreview', token }), token)
  await expect.poll(readWindowColor).toBe(selectedCanvas)
  await page.screenshot({ path: path.join(instance.artifactDirectory, 'selected-theme.png'), animations: 'disabled' })
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
  await instance.stop()
  ;({ app, page, diagnostics } = await instance.launch())
  await expect.poll(readWindowColor).toBe(selectedCanvas)
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.violet-dark')
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

test('manual appearance changes reveal the dark surface from the theme control in both directions', async ({ buddy }, testInfo) => {
  const instance = await buddy.createInstance('theme-eclipse')
  const { app, page, diagnostics } = await instance.launch()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'preference', preference: { id: 'lexora.themes.classic-light' } }))
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'light')
  const menu = page.locator('.desktop-account-menu')
  const moon = menu.getByRole('button', { name: '深色', exact: true })
  const sun = menu.getByRole('button', { name: '浅色', exact: true })
  async function captureEclipse(trigger, origin, dark, file) {
    const [animation] = await Promise.all([
      page.waitForFunction((appearance) => {
        if (document.documentElement.dataset.buddyTheme !== appearance)
          return
        const animation = document.getAnimations().find(item => item.id === 'buddy-theme-eclipse' && item.playState === 'running')
        if (!animation)
          return
        animation.pause()
        animation.currentTime = animation.effect.getTiming().duration / 3
        return animation
      }, dark ? 'dark' : 'light', { timeout: 5000 }),
      trigger.click(),
    ])
    const { start, end, x, y, width, height } = await animation.evaluate((animation) => {
      const [from, to] = animation.effect.getKeyframes()
      const [x, y] = from['--buddy-eclipse-center'].split(' ').map(Number.parseFloat)
      return {
        start: Number.parseFloat(from['--buddy-eclipse-radius']),
        end: Number.parseFloat(to['--buddy-eclipse-radius']),
        x,
        y,
        width: innerWidth,
        height: innerHeight,
      }
    })
    await page.screenshot({ path: testInfo.outputPath(file) })
    const box = await origin.boundingBox()
    expect(Math.abs(x - box.x - box.width / 2)).toBeLessThan(2)
    expect(Math.abs(y - box.y - box.height / 2)).toBeLessThan(2)
    const radius = Math.hypot(Math.max(x, width - x), Math.max(y, height - y))
    if (dark) {
      expect(start).toBe(0)
      expect(end).toBeGreaterThanOrEqual(radius)
    }
    else {
      expect(start).toBeGreaterThan(0)
      expect(start).toBeLessThan(radius)
      expect(end).toBe(0)
    }
    return animation
  }
  await page.locator('.desktop-app-sidebar__profile:visible').click()
  await expect(moon).toBeVisible()
  await captureEclipse(moon, moon, true, '01-menu-night.png')
  const returning = await captureEclipse(sun, moon, false, '02-menu-day.png')
  await returning.evaluate(animation => animation.play())
  await page.waitForFunction(() => !document.activeViewTransition, null, { timeout: 3000 })
  await expect(sun).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await (await app.browserWindow(page)).evaluate(window => window.setSize(...window.getMinimumSize()))
  await page.evaluate(() => window.location.hash = '/settings/appearance')
  const select = page.getByTestId('desktop-theme-select')
  await select.click()
  await select.locator('input').fill('鸢尾')
  const settings = await captureEclipse(page.locator('.n-base-select-option').filter({ hasText: '鸢尾 · 深色' }), select, true, '03-settings-night.png')
  await settings.evaluate(animation => animation.play())
  await page.waitForFunction(() => !document.activeViewTransition, null, { timeout: 3000 })
  await select.click()
  await select.locator('input').fill('经典')
  await page.locator('.n-base-select-option').filter({ hasText: '经典 · 深色' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme-id', 'lexora.themes.classic-dark')
  expect(await page.evaluate(() => !!document.activeViewTransition)).toBe(false)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.desktop-app-sidebar__profile:visible').click()
  await sun.press('Enter')
  await expect(page.locator('html')).toHaveAttribute('data-buddy-theme', 'light')
  expect(await page.evaluate(() => !!document.activeViewTransition)).toBe(false)
  expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
})

for (const [directory, filename, content, code] of [
  ['extensions', 'installed.json', '{"version":1,"installed":', 'EXTENSION_REGISTRY_UNREADABLE'],
  ['themes', 'user-themes.json', '{"version":1,"themes":', 'EXTENSION_THEME_STORE_UNREADABLE'],
]) {
  test(`workbench starts and preserves damaged ${directory} data`, async ({ buddy }) => {
    const instance = await buddy.createInstance(`damaged-${directory}`)
    const file = path.join(instance.home, 'buddy', directory, filename)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
    const { page, diagnostics } = await instance.launch()
    await expect(page.locator('.desktop-chat-composer__prosemirror')).toBeVisible()
    await page.locator('.desktop-chat-composer__prosemirror').fill('Isolated draft remains editable.')
    await expect(page.locator('.desktop-chat-composer__prosemirror')).toHaveText('Isolated draft remains editable.')
    const snapshot = await page.evaluate(() => window.lexoraDesktop.themes.request({ action: 'active' }))
    expect(snapshot.active.descriptor.appearance).toBe('light')
    const error = await page.evaluate(async ({ directory, archive }) => {
      try {
        if (directory === 'extensions')
          await window.lexoraDesktop.extensions.list()
        else
          await window.lexoraDesktop.themes.request({ action: 'save', archive })
        return null
      }
      catch (error) { return error.message }
    }, { directory, archive })
    expect(error).toContain(code)
    await expect.poll(() => page.evaluate(async code => (await window.lexoraDesktop.app.logs.query({ level: 'warn', search: code })).records.some(record => record.errorCode === code), code)).toBe(true)
    expect(diagnostics.console.filter(item => item.type === 'pageerror')).toEqual([])
    await instance.stop()
    expect(await fs.readFile(file, 'utf8')).toBe(content)
  })
}
