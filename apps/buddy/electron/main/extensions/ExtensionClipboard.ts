import type { BrowserWindow } from 'electron'
import type { ExtensionServicePorts } from '../../../platform/extensions/ExtensionService'
import type { ExtensionClipboardData } from '../../../shared/extensions/extensionClipboard'
import { clipboard, ClipboardItem } from 'electron'
import { EXTENSION_CLIPBOARD_BYTES_LIMIT, extensionClipboardSchema } from '../../../shared/extensions/extensionClipboard'
import { requireExtensionViewWindow } from './ExtensionViewWindow'

export function createExtensionClipboard(getWindow: () => BrowserWindow | null): NonNullable<ExtensionServicePorts['clipboard']> {
  return {
    async read(session, assertCurrent) {
      assertCurrent()
      const target = requireExtensionViewWindow(getWindow, session, 'clipboard')
      const revalidate = () => {
        assertCurrent()
        target.assertCurrent()
      }
      const items = await clipboard.read()
      const data: ExtensionClipboardData = {}
      let bytes = 0
      for (const item of items) {
        for (const [key, mime] of [['text', 'text/plain'], ['html', 'text/html']] as const) {
          if (data[key] !== undefined || !item.types.includes(mime))
            continue
          revalidate()
          const blob = await item.getType(mime)
          revalidate()
          bytes += blob.size
          if (bytes > EXTENSION_CLIPBOARD_BYTES_LIMIT)
            throw new Error('EXTENSION_CLIPBOARD_TOO_LARGE')
          data[key] = await blob.text()
        }
      }
      revalidate()
      return extensionClipboardSchema.parse(data)
    },
    async write(session, data, assertCurrent) {
      const item = new ClipboardItem({ ...(data.text === undefined ? {} : { 'text/plain': data.text }), ...(data.html === undefined ? {} : { 'text/html': data.html }) })
      assertCurrent()
      requireExtensionViewWindow(getWindow, session, 'clipboard')
      await clipboard.write([item])
    },
  }
}
