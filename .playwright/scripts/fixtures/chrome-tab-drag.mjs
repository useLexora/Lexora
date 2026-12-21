import { expect } from './electron.mjs'

function point(from, to, ratio) {
  return { x: Math.round(from.x + (to.x - from.x) * ratio), y: Math.round(from.y + (to.y - from.y) * ratio) }
}

export async function sweep(mouse, from, to, steps = 20) {
  const args = []
  for (let step = 1; step <= steps; step++) {
    const { x, y } = point(from, to, step / steps)
    args.push('mousemove', x, y, 'sleep', '0.016')
  }
  await mouse(...args)
}

export async function place(group, bounds) {
  await group.native.evaluate((win, bounds) => {
    win.setBounds(bounds)
    win.show()
    win.moveTop()
    win.focus()
  }, bounds)
  await expect.poll(() => group.native.evaluate(win => win.getBounds())).toMatchObject(bounds)
}

export async function withoutDragPlacement({ app, page }) {
  await (await app.browserWindow(page)).evaluate((win) => {
    const channel = 'lexora:content-window:supports-drag-placement'
    win.webContents.ipc.removeHandler(channel)
    win.webContents.ipc.handle(channel, () => false)
  })
  await page.reload()
  expect(await page.evaluate(() => window.lexoraDesktop.contentWindows.supportsDragPlacement())).toBe(false)
}

const previewTitle = 'Lexora drag preview'
export async function screenPoint(host, locator, x, y) {
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  const { bounds, zoom } = await host.native.evaluate(win => ({ bounds: win.getContentBounds(), zoom: win.webContents.getZoomFactor() }))
  return { x: Math.round(bounds.x + (box.x + box.width * x) * zoom), y: Math.round(bounds.y + (box.y + box.height * y) * zoom) }
}

export async function taskHosts(app) {
  const owners = await Promise.all(app.windows().map(async (page) => {
    if (!await page.locator('[data-content-window="task"]').count().catch((error) => {
      if (page.isClosed())
        return 0
      throw error
    })) {
      return null
    }
    return (await app.browserWindow(page)).evaluate(win => win.id)
  }))
  return owners.filter(id => id !== null).sort((a, b) => a - b)
}

export async function expectOriginalWindowDrag(app, baseline, hosts) {
  await expect.poll(() => windows(app)).toEqual(baseline)
  for (const page of hosts)
    await expect(page.locator('[data-task-drag-preview]:visible, [data-content-tab-ghost]:visible')).toHaveCount(0)
}

export function windows(app) {
  return app.evaluate(({ BrowserWindow, webContents }, title) => ({
    previews: BrowserWindow.getAllWindows().filter(w => w.webContents.getTitle() === title).map(w => ({ id: w.id, contents: w.webContents.id, visible: w.isVisible(), bounds: w.getBounds() })),
    windows: BrowserWindow.getAllWindows().map(w => w.id).sort((a, b) => a - b),
    contents: webContents.getAllWebContents().map(w => w.id).sort((a, b) => a - b),
  }), previewTitle)
}

export async function detachedTaskWindow(app) {
  let page
  await expect.poll(async () => {
    const pages = app.windows()
    const matches = await Promise.all(pages.map(p => p.locator('[data-content-window="task"] .desktop-chat-composer__prosemirror').count().catch(error => p.isClosed() ? 0 : Promise.reject(error))))
    page = pages[matches.findIndex(Boolean)]
    return matches.filter(Boolean).length
  }).toBe(1)
  return page
}

export async function held(mouse, start, action) {
  await mouse('mousemove', start.x, start.y, 'mousedown', 1)
  try {
    await action()
  }
  finally { await mouse('mouseup', 1) }
}
