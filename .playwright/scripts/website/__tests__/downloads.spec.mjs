import { expect, test } from '@playwright/test'

const proxyHosts = ['ghfast.top', 'gh-proxy.com', 'gh.monlor.com']
const releaseUrl = 'https://github.com/useLexora/Lexora/releases/tag/v99.1.0'
const assetBase = 'https://github.com/useLexora/Lexora/releases/download/v99.1.0/'
const assetNames = ['Lexora-Buddy-99.1.0-windows-x64.exe', 'Lexora-Buddy-99.1.0-arch-x86_64.pkg.tar.zst']

test.beforeEach(async ({ context }) => {
  await context.route('https://api.github.com/**', route => route.abort())
  await context.route('https://github.com/useLexora/Lexora/releases/download/**', route => route.abort())
})

test('proxy download is opt-in and follows the selected package', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByRole('button', { name: '下载 Lexora', exact: true })
  const help = page.getByRole('button', { name: '下载未开始？尝试代理下载', exact: true })
  const dialog = page.getByRole('dialog', { name: '下载未开始？', exact: true })
  await expect(help).toHaveCount(0)
  await trigger.click()
  const menu = page.getByRole('dialog', { name: '下载 Lexora', exact: true })
  const windows = menu.getByRole('link', { name: /^Windows/ })
  const originalUrl = `${assetBase}${assetNames[0]}`
  await expect(windows).toHaveAttribute('href', originalUrl)
  await windows.click()
  await expect(help).toBeVisible()
  await expect(dialog).not.toBeVisible()
  await expect(dialog).toBeVisible({ timeout: 8000 })
  await expect(dialog.getByText(assetNames[0], { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await expect(help).toBeVisible()
  await help.click()
  await expect(dialog.getByText(assetNames[0], { exact: true })).toBeVisible()
  await expect(dialog.getByText('代理由第三方运营。', { exact: false })).toBeVisible()
  for (const host of proxyHosts)
    await expect(dialog.getByRole('link', { name: host, exact: true })).toHaveAttribute('href', `https://${host}/${originalUrl}`)
  await expect(dialog.getByRole('link', { name: '重试 GitHub 直连', exact: true })).toHaveAttribute('href', originalUrl)
  await expect(dialog.getByRole('link', { name: '查看此版本与校验文件', exact: true })).toHaveAttribute('href', releaseUrl)
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await expect(help).toBeFocused()

  await trigger.click()
  await menu.getByRole('link', { name: /^Arch Linux/ }).click()
  await help.click()
  await expect(dialog.getByText(assetNames[1], { exact: true })).toBeVisible()
  await expect(dialog.getByRole('link', { name: proxyHosts[0], exact: true })).toHaveAttribute('href', `https://${proxyHosts[0]}/${assetBase}${assetNames[1]}`)
})

test('Linux users can download the published distribution packages without GitHub API access', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  await page.addInitScript(() => {
    const values = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', userAgentData: { platform: 'Linux', mobile: false } }
    for (const [name, value] of Object.entries(values))
      Object.defineProperty(navigator, name, { configurable: true, value })
  })
  await page.goto('/en/')
  await page.getByRole('button', { name: 'Download Lexora', exact: true }).click()
  const menu = page.getByRole('dialog', { name: 'Download Lexora', exact: true })
  await expect(menu.getByText('Linux detected. Choose a package for your distribution.', { exact: true })).toBeVisible()
  await expect(menu.getByText('Current OS', { exact: true })).toHaveCount(0)
  const deb = menu.getByRole('link', { name: /^Ubuntu \/ Debian/ })
  const originalUrl = `${assetBase}Lexora-Buddy-99.1.0-linux-amd64.deb`
  await expect(deb).toHaveAttribute('href', originalUrl)
  await expect(menu.getByRole('link', { name: /^Arch Linux/ })).toHaveAttribute('href', `${assetBase}${assetNames[1]}`)
  await deb.click()
  const dialog = page.getByRole('dialog', { name: 'Download not starting?', exact: true })
  await expect(dialog).toBeVisible({ timeout: 8000 })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Download not starting? Try a proxy', exact: true }).click()
  await expect(dialog.getByText('Ubuntu / Debian', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Retry directly from GitHub', exact: true })).toHaveAttribute('href', originalUrl)
  await expect(dialog.getByRole('link', { name: proxyHosts[0], exact: true })).toHaveAttribute('href', `https://${proxyHosts[0]}/${originalUrl}`)
})

test('the mobile menu opens with one published release and the independent Android version', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: '下载 Lexora', exact: true }).click()
  const menu = page.getByRole('dialog', { name: '下载 Lexora', exact: true })
  await expect(menu.getByRole('link', { name: /查看全部版本与校验文件/ })).toContainText('(v99.1.0)')
  await expect(menu.getByRole('link', { name: /^macOS/ })).toHaveAttribute('href', `${assetBase}Lexora-Buddy-99.1.0-macos-arm64.dmg`)
  const apk = 'Lexora-Android-4.1.2.apk'
  const android = menu.getByRole('link', { name: /^Android/ })
  await expect(android).toHaveAttribute('href', `${assetBase}${apk}`)
  await android.click()
  await page.getByRole('button', { name: '下载未开始？尝试代理下载', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '下载未开始？', exact: true })
  await expect(dialog.getByText(apk, { exact: true })).toBeVisible()
  await expect(dialog.getByRole('link', { name: proxyHosts[0], exact: true })).toHaveAttribute('href', `https://${proxyHosts[0]}/${assetBase}${apk}`)
  await expect(dialog.getByRole('link', { name: '查看此版本与校验文件', exact: true })).toHaveAttribute('href', releaseUrl)
})
