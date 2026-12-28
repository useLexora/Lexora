import type { DesktopTerminalApi } from '@buddy-shared/terminal/desktopTerminal'
import type { Ref } from 'vue'
import type { TerminalDisplayState } from './attachTerminal'
import { TerminalPalette } from '@buddy-shared/terminal/terminalPalette'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { desktopThemeSnapshot } from '@/theme/desktopThemeState'
import { desktopTypography } from '@/theme/desktopTypography'
import { attachTerminal } from './attachTerminal'
import { terminalTheme } from './terminalTheme'
import '@xterm/xterm/css/xterm.css'

export function useTerminalViewport(host: Readonly<Ref<HTMLElement | null>>, api: DesktopTerminalApi, id: string, label: () => string, focusNew: boolean) {
  const state = shallowRef<TerminalDisplayState>({ kind: 'connecting' })
  let terminal: Terminal | undefined
  let connection: ReturnType<typeof attachTerminal> | undefined
  let palette: TerminalPalette | undefined
  let observer: ResizeObserver | undefined
  let owner: Window | null = null
  let frame: number | undefined
  const addon = new FitAddon()

  function fit() {
    if (!terminal || (state.value.kind !== 'ready' && state.value.kind !== 'exited') || !host.value?.clientHeight || !host.value.clientWidth)
      return
    const size = addon.proposeDimensions()
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows))
      return
    const cols = Math.min(size.cols, 500)
    const rows = Math.min(size.rows, 250)
    if (terminal.cols !== cols || terminal.rows !== rows) {
      terminal.resize(cols, rows)
      connection?.resize(cols, rows)
    }
  }
  function queueFit() {
    if (!terminal || !owner || frame !== undefined)
      return
    frame = owner.requestAnimationFrame(() => {
      frame = undefined
      fit()
    })
  }
  function applyTheme() {
    if (terminal)
      terminal.options.theme = terminalTheme(desktopThemeSnapshot.value.active, palette)
  }
  watch(desktopThemeSnapshot, applyTheme)
  watch(desktopTypography, (fonts) => {
    if (terminal) {
      terminal.options.fontFamily = fonts.mono
      queueFit()
    }
  })
  watch(label, value => terminal?.textarea?.setAttribute('aria-label', value))

  onMounted(() => {
    const element = host.value!
    const doc = element.ownerDocument
    owner = doc.defaultView
    const term = new Terminal({
      cursorBlink: true,
      disableStdin: true,
      fontFamily: desktopTypography.value.mono,
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 1000,
      theme: terminalTheme(desktopThemeSnapshot.value.active),
    })
    terminal = term
    palette = new TerminalPalette(term.parser, applyTheme)
    term.loadAddon(addon)
    // The host screen answers cursor/status reports even without an attached view.
    term.parser.registerCsiHandler({ final: 'n' }, params => params[0] === 5 || params[0] === 6)
    term.parser.registerCsiHandler({ prefix: '?', final: 'n' }, params => params[0] === 6)
    term.open(element)
    term.textarea?.setAttribute('aria-label', label())
    connection = attachTerminal(api, id, {
      resize: (cols, rows) => term.resize(cols, rows),
      write: (data, done) => term.write(data, done),
      show(next) {
        state.value = next
        term.options.disableStdin = next.kind !== 'ready'
        if (next.kind === 'exited')
          term.write('\x1B[?25l')
        if (next.kind === 'ready' || next.kind === 'exited') {
          fit()
          if (next.kind === 'ready' && focusNew && doc.activeElement === doc.body)
            term.focus()
        }
      },
    })
    term.onData(connection.input)
    observer = new ResizeObserver(queueFit)
    observer.observe(element)
    doc.fonts.addEventListener('loadingdone', queueFit)
  })
  onBeforeUnmount(() => {
    connection?.dispose()
    observer?.disconnect()
    owner?.document.fonts.removeEventListener('loadingdone', queueFit)
    if (frame !== undefined)
      owner?.cancelAnimationFrame(frame)
    terminal?.dispose()
    terminal = undefined
  })
  return state
}
