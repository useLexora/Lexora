import type { BrowserPresentationLocations } from './useBrowserPresentationLocations'

export interface BrowserGuestSurface {
  controlBar?: HTMLElement | null
  element: HTMLElement
  pageId: string
  onPresented: () => void
}

export interface DesktopBrowserGuestSurfaceHost {
  readonly presentations: BrowserPresentationLocations | null
  hide: (sessionId: string, surface: BrowserGuestSurface) => void
  show: (sessionId: string, surface: BrowserGuestSurface) => void
  layout?: () => void
}
