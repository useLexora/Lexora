import type { BrowserWindow } from 'electron'

// 只登记“资源（context）子窗”，并由扩展协议提供子 frame 导航白名单；本模块不依赖 electron 运行时，便于被剪贴板授权复用。
const contextWindows = new WeakMap<BrowserWindow, Set<BrowserWindow>>()
let frameNavigationPolicy: ((url: string) => boolean) | null = null

export function setContentWindowFrameNavigationPolicy(policy: (url: string) => boolean): () => void {
  frameNavigationPolicy = policy
  return () => {
    if (frameNavigationPolicy === policy)
      frameNavigationPolicy = null
  }
}

export function allowsContentWindowFrame(url: string): boolean {
  try {
    return frameNavigationPolicy?.(url) === true
  }
  catch {
    return false
  }
}

export function registerContextWindow(owner: BrowserWindow, window: BrowserWindow): () => void {
  const windows = contextWindows.get(owner) ?? new Set<BrowserWindow>()
  windows.add(window)
  contextWindows.set(owner, windows)
  return () => {
    windows.delete(window)
  }
}

export function contextWindowsOf(owner: BrowserWindow): BrowserWindow[] {
  return Array.from(contextWindows.get(owner) ?? []).filter(window => !window.isDestroyed())
}
