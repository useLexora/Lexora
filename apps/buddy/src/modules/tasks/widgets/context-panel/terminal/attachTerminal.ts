import type { DesktopTerminalApi, TerminalEvent } from '@buddy-shared/terminal/desktopTerminal'
import { TERMINAL_INPUT_CHUNK } from '@buddy-shared/terminal/desktopTerminal'

export type TerminalDisplayState = { kind: 'connecting' | 'ready' | 'unavailable' } | { kind: 'exited', code: number } | { kind: 'error', reason: string }

export function attachTerminal(api: DesktopTerminalApi, id: string, view: {
  resize: (cols: number, rows: number) => void
  write: (data: string, done?: () => void) => void
  show: (state: TerminalDisplayState) => void
}) {
  let attached = true
  let state: TerminalDisplayState = { kind: 'connecting' }
  let sequence = -1
  let exitCode: number | null = null
  let pending: TerminalEvent[] = []
  let writes = Promise.resolve()

  function show(next: TerminalDisplayState) {
    state = next
    view.show(next)
  }
  function fail(error: unknown) {
    if (!attached || (state.kind !== 'ready' && state.kind !== 'connecting'))
      return
    pending = []
    show({ kind: 'error', reason: error instanceof Error ? error.message : String(error) })
  }
  function consume(event: TerminalEvent) {
    if (event.seq <= sequence)
      return ''
    sequence = event.seq
    if (event.type === 'data')
      return event.data
    exitCode = event.code
    return ''
  }
  const unsubscribe = api.onEvent((event) => {
    if (!attached || event.id !== id)
      return
    if (state.kind === 'connecting') {
      pending.push(event)
      return
    }
    if (state.kind !== 'ready' && !(state.kind === 'error' && event.type === 'exit'))
      return
    const data = consume(event)
    if (data)
      view.write(data)
    if (exitCode !== null)
      show({ kind: 'exited', code: exitCode })
  })

  function replayed() {
    if (!attached || state.kind !== 'connecting')
      return
    const data = pending.map(consume).join('')
    pending = []
    if (data)
      view.write(data, replayed)
    else
      show(exitCode === null ? { kind: 'ready' } : { kind: 'exited', code: exitCode })
  }
  void api.snapshot(id).then((snapshot) => {
    if (!attached)
      return
    if (!snapshot) {
      pending = []
      show({ kind: 'unavailable' })
      return
    }
    sequence = snapshot.seq
    exitCode = snapshot.exitCode
    view.resize(snapshot.cols, snapshot.rows)
    if (snapshot.data)
      view.write(snapshot.data, replayed)
    else
      replayed()
  }).catch(fail)

  function input(data: string) {
    if (!attached || state.kind !== 'ready' || !data)
      return
    writes = writes.then(async () => {
      for (let start = 0; start < data.length;) {
        if (!attached || state.kind !== 'ready')
          return
        let end = Math.min(start + TERMINAL_INPUT_CHUNK, data.length)
        const last = data.charCodeAt(end - 1)
        if (end < data.length && last >= 0xD800 && last <= 0xDBFF)
          end--
        await api.write(id, data.slice(start, end))
        start = end
      }
    }).catch(fail)
  }
  return {
    input,
    resize(cols: number, rows: number) {
      if (attached && state.kind === 'ready')
        void api.resize(id, cols, rows).catch(fail)
    },
    dispose() {
      attached = false
      pending = []
      unsubscribe()
    },
  }
}
