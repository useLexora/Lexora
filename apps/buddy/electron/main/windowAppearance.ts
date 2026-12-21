import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron'
import type { ThemeColors } from '../../shared/theme/themeDocument'
import type { DesktopWindowState } from '../shared/desktopApi'
import type { DesktopWindowControls } from '../shared/desktopWindowControls'

export type DesktopWindowColors = Pick<ThemeColors, 'canvas' | 'muted'>

export function electronThemeColor(hex: string): string {
  if (hex.length !== 9)
    return hex
  const byte = (start: number) => Number.parseInt(hex.slice(start, start + 2), 16)
  return `rgba(${byte(1)}, ${byte(3)}, ${byte(5)}, ${byte(7) / 255})`
}

export function windowsTitleBarOverlay(colors: DesktopWindowColors) {
  return { color: '#00000000', symbolColor: electronThemeColor(colors.muted), height: 31 }
}

export function desktopWindowFrame(controls: DesktopWindowControls, colors: DesktopWindowColors): Pick<BrowserWindowConstructorOptions, 'frame' | 'titleBarStyle' | 'titleBarOverlay'> {
  switch (controls) {
    case 'windows-overlay': return { titleBarStyle: 'hidden', titleBarOverlay: windowsTitleBarOverlay(colors) }
    case 'macos-traffic-lights': return { titleBarStyle: 'hidden', titleBarOverlay: { height: 32 } }
    case 'custom': return { frame: false }
  }
}

export function applyWindowFrameAppearance(window: BrowserWindow, colors: DesktopWindowColors, controls: DesktopWindowControls): void {
  window.setBackgroundColor(electronThemeColor(colors.canvas))
  if (controls === 'windows-overlay')
    window.setTitleBarOverlay(windowsTitleBarOverlay(colors))
}

export function readDesktopWindowState(window: BrowserWindow): DesktopWindowState {
  return {
    isMaximized: window.isMaximized(),
  }
}
