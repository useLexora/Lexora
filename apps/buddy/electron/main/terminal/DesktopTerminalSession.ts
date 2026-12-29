import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TerminalEvent, TerminalSnapshot } from '../../../shared/terminal/desktopTerminal'
import type { TerminalScreenOptions } from './TerminalScreen'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { SerializeAddon } from '@xterm/addon-serialize/lib/addon-serialize.mjs'
import headless from '@xterm/headless'
import { terminalReady } from '../../../platform/native/workspaceProtocol'
import { TerminalPalette } from '../../../shared/terminal/terminalPalette'
import { TerminalScreen } from './TerminalScreen'

export class DesktopTerminalSession {
  readonly id = randomUUID()
  readonly #ready = Promise.withResolvers<void>()
  readonly ready = this.#ready.promise
  readonly #screen = new headless.Terminal({ cols: 80, rows: 24, scrollback: 1000, allowProposedApi: true })
  readonly #model = new TerminalScreen(this.#screen)
  readonly #serializer = new SerializeAddon()
  readonly #palette = new TerminalPalette(this.#screen.parser)
  readonly #child: ChildProcessWithoutNullStreams
  readonly #onEvent: (event: TerminalEvent) => void
  readonly #finished: Promise<void>
  readonly #decoder = new StringDecoder('utf8')
  #eventSeq = 0
  #resizes = 0
  #exitCode: number | null = null
  #closing?: Promise<void>

  constructor(child: ChildProcessWithoutNullStreams, onEvent: (event: TerminalEvent) => void, startTimeoutMs: number) {
    this.#onEvent = onEvent
    this.#screen.loadAddon(this.#serializer)
    this.#screen.onResize(() => this.#resizes++)
    this.#child = child
    this.#child.stdin.on('error', () => {})
    const closed = Promise.withResolvers<void>()
    this.#child.once('error', error => this.#ready.reject(error))
    this.#child.once('close', () => closed.resolve())
    this.#screen.onData((response) => {
      if (response.startsWith('\x1B[') && /^(?:0n|\??\d+;\d+R)$/u.test(response.slice(2)) && !this.#closing)
        void this.write(response).catch(() => {})
    })
    const timer = setTimeout(() => this.#ready.reject(new Error('TERMINAL_START_TIMEOUT')), startTimeoutMs)
    this.#finished = Promise.all([this.#readOutput().catch(() => {
      this.#ready.reject(new Error('TERMINAL_START_FAILED'))
      this.#child.stdin.end()
      return null
    }), closed.promise]).then(([code]) => {
      this.#ready.reject(new Error('TERMINAL_START_FAILED'))
      this.#exitCode = this.#child.exitCode === 0 ? code ?? -1 : -1
      this.#onEvent({ id: this.id, seq: ++this.#eventSeq, type: 'exit', code: this.#exitCode })
    })
    this.ready.then(() => clearTimeout(timer), () => clearTimeout(timer))
  }

  get seq(): number {
    return this.#eventSeq + this.#resizes
  }

  get exitCode(): number | null {
    return this.#exitCode
  }

  readScreen(options: TerminalScreenOptions = {}) {
    return this.#model.read(this.seq, this.#exitCode, options)
  }

  snapshot(): TerminalSnapshot {
    return { seq: this.#eventSeq, rows: this.#screen.rows, cols: this.#screen.cols, data: this.#palette.serialize() + this.#serializer.serialize(), exitCode: this.#exitCode }
  }

  write(data: string) {
    return this.#send({ type: 'input', data })
  }

  async resize(cols: number, rows: number) {
    if (cols === this.#screen.cols && rows === this.#screen.rows)
      return
    this.#screen.resize(cols, rows)
    await this.#send({ type: 'resize', cols, rows })
  }

  close(): Promise<void> {
    this.#closing ??= this.#stop()
    return this.#closing
  }

  async #stop() {
    if (!this.#child.stdin.destroyed && !this.#child.stdin.writableEnded)
      this.#child.stdin.end('{"type":"close"}\n')
    const deadline = setTimeout(() => this.#child.kill('SIGKILL'), 12000)
    try {
      await this.#finished
    }
    finally {
      clearTimeout(deadline)
      this.#screen.dispose()
    }
  }

  async #send(message: { type: 'input', data: string } | { type: 'resize', cols: number, rows: number }) {
    if (this.#exitCode !== null || this.#closing || this.#child.stdin.destroyed || this.#child.stdin.writableEnded)
      throw new Error('TERMINAL_ENDED')
    if (this.#child.stdin.writableLength > 1024 * 1024)
      throw new Error('TERMINAL_INPUT_BUSY')
    await new Promise<void>((resolve, reject) => {
      this.#child.stdin.write(`${JSON.stringify(message)}\n`, error => error ? reject(error) : resolve())
    })
  }

  async #readOutput(): Promise<number | null> {
    let started = false
    let pending = ''
    let exit: number | null = null
    this.#child.stdout.setEncoding('utf8')
    for await (const chunk of this.#child.stdout) {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()!
      if (pending.length > 1024 * 1024)
        throw new Error('TERMINAL_FRAME_TOO_LARGE')
      for (const line of lines) {
        const frame = JSON.parse(line)
        if (!started) {
          terminalReady.parse(frame)
          started = true
          this.#ready.resolve()
        }
        else if (frame.type === 'data' && typeof frame.data === 'string') {
          await this.#output(this.#decoder.write(Buffer.from(frame.data, 'base64')))
        }
        else if (frame.type === 'exit' && Number.isInteger(frame.code)) {
          exit = frame.code
        }
        else {
          throw new Error('TERMINAL_FRAME_INVALID')
        }
      }
    }
    await this.#output(this.#decoder.end())
    return exit
  }

  #output(data: string): Promise<void> | undefined {
    if (!data)
      return
    return new Promise((resolve) => {
      this.#screen.write(data, () => {
        this.#onEvent({ id: this.id, seq: ++this.#eventSeq, type: 'data', data })
        resolve()
      })
    })
  }
}
