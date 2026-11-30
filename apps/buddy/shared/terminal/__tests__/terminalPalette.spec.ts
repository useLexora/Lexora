import headless from '@xterm/headless'
import { expect, it } from 'vitest'
import { TerminalPalette } from '../terminalPalette'

function screen() {
  const term = new headless.Terminal({ allowProposedApi: true })
  const palette = new TerminalPalette(term.parser)
  return { term, palette, write: (data: string) => new Promise<void>(resolve => term.write(data, resolve)) }
}

it('replays effective colors across split frames without replaying historical queries or invalid settings', async () => {
  const source = screen()
  const view = screen()
  try {
    await source.write('\x1B]4;2;#abc;255;rgb:ffff/')
    await source.write('8888/0000;2;?;2;invalid;256;#fff\x07')
    await source.write('\x1B]10;#123456789;?;#102030\x1B\\')
    await source.write('\x1B]11;rgb:f/8/0\x07\x1B]112\x07')
    const snapshot = source.palette.serialize()
    await view.write(snapshot)
    expect([...view.palette.colors]).toEqual([[2, '#a0b0c0'], [255, '#ff8800'], ['foreground', '#124578'], ['background', '#ff8800']])
    expect(snapshot).not.toContain('?')
    await view.write('\x1B]104;2;invalid\x07\x1B]110\x07')
    expect([...view.palette.colors]).toEqual([[255, '#ff8800'], ['background', '#ff8800']])
    await view.write('\x1B]104\x07')
    expect([...view.palette.colors]).toEqual([['background', '#ff8800']])
  }
  finally {
    source.term.dispose()
    view.term.dispose()
  }
})
