import type { BrowserWindow } from 'electron'
import type { BrowserScreenshotImage, BrowserScreenshotResult } from '../../../shared/browser/browserDesktopApi'
import type { ScreenshotDestination } from '../../../shared/browser/browserPreferences'
import type { BrowserPageScreenshot } from './BrowserHost'
import { writeFile } from 'node:fs/promises'
import { clipboard, ClipboardItem, dialog } from 'electron'

export class BrowserScreenshotService {
  async capture(window: BrowserWindow, destination: ScreenshotDestination, capturePage: () => Promise<BrowserPageScreenshot>): Promise<BrowserScreenshotResult> {
    const screenshot = await capturePage()
    if (destination === 'clipboard') {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([Uint8Array.from(screenshot.bytes)], { type: 'image/png' }) })])
      return 'copied'
    }
    const result = await dialog.showSaveDialog(window, {
      defaultPath: createScreenshotFileName(screenshot.title),
      filters: [{ extensions: ['png'], name: 'PNG image' }],
    })
    if (result.canceled || !result.filePath)
      return 'canceled'
    await writeFile(result.filePath, screenshot.bytes)
    return 'saved'
  }

  async captureImage(capturePage: () => Promise<BrowserPageScreenshot>): Promise<BrowserScreenshotImage> {
    const screenshot = await capturePage()
    return {
      name: createScreenshotFileName(screenshot.title),
      mimeType: 'image/png',
      bytes: screenshot.bytes,
    }
  }
}

function createScreenshotFileName(title: string): string {
  const base = [...title]
    .filter(character => (character.codePointAt(0) ?? 0) > 31)
    .join('')
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 80)
  const safeBase = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(base) ? `screenshot-${base}` : base
  return `${safeBase || 'browser-screenshot'}.png`
}
