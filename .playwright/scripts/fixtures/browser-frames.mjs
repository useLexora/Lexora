import { Buffer } from 'node:buffer'
import { withBrowserAgent } from './browser-agent.mjs'
import { expect, test } from './electron.mjs'

const url = 'http://browser.example.test/main'
const remote = 'http://widget.other.test/outer'
const nested = 'http://panel.third.test/nested'

function frameSite(crossSite) {
  const pages = {
    '/main': `<iframe src="${crossSite ? remote : '/same'}" width="264" height="180"></iframe><div id="cover" hidden></div>`,
    '/same': `<button id="paint" onclick="parent.document.body.style.background = ++window.paints === 1 ? 'lime' : 'red'">Paint</button>
      <canvas width="80" height="40"></canvas><script>window.paints = 0</script>`,
    '/outer': `<button id="outer">Outer</button><iframe src="${nested}" width="220" height="82"></iframe>`,
    '/nested': `<button id="nested">Nested</button><canvas width="80" height="40"></canvas><input aria-label="City">`,
  }
  return (request, response) => {
    const path = new URL(request.url, url).pathname
    if (!Object.hasOwn(pages, path))
      return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(`<!doctype html>
      <title>Frame fixture</title><link rel="icon" href="data:,">
      <style>
        body { margin: 0; background: blue }
        iframe { position: absolute; left: 36px; top: 32px; border: 4px solid black }
        #outer + iframe { left: 24px; top: 68px }
        button { position: absolute; left: 8px; top: 12px; width: 94px; height: 34px }
        canvas { position: absolute; left: 120px; top: 16px; background: yellow }
        input { position: absolute; left: 8px; top: 58px; height: 16px }
        #cover { position: fixed; inset: 0; background: silver }
      </style>${pages[path]}
      <script>
        window.events = []
        for (const type of ['pointerdown', 'click', 'input']) {
          addEventListener(type, e => window.events.push({
            type, trusted: e.isTrusted, target: e.target.id || e.target.localName,
            ...(e.target.localName === 'canvas' && { x: e.offsetX, y: e.offsetY }),
            ...(type === 'input' && { data: e.data }),
          }), true)
        }
      </script>`)
  }
}

export function pointerEvents(frame, target, point) {
  // PointerEvent retains subpixel offsets at fractional scale; the final click must hit the exact CSS pixel.
  const down = point && { x: expect.closeTo(point.x, 0), y: expect.closeTo(point.y, 0) }
  return [
    { frame, target, type: 'pointerdown', trusted: true, ...down },
    { frame, target, type: 'click', trusted: true, ...point },
  ]
}

export async function withFramePage(buddy, { crossSite = false, hidden = false, background = false }, run) {
  const instance = await buddy.createInstance('browser-frames')
  await withBrowserAgent(instance, { get: frameSite(crossSite) }, async ({ app, page, send, current, call, finish }) => {
    await send('在本地嵌入页面验证浏览器操作。')
    await current()
    const main = await app.browserWindow(page)
    if (hidden)
      await main.evaluate(win => win.hide())
    try {
      const { tabId } = await call('open', { kind: 'url', url, ...(background && { background }), until: { condition: 'page-ready', timeoutMs: 5000 } })
      expect(tabId).toBeTruthy()
      const guest = await app.evaluateHandle(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url), url)
      const evaluate = (path, expression) => guest.evaluate((w, { path, expression }) => {
        const frame = w.mainFrame.framesInSubtree.find(frame => new URL(frame.url).pathname === path)
        return frame.executeJavaScript(expression)
      }, { path, expression })
      const events = () => guest.evaluate(async (w) => {
        const groups = await Promise.all(w.mainFrame.framesInSubtree.map(async (frame) => {
          const events = await frame.executeJavaScript('window.events')
          return events.map(event => ({ frame: new URL(frame.url).pathname, ...event }))
        }))
        return groups.flat()
      })
      await expect.poll(() => evaluate('/main', 'document.readyState')).toBe('complete')
      const processes = await guest.evaluate(w => Object.fromEntries(w.mainFrame.framesInSubtree.map(frame => [new URL(frame.url).pathname, frame.processId])))
      await test.info().attach('frame-processes', { body: JSON.stringify(processes), contentType: 'application/json' })
      // Different ports or subdomains alone would not exercise Chromium's out-of-process frame routing.
      const paths = crossSite ? ['/main', '/outer', '/nested'] : ['/main', '/same']
      for (const path of paths)
        expect(processes[path], path).toBeGreaterThan(0)
      expect(new Set(paths.map(path => processes[path])).size).toBe(crossSite ? 3 : 1)
      const snapshot = options => call('snapshot', { tabId, ...options })
      const act = action => call('act', { tabId, action })
      await run({ app, main, guest, current, evaluate, events, snapshot, act })
      await finish(1)
    }
    finally {
      if (hidden)
        await main.evaluate(win => !win.isVisible() && win.show())
    }
  })
}

export async function framePixel(app, png, name) {
  await test.info().attach(name, { body: Buffer.from(png, 'base64'), contentType: 'image/png' })
  return app.evaluate(({ nativeImage }, png) => {
    const image = nativeImage.createFromDataURL(`data:image/png;base64,${png}`)
    return [...image.crop({ x: 8, y: 8, width: 1, height: 1 }).toBitmap()]
  }, png)
}

export async function checkHiddenFrame(buddy, scale) {
  await withFramePage(buddy, { hidden: true }, async ({ app, main, evaluate, events, snapshot, act }) => {
    const visible = () => main.evaluate(win => win.isVisible())
    expect(await visible()).toBe(false)
    if (scale)
      expect(await evaluate('/main', 'devicePixelRatio')).toBeCloseTo(scale, 3)
    const expected = []
    for (const [color, pixel] of [['lime', [0, 255, 0, 255]], ['red', [0, 0, 255, 255]]]) {
      const paint = (await snapshot()).elements.find(element => element.name === 'Paint' && element.actions.includes('click'))
      expect(paint).toBeDefined()
      const result = await act({ kind: 'click', ref: paint.ref })
      expected.push(...pointerEvents('/same', 'paint'))
      expect(await events(), JSON.stringify(result.receipt)).toEqual(expected)
      expect(await evaluate('/main', 'document.body.style.backgroundColor')).toBe(color)
      expect(result.receipt.effect).toBe('dispatched')
      const png = await snapshot({ mode: 'screenshot' })
      expect.soft(png?.slice(0, 24), `Hidden ${color} capture`).toMatch(/^iVBORw0KGgo/)
      if (png?.startsWith('iVBORw0KGgo'))
        expect.soft(await framePixel(app, png, `hidden-${color}`), `Hidden ${color} pixels`).toEqual(pixel)
      expect(await visible()).toBe(false)
    }
  })
}
