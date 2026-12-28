import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { BuddyRuntimeProfile } from '../../shared/runtime/profile'
import type { LexoraConfig, LexoraConfigPatch } from '../shared/desktopApi'
import type { DesktopUpdateCapabilities } from '../shared/desktopUpdates'
import type { LexoraConfigStore } from './config/LexoraConfigStore'
import type { ExecuteDesktopCommand } from './desktopCommands'
import process from 'node:process'
import { app, clipboard, ClipboardItem, ipcMain } from 'electron'
import buddyVersion from '../../buddy.version.json'
import { currentPlatform } from '../../platform/currentPlatform'
import { sandboxEnvironmentStatusSchema, sandboxSetupResultSchema } from '../../shared/permissions/shellSandbox'
import { describeBuddyCapabilities } from '../../shared/platform'
import {
  DESKTOP_IPC_CHANNELS,
} from '../shared/desktopApi'
import {
  clipboardWriteTextInputSchema,
  feedbackIssueInputSchema,
  lexoraConfigPatchSchema,
  releasePageInputSchema,
} from '../shared/desktopApiSchemas'
import { clipboardWriteImageInputSchema } from '../shared/desktopClipboard'
import { getDesktopCommand, isDesktopCommandId } from '../shared/desktopCommands'
import { getSystemUserProfile } from './platform/systemProfile'
import { readDesktopWindowState } from './window'

export interface RegisterDesktopIpcOptions {
  checkForUpdates: () => Promise<unknown>
  updateCapabilities?: DesktopUpdateCapabilities
  getSandboxStatus: () => Promise<unknown>
  setupSandbox: () => Promise<unknown>
  configPath: string
  runtimeProfile: BuddyRuntimeProfile
  configStore: LexoraConfigStore
  getWindow: () => BrowserWindow | null
  onConfigUpdated: (config: LexoraConfig) => Promise<void> | void
  beginConfigUpdate?: (patch: LexoraConfigPatch) => (() => void) | undefined
  openFeedbackIssue: (feedback: string) => Promise<unknown>
  openReleasePage: (url: string) => Promise<unknown>
  setTrayAttention?: (count: number, mention: boolean) => void
  executeCommand: ExecuteDesktopCommand
}

export function registerDesktopIpc(options: RegisterDesktopIpcOptions): void {
  ipcMain.handle(DESKTOP_IPC_CHANNELS.appSetupSandbox, async (event) => {
    assertTrustedSender(event, options.getWindow())
    return sandboxSetupResultSchema.parse(await options.setupSandbox())
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.appTrayAttention, (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const count = input && typeof input === 'object' && 'count' in input ? (input as { count?: unknown }).count : undefined
    const mention = input && typeof input === 'object' && 'mention' in input ? (input as { mention?: unknown }).mention : undefined
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 9999 || (mention !== undefined && typeof mention !== 'boolean'))
      throw new Error('INVALID_TRAY_ATTENTION_COUNT')
    options.setTrayAttention?.(count, mention === true)
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.appGetSandboxStatus, async (event) => {
    assertTrustedSender(event, options.getWindow())
    return sandboxEnvironmentStatusSchema.parse(await options.getSandboxStatus())
  })
  ipcMain.handle(DESKTOP_IPC_CHANNELS.appCheckForUpdates, (event) => {
    assertTrustedSender(event, options.getWindow())
    return options.checkForUpdates()
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.appGetInfo, async (event) => {
    assertTrustedSender(event, options.getWindow())
    return {
      capabilities: describeBuddyCapabilities(currentPlatform),
      updateCapabilities: options.updateCapabilities,
      chromiumVersion: process.versions.chrome,
      configPath: options.configPath,
      runtimeProfile: options.runtimeProfile,
      isPackaged: app.isPackaged,
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      platform: currentPlatform.id,
      systemProfile: await getSystemUserProfile(),
      version: buddyVersion.version,
    }
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.clipboardWriteText, async (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const { text, html } = clipboardWriteTextInputSchema.parse(input)
    if (html === undefined)
      await clipboard.writeText(text)
    else await clipboard.write([new ClipboardItem({ 'text/plain': text, 'text/html': html })])
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.clipboardWriteImage, async (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const { png } = clipboardWriteImageInputSchema.parse(input)
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })])
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.commandExecute, async (event, commandId: unknown) => {
    assertTrustedSender(event, options.getWindow())
    if (!isDesktopCommandId(commandId) || getDesktopCommand(commandId).execution !== 'main')
      throw new Error('Unsupported Desktop command')
    await options.executeCommand(commandId)
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.appOpenFeedbackIssue, async (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const { feedback } = feedbackIssueInputSchema.parse(input)
    await options.openFeedbackIssue(feedback)
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.appOpenReleasePage, async (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const { url } = releasePageInputSchema.parse(input)
    await options.openReleasePage(url)
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.settingsGet, (event) => {
    assertTrustedSender(event, options.getWindow())
    return options.configStore.read()
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.settingsUpdate, async (event, input: unknown) => {
    assertTrustedSender(event, options.getWindow())
    const patch = lexoraConfigPatchSchema.parse(input)
    const release = options.beginConfigUpdate?.(patch)
    try {
      return await options.configStore.update(patch, options.onConfigUpdated)
    }
    finally {
      release?.()
    }
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowGetState, (event) => {
    const window = requireTrustedWindow(event, options.getWindow())
    return readDesktopWindowState(window)
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowMinimize, (event) => {
    requireTrustedWindow(event, options.getWindow()).minimize()
  })

  ipcMain.handle(DESKTOP_IPC_CHANNELS.windowToggleMaximize, (event) => {
    const window = requireTrustedWindow(event, options.getWindow())
    if (window.isMaximized())
      window.unmaximize()
    else
      window.maximize()

    return readDesktopWindowState(window)
  })
}

function requireTrustedWindow(
  event: IpcMainInvokeEvent,
  window: BrowserWindow | null,
): BrowserWindow {
  assertTrustedSender(event, window)
  return window as BrowserWindow
}

export function assertTrustedSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, window: BrowserWindow | null): void {
  if (!window
    || event.sender !== window.webContents
    || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('Untrusted Desktop IPC sender')
  }
}
