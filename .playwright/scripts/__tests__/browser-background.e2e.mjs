import { Buffer } from 'node:buffer'
import { withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { checkHiddenFrame } from '../fixtures/browser-frames.mjs'
import { expect, test } from '../fixtures/electron.mjs'

const url = 'http://browser.example.test/background'

function get(_, response) {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Background</title><link rel="icon" href="data:,">
    <style>
      body { margin: 0; height: 320vh; background: blue }
      #map { position: absolute; left: 72px; top: 190vh; width: 180px; height: 100px; background: lime }
      button { position: fixed; left: 10px; top: 50px; width: 90px; height: 50px }
    </style>
    <input autofocus aria-label="Draft"><div id="map">Map</div>
    <button onclick="document.body.style.background = 'red'">Paint</button>
    <script>
      window.wheels = []
      document.addEventListener('wheel', event => {
        window.wheels.push(event.isTrusted)
        if (event.deltaY < 0) event.preventDefault()
      }, { passive: false })
    </script>`)
}

async function sample(app, png, name) {
  expect(png?.slice(0, 24)).toMatch(/^iVBORw0KGgo/)
  await test.info().attach(name, { body: Buffer.from(png, 'base64'), contentType: 'image/png' })
  return app.evaluate(({ nativeImage }, png) => {
    const image = nativeImage.createFromDataURL(`data:image/png;base64,${png}`)
    const { width, height } = image.getSize()
    const center = image.crop({ x: Math.floor(width / 2), y: Math.floor(height / 2), width: 1, height: 1 })
    return { width, height, pixel: [...center.toBitmap()] }
  }, png)
}

test('a page opened with the main window hidden delivers trusted child clicks and captures each new paint', async ({ buddy }) => {
  await checkHiddenFrame(buddy)
})

test('a parked agent page paints, clips and receives trusted scrolling without showing a tab or taking focus', async ({ buddy }) => {
  const instance = await buddy.createInstance('browser-background')
  await withBrowserAgent(instance, { get }, async ({ app, page, call, send, finish, current }) => {
    await send('Inspect the page in the background without opening a user tab.')
    await current()
    const toggle = page.getByTestId('context-panel-toggle')
    if (await toggle.getAttribute('aria-expanded') === 'true')
      await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const main = await app.browserWindow(page)
    const blurred = await main.evaluateHandle((window) => {
      const log = []
      window.webContents.on('blur', () => log.push('blur'))
      return log
    })
    expect(await main.evaluate(window => window.webContents.isFocused())).toBe(true)
    const { tabId } = await call('open', { kind: 'url', url, background: true })
    expect(tabId).toBeTruthy()
    const guest = await app.evaluateHandle(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url), url)
    const viewport = await guest.evaluate(w => w.executeJavaScript('({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio })'))
    const capture = selector => call('snapshot', { tabId, mode: 'screenshot', selector })
    const image = await sample(app, await capture(), 'background-viewport')
    expect(image).toEqual({ width: Math.round(viewport.width * viewport.dpr), height: Math.round(viewport.height * viewport.dpr), pixel: [255, 0, 0, 255] })
    const scroll = direction => call('act', { tabId, action: { kind: 'scroll', direction, amount: 320 } })
    expect((await scroll('down')).receipt).toMatchObject({ effect: 'confirmed', evidence: ['scrolled'] })
    const scrolled = await guest.evaluate(w => w.executeJavaScript('scrollY'))
    expect(scrolled).toBeGreaterThan(0)
    expect((await scroll('up')).receipt.effect).toBe('no-effect')
    expect(await guest.evaluate(w => w.executeJavaScript('[scrollY, window.wheels]'))).toEqual([scrolled, [true, true]])
    const clip = await sample(app, await capture('#map'), 'background-map')
    expect(clip).toEqual({ width: Math.round(180 * viewport.dpr), height: Math.round(100 * viewport.dpr), pixel: [0, 255, 0, 255] })
    await guest.evaluate(w => w.executeJavaScript(`
      document.querySelector('#map').innerHTML = '<input type="password" value="fixture-only">'
      window.scrollTo(0, 0)`))
    expect(await capture('#map')).toBe('sensitive-input')
    expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId, visible: false, canControl: true }))
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(await blurred.jsonValue()).toEqual([])
    expect(await guest.evaluate(w => w.isFocused())).toBe(false)
    const presented = () => app.evaluate(({ BaseWindow }, guest) => {
      const exposed = view => view.getVisible() && (view.webContents === guest || view.children.some(exposed))
      return BaseWindow.getAllWindows().some(window => window.isVisible() && exposed(window.contentView))
    }, guest)
    expect(await presented()).toBe(false)
    await call('task_tabs', { action: 'show', tabId })
    await expect(page.getByTestId('browser-address')).toHaveValue(url)
    await expect.poll(presented).toBe(true)
    expect(await guest.evaluate(w => w.executeJavaScript('window.wheels'))).toEqual([true, true])
    await page.getByTestId('browser-take-control').click()
    await guest.evaluate((w) => {
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
        w.sendInputEvent({ type, x: 40, y: 70, button: 'left', clickCount: 1 })
    })
    await expect.poll(() => guest.evaluate(async w => [...(await w.capturePage({ x: 125, y: 50, width: 1, height: 1 })).toBitmap()].slice(0, 4))).toEqual([0, 0, 255, 255])
    await finish(1)
  })
})
