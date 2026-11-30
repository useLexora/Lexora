import type { TerminalPalette } from '@buddy-shared/terminal/terminalPalette'
import type { ResolvedTheme } from '@buddy-shared/theme/resolveTheme'
import type { ITheme } from '@xterm/xterm'

// VS Code terminalColorRegistry defaults, in ANSI index order (light, dark).
const ansiColors = [
  ['black', '#000000', '#000000'],
  ['red', '#cd3131', '#cd3131'],
  ['green', '#107c10', '#0dbc79'],
  ['yellow', '#949800', '#e5e510'],
  ['blue', '#0451a5', '#2472c8'],
  ['magenta', '#bc05bc', '#bc3fbc'],
  ['cyan', '#0598bc', '#11a8cd'],
  ['white', '#555555', '#e5e5e5'],
  ['brightBlack', '#666666', '#666666'],
  ['brightRed', '#f14c4c', '#f14c4c'],
  ['brightGreen', '#14ce14', '#23d18b'],
  ['brightYellow', '#b5ba00', '#f5f543'],
  ['brightBlue', '#3b8eea', '#3b8eea'],
  ['brightMagenta', '#d670d6', '#d670d6'],
  ['brightCyan', '#29b8db', '#29b8db'],
  ['brightWhite', '#a5a5a5', '#e5e5e5'],
] as const

export function terminalTheme({ colors, descriptor }: ResolvedTheme, palette?: TerminalPalette): ITheme {
  const theme: ITheme = {
    background: colors['terminal-background'],
    foreground: colors['terminal-foreground'],
    cursor: colors['terminal-foreground'],
    cursorAccent: colors['terminal-background'],
    selectionBackground: colors['text-selection'],
    scrollbarSliderBackground: colors['terminal-scrollbar'],
  }
  for (const [name, light, dark] of ansiColors)
    theme[name] = descriptor.appearance === 'light' ? light : dark
  if (palette) {
    for (const [slot, value] of palette.colors) {
      if (typeof slot !== 'number')
        theme[slot] = value
      else if (slot < ansiColors.length)
        theme[ansiColors[slot][0]] = value
      else
        (theme.extendedAnsi ??= [])[slot - ansiColors.length] = value
    }
  }
  return theme
}
