import type { DesktopTerminalApi, DeviceTerminalTarget } from '@buddy-shared/terminal/desktopTerminal'
import type { Ref } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ContentWindow, contentWindows } from '@/platform/desktop/contentWindows'
import { terminalLaunchFailureSchema } from '@buddy-shared/terminal/desktopTerminal'
import { onScopeDispose, shallowReadonly, shallowRef } from 'vue'
import { translateBuddy } from '@/i18n/buddyI18n'
import { confirmViewClose } from './closeConfirmation'

type WindowHost = Pick<typeof contentWindows, 'open' | 'focus' | 'close' | 'setTitle' | 'onClosing' | 'onCloseRequest'>

export interface DeviceTerminalOpenRequest {
  target: DeviceTerminalTarget
  title: string
}

export type DeviceTerminalOpenOutcome = 'opened' | 'passwordRequired' | 'wslRuntime' | 'failed'

export interface DeviceTerminalWindow {
  readonly windowId: string
  readonly entry: ContentWindow
  readonly target: DeviceTerminalTarget
  readonly title: string
  readonly sessionId: string
  readonly cwd: string
  readonly restarting: boolean
  readonly requestPassword: boolean
}

function formatWindowTitle(title: string, cwd: string): string {
  return cwd ? `${title} · ${cwd}` : title
}

export function useDeviceTerminalWindows(options: {
  api: DesktopTerminalApi
  host: WindowHost
  language: Readonly<Ref<BuddyLocale>>
  onError: (reason: string) => void
  confirmClose?: (windowId: string) => Promise<boolean>
}) {
  const sessions = shallowRef<readonly DeviceTerminalWindow[]>([])
  let disposed = false

  function showError(error: unknown) {
    const locale = options.language.value
    const failure = terminalLaunchFailureSchema.safeParse(error)
    const reason = failure.success
      ? translateBuddy(locale, `desktop.terminal.launch.${failure.data}`)
      : error instanceof Error ? error.message : String(error)
    options.onError(translateBuddy(locale, 'desktop.terminal.error', { reason }))
  }

  function confirmClose(windowId: string): Promise<boolean> {
    if (options.confirmClose)
      return options.confirmClose(windowId)
    const locale = options.language.value
    return confirmViewClose({
      title: translateBuddy(locale, 'desktop.terminal.closeTitle'),
      content: translateBuddy(locale, 'desktop.terminal.closeDetail', { count: 1 }),
      cancel: translateBuddy(locale, 'common.cancel'),
      choices: [{ label: translateBuddy(locale, 'desktop.terminal.endSession'), type: 'error' }],
    }, windowId)
  }

  function updateSession(windowId: string, patch: Partial<Pick<DeviceTerminalWindow, 'sessionId' | 'cwd' | 'restarting' | 'requestPassword'>>) {
    sessions.value = sessions.value.map(item => item.windowId === windowId ? { ...item, ...patch } : item)
  }

  function removeSession(windowId: string): DeviceTerminalWindow | undefined {
    const current = sessions.value.find(item => item.windowId === windowId)
    if (!current)
      return undefined
    sessions.value = sessions.value.filter(item => item.windowId !== windowId)
    return current
  }

  async function open(request: DeviceTerminalOpenRequest): Promise<DeviceTerminalOpenOutcome> {
    if (disposed)
      return 'failed'
    let created: Awaited<ReturnType<DesktopTerminalApi['create']>>
    try {
      created = await options.api.create(request.target)
    }
    catch (error) {
      showError(error)
      return 'failed'
    }
    if (!created)
      return 'failed'
    if ('error' in created) {
      if (created.error === 'sshPasswordRequired' && request.target.kind === 'ssh')
        return 'passwordRequired'
      if (created.error === 'wslRuntime' && request.target.kind === 'wsl')
        return 'wslRuntime'
      showError(created.error)
      return 'failed'
    }
    if (disposed) {
      void options.api.close(created.id).catch(() => {})
      return 'failed'
    }
    const windowId = crypto.randomUUID()
    const windowTitle = formatWindowTitle(request.title, created.cwd)
    let entry: ContentWindow
    try {
      entry = await options.host.open('terminal', windowTitle, windowId)
    }
    catch (error) {
      void options.api.close(created.id).catch(() => {})
      showError(error)
      return 'failed'
    }
    if (disposed || entry.window.closed) {
      options.host.close(entry.id)
      void options.api.close(created.id).catch(() => {})
      return 'failed'
    }
    sessions.value = [...sessions.value, {
      windowId,
      entry,
      target: request.target,
      title: request.title,
      sessionId: created.id,
      cwd: created.cwd,
      restarting: false,
      requestPassword: false,
    }]
    options.host.focus(windowId)
    return 'opened'
  }

  async function restart(windowId: string): Promise<void> {
    const current = sessions.value.find(item => item.windowId === windowId)
    if (!current || current.restarting || disposed)
      return
    updateSession(windowId, { restarting: true, requestPassword: false })
    let created: Awaited<ReturnType<DesktopTerminalApi['create']>>
    try {
      created = await options.api.create(current.target)
    }
    catch (error) {
      updateSession(windowId, { restarting: false })
      showError(error)
      return
    }
    const latest = sessions.value.find(item => item.windowId === windowId)
    if (!latest || disposed) {
      if (created && !('error' in created))
        void options.api.close(created.id).catch(() => {})
      return
    }
    if (!created) {
      updateSession(windowId, { restarting: false })
      return
    }
    if ('error' in created) {
      if (created.error === 'sshPasswordRequired' && latest.target.kind === 'ssh') {
        updateSession(windowId, { restarting: false, requestPassword: true })
        return
      }
      updateSession(windowId, { restarting: false })
      showError(created.error)
      return
    }
    const previousSessionId = latest.sessionId
    updateSession(windowId, { sessionId: created.id, cwd: created.cwd, restarting: false, requestPassword: false })
    options.host.setTitle(windowId, formatWindowTitle(latest.title, created.cwd))
    void options.api.close(previousSessionId).catch(() => {})
  }

  function dismissPassword(windowId: string) {
    updateSession(windowId, { requestPassword: false })
  }

  const stopCloseRequest = options.host.onCloseRequest((entry) => {
    if (entry.kind !== 'terminal')
      return undefined
    return (async () => {
      const current = sessions.value.find(item => item.windowId === entry.id)
      if (!current)
        return true
      const isCurrent = () => sessions.value.some(item => item.windowId === entry.id && item.sessionId === current.sessionId)
      try {
        const snapshot = await options.api.snapshot(current.sessionId)
        if (!isCurrent() || (snapshot?.exitCode === null && !await confirmClose(entry.id)))
          return false
        if (!isCurrent())
          return false
        await options.api.close(current.sessionId)
      }
      catch {
        if (isCurrent())
          options.onError(translateBuddy(options.language.value, 'desktop.terminal.closeFailed'))
        return false
      }
      if (!isCurrent())
        return false
      removeSession(entry.id)
      return true
    })()
  })

  const stopClosing = options.host.onClosing((entry) => {
    if (entry.kind !== 'terminal')
      return
    const removed = removeSession(entry.id)
    if (removed)
      void options.api.close(removed.sessionId).catch(() => {})
  })

  function dispose() {
    if (disposed)
      return
    disposed = true
    stopCloseRequest()
    stopClosing()
    const active = sessions.value
    sessions.value = []
    for (const item of active) {
      options.host.close(item.windowId)
      void options.api.close(item.sessionId).catch(() => {})
    }
  }

  onScopeDispose(dispose)

  return {
    sessions: shallowReadonly(sessions),
    open,
    restart,
    dismissPassword,
    dispose,
  }
}

export type DeviceTerminalWindows = ReturnType<typeof useDeviceTerminalWindows>
