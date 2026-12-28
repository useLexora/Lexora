import { describe, expect, it } from 'vitest'
import {
  formatTerminalCommandInput,
  readTerminalCommandDragData,
  setTerminalCommandDragData,
  TERMINAL_COMMAND_MIME,
  terminalCommandDropEffect,
} from '../terminalCommandDrag'

function transfer(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries))
  return {
    types: [...data.keys()],
    effectAllowed: 'none' as string,
    getData: (type: string) => data.get(type) ?? '',
    setData: (type: string, value: string) => { data.set(type, value) },
  } as DataTransfer
}

describe('terminalCommandDrag', () => {
  it('stores typed and plain payloads', () => {
    const data = transfer()
    setTerminalCommandDragData(data, '  pnpm test  ')
    expect(data.getData(TERMINAL_COMMAND_MIME)).toBe('pnpm test')
    expect(data.getData('text/plain')).toBe('pnpm test')
    expect(data.effectAllowed).toBe('copy')
  })

  it('prefers the typed mime and accepts plain text fallback', () => {
    expect(readTerminalCommandDragData(transfer({
      [TERMINAL_COMMAND_MIME]: 'typed',
      'text/plain': 'plain',
    }))).toBe('typed')
    expect(readTerminalCommandDragData(transfer({ 'text/plain': 'echo hi' }))).toBe('echo hi')
    expect(readTerminalCommandDragData(transfer())).toBeNull()
    expect(terminalCommandDropEffect(transfer({ 'text/plain': 'x' }))).toBe('copy')
    expect(terminalCommandDropEffect(transfer({ 'text/html': '<b>' }))).toBe('none')
  })

  it('formats pty input with a trailing CR', () => {
    expect(formatTerminalCommandInput('echo hi')).toBe('echo hi\r')
    expect(formatTerminalCommandInput('echo hi\n')).toBe('echo hi\r')
    expect(formatTerminalCommandInput('')).toBe('')
  })
})
