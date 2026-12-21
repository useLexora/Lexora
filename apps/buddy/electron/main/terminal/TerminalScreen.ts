import type { IBufferCell, IBufferLine, IMarker, Terminal } from '@xterm/headless'

const MAX_LINES = 300
const MAX_TEXT = 24_000
const MAX_COMMAND = 2048
const MAX_BASELINES = 8

export interface TerminalScreenOptions {
  afterSeq?: number
  lines?: number
}

interface Baseline {
  seq: number
  marker?: IMarker
  firstRow: number
  offsets: number[]
  text: string
  truncated: boolean
}

function visibleLine(line: IBufferLine, cell: IBufferCell, start = 0, end = line.length) {
  let text = ''
  let blanks = 0
  let concealed = false
  for (let x = start; x < end; x++) {
    const current = line.getCell(x, cell)
    if (!current || !current.getWidth())
      continue
    const hidden = !!current.isInvisible()
    const chars = hidden ? '' : current.getChars()
    if (!chars) {
      concealed ||= hidden
      blanks += current.getWidth()
      continue
    }
    text += ' '.repeat(blanks) + chars
    blanks = 0
  }
  return { text: text.replace(/\p{Cc}/gu, ''), concealed }
}

function capture(terminal: Terminal, seq: number): Baseline {
  const buffer = terminal.buffer.active
  const cell = buffer.getNullCell()
  const rows: string[] = []
  const lengths: number[] = []
  let firstRow = 0
  let length = 0
  let lines = 0
  let wrapped = false
  for (let y = buffer.length - 1; y >= 0; y--) {
    const line = buffer.getLine(y)!
    const { text } = visibleLine(line, cell)
    if (!rows.length && !text)
      continue
    const row = rows.length && !wrapped ? `${text}\n` : text
    rows.push(row)
    length += row.length
    lengths.push(length)
    firstRow = y
    wrapped = line.isWrapped
    if (!wrapped)
      lines++
    if (lines >= MAX_LINES || length >= MAX_TEXT)
      break
  }
  const full = rows.reverse().join('')
  let start = Math.max(0, length - MAX_TEXT)
  if (start && full.charCodeAt(start) >= 0xDC00 && full.charCodeAt(start) <= 0xDFFF)
    start++
  const text = full.slice(start)
  return {
    seq,
    marker: terminal.registerMarker(firstRow - buffer.baseY - buffer.cursorY),
    firstRow,
    offsets: lengths.reverse().map(size => text.length - size),
    text,
    truncated: firstRow > 0 || start > 0,
  }
}

function appended(previous: Baseline, current: Baseline) {
  if (previous.seq === current.seq)
    return ''
  if (!previous.text)
    return current.truncated ? undefined : current.text
  const firstRow = previous.marker?.line ?? previous.firstRow
  if (firstRow < 0 || !current.text)
    return undefined
  // Align retained physical rows even when scrollback rolls over or the text cap cuts a row.
  const offset = previous.offsets[current.firstRow - firstRow]
  if (offset === undefined)
    return undefined
  const skipped = offset - current.offsets[0]
  if (skipped < 0 || skipped >= previous.text.length || (skipped > 0 && !current.truncated))
    return undefined
  const retained = previous.text.slice(skipped)
  return current.text.startsWith(retained) ? current.text.slice(retained.length) : undefined
}

export class TerminalScreen {
  readonly #terminal: Terminal
  readonly #baselines: Baseline[] = []
  #prompt?: { marker: IMarker, column: number, prefix: string }
  #lastCommand: string | null = null

  constructor(terminal: Terminal) {
    this.#terminal = terminal
    terminal.buffer.onBufferChange(() => {
      this.#forgetBaselines()
      this.#clearPrompt()
    })
    terminal.onResize(() => this.#forgetBaselines())
    for (const id of [133, 633]) {
      terminal.parser.registerOscHandler(id, (data) => {
        if (terminal.buffer.active.type === 'normal' && (data.length === 1 || data[1] === ';'))
          this.#boundary(data[0])
        return false
      })
    }
  }

  read(seq: number, exitCode: number | null, { afterSeq, lines = 80 }: TerminalScreenOptions) {
    let current = this.#baselines.at(-1)
    if (current?.seq !== seq) {
      current = capture(this.#terminal, seq)
      this.#baselines.push(current)
      if (this.#baselines.length > MAX_BASELINES)
        this.#baselines.shift()?.marker?.dispose()
    }
    const previous = this.#baselines.find(entry => entry.seq === afterSeq)
    const delta = previous && appended(previous, current)
    const content = delta ?? current.text
    const count = Math.min(MAX_LINES, Math.max(1, Math.trunc(lines)))
    const text = content.split('\n').slice(-count).join('\n')
    return {
      seq,
      text,
      truncated: text.length < content.length || (delta === undefined && current.truncated),
      reset: afterSeq !== undefined && delta === undefined,
      screen: this.#terminal.buffer.active.type,
      exitCode,
      input: exitCode === null ? this.#command(false) : null,
      lastCommand: this.#lastCommand,
    }
  }

  #forgetBaselines() {
    for (const entry of this.#baselines)
      entry.marker?.dispose()
    this.#baselines.length = 0
  }

  #clearPrompt() {
    this.#prompt?.marker.dispose()
    this.#prompt = undefined
  }

  #boundary(kind: string) {
    if (kind === 'C') {
      const command = this.#command(true)?.trim()
      if (command !== '')
        this.#lastCommand = command ?? null
    }
    if (kind === 'A' || kind === 'B' || kind === 'C' || kind === 'D')
      this.#clearPrompt()
    if (kind !== 'B')
      return
    const marker = this.#terminal.registerMarker()
    if (!marker)
      return
    const buffer = this.#terminal.buffer.active
    const column = buffer.cursorX
    const prefix = visibleLine(buffer.getLine(marker.line)!, buffer.getNullCell(), 0, column).text
    this.#prompt = { marker, column, prefix }
  }

  #command(submitted: boolean) {
    if (!this.#prompt)
      return null
    const { marker, column, prefix } = this.#prompt
    if (marker.line < 0)
      return null
    const buffer = this.#terminal.buffer.active
    const cursor = buffer.baseY + buffer.cursorY
    const first = buffer.getLine(marker.line)
    if (!first || cursor < marker.line || column > first.length)
      return null
    const cell = buffer.getNullCell()
    if (visibleLine(first, cell, 0, column).text !== prefix)
      return null
    let text = ''
    let y = marker.line
    for (; y < buffer.length; y++) {
      const row = buffer.getLine(y)!
      if (y !== marker.line && !row.isWrapped)
        break
      const part = visibleLine(row, cell, y === marker.line ? column : 0)
      if (part.concealed)
        return null
      if (text.length < MAX_COMMAND)
        text += part.text.slice(0, MAX_COMMAND - text.length)
    }
    if (cursor >= y && !(submitted && cursor === y && buffer.cursorX === 0))
      return null
    return text.replace(/[\uD800-\uDBFF]$/u, '')
  }
}
