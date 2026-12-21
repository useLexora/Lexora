import type { DesktopTerminalApi } from '../../shared/terminal/desktopTerminal'
import { ipcRenderer } from 'electron'
import { TERMINAL_CHANNEL, TERMINAL_EVENT, TERMINAL_PRESENT } from '../../shared/terminal/desktopTerminal'
import { subscribe } from './subscribe'

export function createTerminalApi(): DesktopTerminalApi {
  return Object.freeze<DesktopTerminalApi>({
    create: target => ipcRenderer.invoke(TERMINAL_CHANNEL, { action: 'create', target: { ...target } }),
    snapshot: id => ipcRenderer.invoke(TERMINAL_CHANNEL, { action: 'snapshot', id }),
    write: (id, data) => ipcRenderer.invoke(TERMINAL_CHANNEL, { action: 'write', id, data }),
    resize: (id, cols, rows) => ipcRenderer.invoke(TERMINAL_CHANNEL, { action: 'resize', id, cols, rows }),
    close: id => ipcRenderer.invoke(TERMINAL_CHANNEL, { action: 'close', id }),
    onEvent: listener => subscribe(TERMINAL_EVENT, listener),
    onPresentation: listener => subscribe(TERMINAL_PRESENT, listener),
  })
}
