import type { WebContentsDidStartNavigationEventParams } from 'electron'
import { BrowserWindow, screen } from 'electron'

const placementEvents = ['move', 'resize', 'maximize', 'unmaximize', 'restore'] as const
const releaseEvents = ['close', 'closed', 'hide', 'minimize'] as const

export function createImagePreviewWindow(owner: BrowserWindow, url: string) {
  const ownerEvents: NodeJS.EventEmitter = owner
  const ownerPage = owner.webContents
  const child = new BrowserWindow({
    ...owner.getContentBounds(),
    useContentSize: true,
    parent: owner,
    modal: true,
    show: false,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    movable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    backgroundColor: '#17181b',
    webPreferences: {
      session: ownerPage.session,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      webSecurity: true,
      disableHtmlFullscreenWindowResize: true,
    },
  })
  const closed = Promise.withResolvers<void>()
  let closing = false
  let restoreFocus = true
  let failure: Error | undefined
  const destroy = () => {
    if (!closing && !child.isDestroyed()) {
      closing = true
      child.destroy()
    }
  }
  const release = () => {
    restoreFocus = false
    destroy()
  }
  const fail = () => {
    if (!closing) {
      failure = new Error('Image preview unavailable')
      destroy()
    }
  }
  const align = () => {
    if (!closing) {
      try {
        child.setContentBounds(owner.getContentBounds())
      }
      catch {
        fail()
      }
    }
  }
  const navigateOwner = (details: WebContentsDidStartNavigationEventParams) => {
    if (details.isMainFrame && !details.isSameDocument)
      release()
  }
  const loadTimer = setTimeout(fail, 15_000)
  child.once('closed', () => {
    closing = true
    clearTimeout(loadTimer)
    for (const event of placementEvents) ownerEvents.off(event, align)
    for (const event of releaseEvents) ownerEvents.off(event, release)
    ownerPage.off('did-start-navigation', navigateOwner)
    ownerPage.off('render-process-gone', release)
    ownerPage.off('destroyed', release)
    screen.off('display-metrics-changed', align)
    if (failure)
      closed.reject(failure)
    else closed.resolve()
    if (restoreFocus && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized())
      owner.focus()
  })
  try {
    for (const event of placementEvents) ownerEvents.on(event, align)
    for (const event of releaseEvents) ownerEvents.on(event, release)
    ownerPage.on('did-start-navigation', navigateOwner)
    ownerPage.on('render-process-gone', release)
    ownerPage.on('destroyed', release)
    screen.on('display-metrics-changed', align)
    child.removeMenu()
    const page = child.webContents
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    page.on('will-frame-navigate', event => event.preventDefault())
    page.on('will-redirect', event => event.preventDefault())
    page.on('did-navigate', (_event, target, status) => {
      if (target !== url || status >= 400)
        fail()
    })
    page.on('did-navigate-in-page', (_event, target, mainFrame) => {
      if (mainFrame && target !== url)
        fail()
    })
    page.on('render-process-gone', fail)
    child.on('unresponsive', fail)
    void child.loadURL(url).then(() => {
      clearTimeout(loadTimer)
      align()
      if (!closing)
        child.show()
    }).catch(fail)
  }
  catch {
    fail()
  }
  return { closed: closed.promise, close: destroy, release }
}
