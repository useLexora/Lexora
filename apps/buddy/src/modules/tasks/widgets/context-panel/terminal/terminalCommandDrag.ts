export const TERMINAL_COMMAND_MIME = 'application/x-lexora-terminal-command'

export function setTerminalCommandDragData(transfer: DataTransfer, command: string): void {
  const text = command.trim()
  if (!text)
    return
  transfer.setData(TERMINAL_COMMAND_MIME, text)
  transfer.setData('text/plain', text)
  transfer.effectAllowed = 'copy'
}

export function readTerminalCommandDragData(transfer: DataTransfer | null): string | null {
  if (!transfer)
    return null
  const typed = transfer.getData(TERMINAL_COMMAND_MIME).trim()
  if (typed)
    return typed
  const plain = transfer.getData('text/plain').trim()
  return plain || null
}

export function terminalCommandDropEffect(transfer: DataTransfer | null): 'copy' | 'none' {
  if (!transfer)
    return 'none'
  const types = [...transfer.types]
  return types.includes(TERMINAL_COMMAND_MIME) || types.includes('text/plain') ? 'copy' : 'none'
}

/** Normalize a dragged chat command for PTY input (append CR to execute). */
export function formatTerminalCommandInput(command: string): string {
  const text = command.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
  if (!text)
    return ''
  return text.endsWith('\n') ? `${text.slice(0, -1)}\r` : `${text}\r`
}
