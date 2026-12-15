import type { BrowserWindow } from 'electron'
import type { ExtensionServicePorts } from '../../../platform/extensions/ExtensionService'
import type { ExtensionViewSession } from '../../../shared/extensions/extensionApi'
import { dialog } from 'electron'
import { resolveExtensionViewFrame } from '../contentWindows'

type GetWindow = () => BrowserWindow | null

export function requireExtensionViewWindow(getWindow: GetWindow, session: ExtensionViewSession, operation: 'clipboard' | 'picker') {
  const unavailable = operation === 'clipboard' ? 'EXTENSION_CLIPBOARD_UNAVAILABLE' : 'EXTENSION_RESOURCE_PICKER_UNAVAILABLE'
  function resolve() {
    const owner = getWindow()
    const target = owner && resolveExtensionViewFrame(owner, session.url)
    if (!target || !target.window.isVisible() || target.window.isMinimized())
      throw new Error(unavailable)
    if (operation === 'clipboard' && (!target.window.isFocused() || target.window.webContents.focusedFrame !== target.frame))
      throw new Error(unavailable)
    return target
  }
  const { window, frame } = resolve()
  return {
    window,
    assertCurrent() {
      const current = resolve()
      if (current.window !== window || current.frame !== frame)
        throw new Error(unavailable)
    },
  }
}

export function createExtensionPickers(getWindow: GetWindow): Required<Pick<ExtensionServicePorts, 'selectResources' | 'selectSavePath' | 'selectShellExecutable'>> {
  let pickerOpen = false
  async function pick<T>(session: ExtensionViewSession, signal: AbortSignal, show: (window: BrowserWindow) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    if (pickerOpen)
      throw new Error('EXTENSION_RESOURCE_PICKER_UNAVAILABLE')
    const target = requireExtensionViewWindow(getWindow, session, 'picker')
    pickerOpen = true
    try {
      const result = await show(target.window)
      signal.throwIfAborted()
      target.assertCurrent()
      return result
    }
    finally { pickerOpen = false }
  }
  return {
    selectResources: (session, name, selection, signal) => pick(session, signal, async (window) => {
      const result = await dialog.showOpenDialog(window, {
        title: name,
        properties: selection.directory ? ['openDirectory'] : selection.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        ...(selection.directory || !selection.filters.length ? {} : { filters: selection.filters }),
      })
      return result.canceled ? [] : result.filePaths
    }),
    selectSavePath: (session, name, suggestedName, signal) => pick(session, signal, async (window) => {
      const result = await dialog.showSaveDialog(window, { title: name, defaultPath: suggestedName, properties: ['showOverwriteConfirmation', 'createDirectory'] })
      return result.canceled ? null : result.filePath ?? null
    }),
    async selectShellExecutable(name) {
      const owner = getWindow()
      if (!owner || owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() || pickerOpen)
        throw new Error('EXTENSION_RESOURCE_PICKER_UNAVAILABLE')
      pickerOpen = true
      try {
        const result = await dialog.showOpenDialog(owner, { title: name, properties: ['openFile'] })
        if (owner.isDestroyed() || getWindow() !== owner)
          throw new Error('EXTENSION_WINDOW_UNAVAILABLE')
        return result.canceled ? null : result.filePaths[0] ?? null
      }
      finally { pickerOpen = false }
    },
  }
}
