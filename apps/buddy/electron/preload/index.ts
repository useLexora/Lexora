import type { LexoraDesktopApi } from '../shared/desktopApi'
import { contextBridge } from 'electron'
import { WORKBENCH_DOCUMENT_ARGUMENT } from '../shared/desktopApi'
import { createBrowserApi } from './browser'
import { createDesktopApi } from './desktop'
import { createExtensionApi } from './extensions'
import { createFileIconApi } from './fileIcons'
import { createImageApi } from './images'
import { createLocalChatApi } from './localChatApi'
import { createSpeechApi } from './speech'
import { createTerminalApi } from './terminal'
import { createThemeApi } from './themes'

declare const location: { href: string }

// eslint-disable-next-line node/prefer-global/process -- sandboxed preloads cannot require node:process
if (process.isMainFrame && process.argv.includes(`${WORKBENCH_DOCUMENT_ARGUMENT}${location.href.split('#', 1)[0]}`)) {
  const desktopApi: LexoraDesktopApi = Object.freeze({
    ...createDesktopApi(),
    ...createBrowserApi(),
    terminal: createTerminalApi(),
    images: createImageApi(),
    speech: createSpeechApi(),
    fileIcons: createFileIconApi(),
    themes: createThemeApi(),
    extensions: createExtensionApi(),
    localChat: createLocalChatApi(),
  })
  contextBridge.exposeInMainWorld('lexoraDesktop', desktopApi)
}
