import type { BrowserWindow, WebContents } from 'electron'
import type { TerminalTarget } from '../../../shared/terminal/desktopTerminal'
import type { DesktopTerminalSession } from './DesktopTerminalSession'
import { ipcMain } from 'electron'
import { TERMINAL_CHANNEL, TERMINAL_EVENT, terminalRequestSchema } from '../../../shared/terminal/desktopTerminal'
import { assertTrustedSender } from '../ipc'

export function registerTerminalIpc(options: {
  getWindow: () => BrowserWindow | null
  executable: () => string
  resolveDirectory: (target: TerminalTarget, window: BrowserWindow) => Promise<string | null>
}) {
  const owners = new Map<WebContents, Map<string, DesktopTerminalSession>>()
  let stopped = false

  async function release(owner: WebContents) {
    const sessions = owners.get(owner)
    owners.delete(owner)
    if (sessions)
      await Promise.all([...sessions.values()].map(session => session.close()))
  }

  ipcMain.handle(TERMINAL_CHANNEL, async (event, raw: unknown) => {
    const window = options.getWindow()
    assertTrustedSender(event, window)
    const input = terminalRequestSchema.parse(raw)
    const owner = event.sender
    if (input.action === 'create') {
      const frame = event.senderFrame
      const [cwd, { DesktopTerminalSession }] = await Promise.all([options.resolveDirectory(input.target, window!), import('./DesktopTerminalSession')])
      if (!cwd)
        return null
      if (stopped || owner.isDestroyed() || !frame || owner.mainFrame !== frame || options.getWindow()?.webContents !== owner)
        throw new Error('TERMINAL_WINDOW_CLOSED')
      let sessions = owners.get(owner)
      if (!sessions) {
        sessions = new Map()
        owners.set(owner, sessions)
        owner.once('destroyed', () => void release(owner))
      }
      if (sessions.size >= 16)
        throw new Error('TERMINAL_SESSION_LIMIT')
      const session = new DesktopTerminalSession(options.executable(), cwd, (message) => {
        if (!owner.isDestroyed() && owners.get(owner)?.has(message.id))
          owner.send(TERMINAL_EVENT, message)
      })
      sessions.set(session.id, session)
      try {
        await session.ready
        if (stopped || !owners.has(owner) || owner.isDestroyed() || owner.mainFrame !== frame)
          throw new Error('TERMINAL_WINDOW_CLOSED')
        return { id: session.id, cwd }
      }
      catch (error) {
        await session.close()
        sessions.delete(session.id)
        throw error
      }
    }
    const sessions = owners.get(owner)
    const session = sessions?.get(input.id)
    switch (input.action) {
      case 'snapshot': return session?.snapshot() ?? null
      case 'close':
        await session?.close()
        sessions?.delete(input.id)
        return
      case 'write':
      case 'resize':
        if (!session)
          throw new Error('TERMINAL_ENDED')
        return input.action === 'write' ? session.write(input.data) : session.resize(input.cols, input.rows)
    }
  })

  return async () => {
    stopped = true
    ipcMain.removeHandler(TERMINAL_CHANNEL)
    await Promise.all([...owners.keys()].map(release))
  }
}
