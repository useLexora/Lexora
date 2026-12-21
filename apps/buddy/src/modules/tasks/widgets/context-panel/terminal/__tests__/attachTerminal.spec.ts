import type { DesktopTerminalApi, TerminalEvent, TerminalSnapshot } from '@buddy-shared/terminal/desktopTerminal'
import type { TerminalDisplayState } from '../attachTerminal'
import { isTerminalReply, TERMINAL_INPUT_CHUNK } from '@buddy-shared/terminal/desktopTerminal'
import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it, vi } from 'vitest'
import { attachTerminal } from '../attachTerminal'

function fixture() {
  const listeners = new Set<(event: TerminalEvent) => void>()
  const snapshot = deferred<TerminalSnapshot | null>()
  const input: string[] = []
  const grid: number[][] = []
  const screen: string[] = []
  const parsed: Array<() => void> = []
  const states: TerminalDisplayState[] = []
  const api: DesktopTerminalApi = {
    create: async () => { throw new Error('must not create on attach') },
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot: () => {
      expect(listeners.size).toBe(1)
      return snapshot.promise
    },
    write: async (_, data) => { input.push(data) },
    resize: async () => {},
    close: async () => { throw new Error('must not close when detaching') },
  }
  const connection = attachTerminal(api, 'one', {
    resize: (cols, rows) => grid.push([cols, rows]),
    write: (data, done) => {
      screen.push(data)
      if (done)
        parsed.push(done)
    },
    show: state => states.push(state),
  })
  return { connection, input, listeners, grid, screen, parsed, states, snapshot, emit: (event: TerminalEvent) => listeners.forEach(listener => listener(event)) }
}

const initial = { seq: 5, cols: 60, rows: 12, data: 'snapshot', exitCode: null }

describe('terminal attachment', () => {
  it('replays the authoritative grid once, suppresses parser replies through catch-up, and preserves live input and the real exit code', async () => {
    const f = fixture()
    f.emit({ type: 'data', id: 'one', seq: 5, data: 'already in snapshot' })
    f.emit({ type: 'data', id: 'one', seq: 6, data: 'during snapshot' })
    f.emit({ type: 'data', id: 'another', seq: 99, data: 'other terminal' })
    f.snapshot.resolve(initial)
    await f.snapshot.promise
    expect(f.grid).toEqual([[60, 12]])
    f.connection.input('historical query reply')
    f.parsed.shift()!()
    f.connection.input('catch-up query reply')
    f.emit({ type: 'data', id: 'one', seq: 7, data: 'while rendering' })
    f.parsed.shift()!()
    f.parsed.shift()!()
    expect(f.states).toEqual([{ kind: 'ready' }])
    f.connection.input('\u0003')
    f.emit({ type: 'data', id: 'one', seq: 7, data: 'duplicate' })
    f.emit({ type: 'data', id: 'one', seq: 8, data: 'live' })
    await vi.waitFor(() => expect(f.input).toEqual(['\u0003']))
    f.emit({ type: 'exit', id: 'one', seq: 9, code: 127 })
    f.connection.input('late key')
    f.connection.dispose()
    expect(f.screen).toEqual(['snapshot', 'during snapshot', 'while rendering', 'live'])
    expect(f.states.at(-1)).toEqual({ kind: 'exited', code: 127 })
    expect(f.listeners.size).toBe(0)
    expect(f.input).toEqual(['\u0003'])
  })

  it('forwards both xterm replies and user input, but only treats complete reports as automatic', async () => {
    const f = fixture()
    f.snapshot.resolve({ ...initial, data: '' })
    await f.snapshot.promise
    const replies = ['\x1B[I', '\x1B[O', '\x1B[?1;2c', '\x1B[>0;276;0c', '\x1B[?2004;1$y', '\x1B]11;rgb:aaaa/bbbb/cccc\x1B\\', '\x1BP1$r0m\x1B\\']
    const keys = ['x', '\x03', '\x1B[A', '\x1B[1;2R', '\x1B[<0;5;6M', '\x1B[Itext', '\x1B[200~hello\x1B[201~']
    for (const data of [...replies, ...keys])
      f.connection.input(data)
    await vi.waitFor(() => expect(f.input).toEqual([...replies, ...keys]))
    expect(f.input.filter(isTerminalReply)).toEqual(replies)
    f.connection.dispose()
  })

  it('delivers pasted Unicode text in order without splitting surrogate pairs', async () => {
    const f = fixture()
    f.snapshot.resolve({ ...initial, data: '' })
    await f.snapshot.promise
    const paste = `${'中'.repeat(TERMINAL_INPUT_CHUNK - 1)}🙂${'字'.repeat(TERMINAL_INPUT_CHUNK)}`
    f.connection.input(paste)
    f.connection.input('\r')
    await vi.waitFor(() => expect(f.input.join('')).toBe(`${paste}\r`))
    expect(f.input.every(chunk => chunk.length <= TERMINAL_INPUT_CHUNK && chunk.isWellFormed())).toBe(true)
    f.connection.dispose()
  })

  it('keeps missing sessions ended, and ignores a snapshot arriving after detach', async () => {
    const missing = fixture()
    missing.snapshot.resolve(null)
    await missing.snapshot.promise
    expect(missing.states).toEqual([{ kind: 'unavailable' }])
    missing.connection.input('ignored')
    missing.connection.dispose()
    expect(missing.input).toEqual([])
    const old = fixture()
    old.connection.dispose()
    old.snapshot.resolve(initial)
    await old.snapshot.promise
    expect(old.screen).toEqual([])
    expect(old.grid).toEqual([])
  })
})
