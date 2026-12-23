import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { ChildProcess } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DesktopTerminalSession } from '../DesktopTerminalSession'

type SessionEvent = Parameters<ConstructorParameters<typeof DesktopTerminalSession>[1]>[0]

async function openSession(hello: object = { type: 'ready' }) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, null, null]
  const helper = Object.assign(new ChildProcess(), { exitCode: 0, stdin, stdout, stderr, stdio })
  let next = Promise.withResolvers<SessionEvent>()
  const session = new DesktopTerminalSession(helper, (event) => {
    next.resolve(event)
    next = Promise.withResolvers<SessionEvent>()
  }, 1000)
  function output(text: string) {
    const applied = next.promise
    helper.stdout.write(`${JSON.stringify({ type: 'data', data: Buffer.from(text).toString('base64') })}\n`)
    return applied
  }
  function exit(code: number) {
    const ended = next.promise
    helper.stdout.end(`${JSON.stringify({ type: 'exit', code })}\n`)
    helper.emit('close')
    return ended
  }
  onTestFinished(async () => {
    if (session.exitCode === null)
      await exit(0)
    await session.close()
  })
  helper.stdout.write(`${JSON.stringify(hello)}\n`)
  await session.ready
  return { session, output, exit }
}

describe('terminal screen projection', () => {
  it('accepts optional terminal extensions without interpreting them as output', async () => {
    const { session, output } = await openSession({ type: 'ready', extensions: ['future'], extra: true })
    await output('started')
    expect(session.readScreen().text).toBe('started')
  })

  it.each([{ type: 'ready', extensions: true }, { type: 'data', data: 'YQ==' }])('rejects invalid first frame %j', async (frame) => {
    await expect(openSession(frame)).rejects.toThrow('TERMINAL_START_FAILED')
  })

  it('versions applied output, resize and exit without gaps in renderer replay', async () => {
    const { session, output, exit } = await openSession()
    expect(session.readScreen()).toEqual({
      seq: 0,
      text: '',
      truncated: false,
      reset: false,
      screen: 'normal',
      exitCode: null,
      input: null,
      lastCommand: null,
    })
    const data = '\x1B[31mtext\x1B[0m\x07'
    const applied = output(data)
    expect(session.seq).toBe(0)
    expect(await applied).toMatchObject({ seq: 1, type: 'data', data })
    expect(session.readScreen({ afterSeq: 0 })).toMatchObject({ seq: 1, text: 'text', reset: false })
    await session.resize(100, 30)
    await session.resize(100, 30)
    expect(session.readScreen({ afterSeq: 1 })).toMatchObject({ seq: 2, reset: true, text: 'text' })
    expect(session.snapshot()).toMatchObject({ seq: 1, rows: 30, cols: 100, data: expect.stringContaining('text') })
    expect(await output('!')).toMatchObject({ seq: 2, type: 'data' })
    const { seq } = session.readScreen()
    expect(await exit(17)).toMatchObject({ seq: 3, type: 'exit', code: 17 })
    expect(session.exitCode).toBe(17)
    expect(session.readScreen({ afterSeq: seq })).toMatchObject({ seq: seq + 1, text: '', exitCode: 17, reset: false })
    expect(session.snapshot()).toMatchObject({ seq: 3, exitCode: 17 })
  })

  it('returns append-only suffixes and replaces edited or expired baselines', async () => {
    const { session, output } = await openSession()
    await output('start\r\n10')
    const first = session.readScreen()
    expect(first.text).toBe('start\n10')
    expect(session.readScreen({ afterSeq: first.seq })).toMatchObject({ text: '', truncated: false, reset: false })
    await output('%')
    expect(session.readScreen({ afterSeq: first.seq })).toMatchObject({ text: '%', reset: false })
    await output('\x07')
    expect(session.readScreen({ afterSeq: first.seq })).toMatchObject({ text: '%', reset: false })
    await output('\r\x1B[Kdone')
    expect(session.readScreen({ afterSeq: first.seq })).toMatchObject({ text: 'start\ndone', reset: true })
    const edited = session.seq
    for (let i = 0; i < 10; i++) {
      await output(`\r\n${i}`)
      session.readScreen()
    }
    for (const afterSeq of [edited, session.seq + 1])
      expect(session.readScreen({ afterSeq, lines: 2 })).toMatchObject({ text: '8\n9', reset: true, truncated: true })
  })

  it('joins soft wraps and tracks the visible tail across scrollback rollover', async () => {
    const { session, output } = await openSession()
    const rows = Array.from({ length: 1100 }, (_, index) => `row-${index}`)
    await output(rows.join('\r\n'))
    const tail = session.readScreen()
    expect(tail).toMatchObject({ text: rows.slice(-80).join('\n'), truncated: true })
    expect(session.readScreen({ lines: 999 })).toMatchObject({ text: rows.slice(-300).join('\n'), truncated: true })
    const wrapped = 'terminal'.repeat(32)
    await output(`\r\n${wrapped}\r\nend`)
    expect(session.readScreen({ afterSeq: tail.seq })).toMatchObject({ text: `\n${wrapped}\nend`, reset: false, truncated: false })
    expect(session.readScreen({ afterSeq: tail.seq, lines: 1 })).toMatchObject({ text: 'end', truncated: true })
  })

  it('limits UTF-16 text without keeping a partial surrogate or losing further deltas', async () => {
    const { session, output } = await openSession()
    const body = 'a'.repeat(23_999)
    await output(`${'x'.repeat(100)}😀${body}`)
    const tail = session.readScreen()
    expect(tail.truncated).toBe(true)
    expect(tail.text).toBe(body)
    await output('b')
    expect(session.readScreen({ afterSeq: tail.seq })).toMatchObject({ text: 'b', reset: false })
    expect(session.readScreen().text.length).toBe(24_000)
  })

  it('isolates alternate buffers including an enter-and-return in one frame', async () => {
    const { session, output } = await openSession()
    const enter = '\x1B[?1049h\x1B[H'
    const leave = '\x1B[?1049l'
    await output('normal')
    const normal = session.readScreen()
    await output(`${enter}fullscreen`)
    const alternate = session.readScreen({ afterSeq: normal.seq })
    expect(alternate).toMatchObject({ screen: 'alternate', text: 'fullscreen', reset: true, input: null })
    await output(leave)
    const restored = session.readScreen({ afterSeq: alternate.seq })
    expect(restored).toMatchObject({ screen: 'normal', text: 'normal', reset: true })
    await output(`${enter}not-a-delta${leave}`)
    expect(session.readScreen({ afterSeq: restored.seq })).toMatchObject({ screen: 'normal', text: 'normal', reset: true })
  })
})

describe('visible shell commands', () => {
  it.each([133, 633])('uses only OSC %i boundaries and visible edited cells', async (id) => {
    const { session, output } = await openSession()
    const osc = (data: string) => `\x1B]${id};${data}\x07`
    await output(`${osc('A')}中文> ${osc('B')}`)
    expect(session.readScreen().input).toBe('')
    await session.write('not-echoed')
    expect(session.readScreen().input).toBe('')
    const command = `echo ${'中'.repeat(60)}`
    await output(`${command}typo\x1B[4D\x1B[K\x1B[2D`)
    expect(session.readScreen()).toMatchObject({ input: command, lastCommand: null })
    await output(`\r\n${osc('E;forged command')}\x1B]${id};C`)
    await output('\x1B\\Password: ')
    await session.write('never-in-the-screen\r')
    const running = session.readScreen()
    expect(running).toMatchObject({ input: null, lastCommand: command, text: `中文> ${command}\nPassword: ` })
    await output(`\r\n${osc('D;5')}${osc('A')}new> ${osc('B')}next`)
    expect(session.readScreen()).toMatchObject({ input: 'next', lastCommand: command, exitCode: null })
    await output(osc('D'))
    expect(session.readScreen()).toMatchObject({ input: null, lastCommand: command })
    await output(`\r\n${osc('A')}> ${osc('B')}\r\n${osc('C')}${osc('D;0')}`)
    expect(session.readScreen()).toMatchObject({ input: null, lastCommand: command })
  })

  it('does not treat arbitrary OSC payloads, concealed cells or unmarked output as commands', async () => {
    const { session, output } = await openSession()
    await output('$ unmarked\x1B]633;E;forged\x07\x1B]133;Bogus\x07')
    expect(session.readScreen()).toMatchObject({ input: null, lastCommand: null, text: '$ unmarked' })
    await output('\r\n\x1B]133;A\x07$ \x1B]133;B\x07\x1B[8mconcealed\x1B[0m')
    expect(session.readScreen()).toMatchObject({ input: null, text: '$ unmarked\n$ ' })
    await output('\x1B]133;C;payload\x07')
    expect(session.readScreen()).toMatchObject({ lastCommand: null, input: null })
    expect(session.snapshot().data).toContain('concealed')
  })

  it('bounds the visible command and drops stale markers after scrollback eviction', async () => {
    const { session, output } = await openSession()
    const prefix = 'a'.repeat(2047)
    await output(`\x1B]633;B\x07${prefix}😀end`)
    expect(session.readScreen().input).toBe(prefix)
    await output('\x1B]633;C\x07\r\n\x1B]633;D\x07\x1B]633;A\x07> \x1B]633;B\x07')
    expect(session.readScreen().lastCommand).toBe(prefix)
    await output('output\r\n'.repeat(1100))
    expect(session.readScreen().input).toBeNull()
    await output('\x1B]633;C\x07')
    expect(session.readScreen().lastCommand).toBeNull()
  })
})
