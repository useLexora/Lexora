import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopTray } from '../tray'

const mock = vi.hoisted(() => ({
  empty: { path: 'empty' },
  images: [] as unknown[],
  tooltips: [] as string[],
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: () => ({}) },
  Tray: class {
    setImage(image: unknown) { mock.images.push(image) }
    setToolTip(tooltip: string) { mock.tooltips.push(tooltip) }
    setContextMenu() {}
    on() {}
    destroy() {}
  },
  nativeImage: {
    createEmpty: () => mock.empty,
  },
}))
vi.mock('../trayIcon', () => ({
  createDesktopTrayImage: (path: string) => ({ path }),
  createDesktopBlankTrayImage: (path?: string) => path ? { path: `blank:${path}` } : mock.empty,
}))
vi.mock('../desktopNativeI18n', () => ({ translateDesktopNative: (language: string, key: string) => `${language}:${key}` }))

afterEach(() => {
  vi.useRealTimers()
  mock.images.splice(0)
  mock.tooltips.splice(0)
})

function create(options: { attention?: boolean, mention?: boolean, blank?: boolean } = {}) {
  return createDesktopTray({
    appName: 'Lexora',
    iconPath: 'normal.png',
    attentionIconPath: options.attention === false ? undefined : 'msg.png',
    mentionIconPath: options.mention === false ? undefined : 'at.png',
    blankIconPath: options.blank === false ? undefined : 'blank.png',
    profile: 'development',
    language: 'zh-CN',
    onOpenDesktop() {},
    onQuit() {},
    onRestart() {},
  })
}

describe('desktop tray attention', () => {
  it('blinks the whole badged icon against the transparent blank image every 600ms and restores the normal icon on stop', () => {
    vi.useFakeTimers()
    const tray = create()
    mock.images.splice(0)
    tray.setAttention(1, false)
    expect(mock.images.at(-1)).toEqual({ path: 'msg.png' })
    expect(mock.tooltips.at(-1)).toBe('Lexora · 1')

    vi.advanceTimersByTime(599)
    expect(mock.images.at(-1)).toEqual({ path: 'msg.png' })
    vi.advanceTimersByTime(1)
    expect(mock.images.at(-1)).toEqual({ path: 'blank:blank.png' })
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toEqual({ path: 'msg.png' })

    const callsBeforeStop = mock.images.length
    tray.setAttention(0)
    expect(mock.images.at(-1)).toEqual({ path: 'normal.png' })
    expect(mock.tooltips.at(-1)).toBe('Lexora')
    vi.advanceTimersByTime(1800)
    expect(mock.images.length).toBe(callsBeforeStop + 1)
    tray.destroy()
  })

  it('prefers the mention icon and keeps the single 600ms cadence when the attention kind changes', () => {
    vi.useFakeTimers()
    const tray = create()
    tray.setAttention(1, true)
    expect(mock.images.at(-1)).toEqual({ path: 'at.png' })
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toEqual({ path: 'blank:blank.png' })
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toEqual({ path: 'at.png' })

    tray.setAttention(1, false)
    expect(mock.images.at(-1)).toEqual({ path: 'msg.png' })
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toEqual({ path: 'blank:blank.png' })
    tray.destroy()
  })

  it('falls back to an empty image as the off phase when no transparent blank asset is configured', () => {
    vi.useFakeTimers()
    const tray = create({ blank: false })
    tray.setAttention(1, false)
    expect(mock.images.at(-1)).toEqual({ path: 'msg.png' })
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toBe(mock.empty)
    tray.destroy()
  })

  it('keeps the normal icon instead of blanking when the attention kind has no badged resource', () => {
    vi.useFakeTimers()
    const tray = create({ attention: false, mention: false })
    tray.setAttention(1, true)
    expect(mock.images.at(-1)).toEqual({ path: 'normal.png' })
    expect(mock.tooltips.at(-1)).toBe('Lexora · 1')
    vi.advanceTimersByTime(600)
    expect(mock.images.at(-1)).toEqual({ path: 'normal.png' })
    tray.destroy()
  })

  it('rounds counts down, ignores non-finite counts and stops blinking on destroy', () => {
    vi.useFakeTimers()
    const tray = create()
    tray.setAttention(2.7, true)
    expect(mock.tooltips.at(-1)).toBe('Lexora · 2')
    tray.setAttention(Number.NaN)
    expect(mock.images.at(-1)).toEqual({ path: 'normal.png' })

    tray.setAttention(1, false)
    const callsBeforeDestroy = mock.images.length
    tray.destroy()
    vi.advanceTimersByTime(1800)
    expect(mock.images.length).toBe(callsBeforeDestroy)
  })
})
