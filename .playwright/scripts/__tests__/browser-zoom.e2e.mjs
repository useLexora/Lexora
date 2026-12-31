import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { startDisplay } from '../buddy-test.mjs'
import { withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { isolatedMouse, popupDocument, screenCenter } from '../fixtures/context-content-windows.mjs'
import { test as base, expect } from '../fixtures/electron.mjs'

const test = base.extend({
  startLinuxDisplay: async ({ playwright: _playwright }, use) => {
    const home = await mkdtemp(path.join(tmpdir(), 'lexora-browser-zoom-'))
    try {
      await use(async () => ({ ...await startDisplay(), environment: { HOME: home, XDG_RUNTIME_DIR: home, DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/bus` } }))
    }
    finally {
      await rm(home, { recursive: true, force: true, maxRetries: 3 })
    }
  },
})

const url = 'http://browser.example.test/zoom'
function get(_, response) {
  response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Page zoom</title><link rel="icon" href="data:,">
    <style>
      #agent { position: fixed; left: 32px; top: 24px; width: 96px; height: 60px }
      #draft { position: fixed; left: 32px; top: 102px }
      #manual { position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 24px }
    </style>
    <button id="agent">Apply</button><input id="draft" aria-label="Draft"><button id="manual">Manual</button>
    <script>
      window.received = []
      for (const type of ['pointerdown', 'click', 'input'])
        addEventListener(type, event => received.push([type, event.target.id, event.isTrusted]), true)
    </script>`)
}

async function withZoomPage(buddy, run) {
  const instance = await buddy.createInstance('browser-zoom')
  await withBrowserAgent(instance, { get }, async ({ app, page, call, send, finish }) => {
    await send('在受控页面核对缩放后的目标，手动接管时停止操作。')
    const { tabId, sessionId, pageId } = await call('open', { kind: 'url', url, background: false })
    const surface = page.getByTestId('browser-guest-surface').last()
    await expect(surface).toBeVisible()
    await expect(page.getByTestId('browser-take-control')).toBeVisible()
    const guest = await app.evaluateHandle(({ webContents }, url) => webContents.getAllWebContents().find(w => w.getURL() === url), url)
    const read = expression => guest.evaluate((w, expression) => w.executeJavaScript(expression), expression)
    const dpr = await read('devicePixelRatio')
    expect(await guest.evaluate(w => w.getZoomFactor())).toBeCloseTo(1, 3)
    const changes = await page.evaluateHandle((sessionId) => {
      const history = []
      const stop = window.lexoraDesktop.browser.onStateChanged((state) => {
        if (state.sessionId === sessionId)
          history.push({ workState: state.workState, factor: state.zoomFactor })
      })
      return { history, stop }
    }, sessionId)
    const expected = []
    const snapshot = () => call('snapshot', { tabId })
    const act = action => call('act', { tabId, action })
    const click = (snapshot, byPoint) => {
      if (byPoint)
        return { kind: 'clickAt', x: 80, y: 54 }
      const button = snapshot.elements.find(e => e.name === 'Apply' && e.actions.includes('click'))
      expect(button).toBeDefined()
      return { kind: 'click', ref: button.ref }
    }
    async function zoom(factor, byPoint, gesture) {
      const old = click(await snapshot(), byPoint)
      await gesture()
      await expect.poll(() => guest.evaluate(w => w.getZoomFactor())).toBeCloseTo(factor, 3)
      await expect.poll(() => read('devicePixelRatio')).toBeCloseTo(dpr * factor, 3)
      const stale = await act(old)
      expect(await read('received')).toEqual(expected)
      expect(stale).toMatchObject({ code: 'BROWSER_TARGET_STALE', receipt: { effect: 'not-dispatched' } })
      await expect(page.getByTestId('browser-return-control')).toBeHidden()
      await expect(page.getByTestId('browser-take-control')).toBeVisible()
      const current = await snapshot()
      expect(current).toMatchObject({ sessionId, pageId })
      const result = await act(click(current, byPoint))
      expected.push(['pointerdown', 'agent', true], ['click', 'agent', true])
      expect(await read('received')).toEqual(expected)
      expect(result.receipt.effect).toBe('dispatched')
      expect(await changes.evaluate(({ history }) => history.some(s => s.workState === 'user_controlled'))).toBe(false)
    }
    async function manual(...events) {
      await expect(page.getByTestId('browser-return-control')).toBeVisible()
      expect((await call('task_tabs', { action: 'list' })).tabs).toContainEqual(expect.objectContaining({ tabId, canControl: false, reason: 'user_controlled' }))
      expect((await call('read', { tabId })).code).toBe('BROWSER_USER_CONTROLLED')
      expect(await read('received')).toEqual([...expected, ...events])
    }
    try {
      await run({ app, page, surface, guest, read, zoom, manual })
      await finish(1)
    }
    finally {
      const history = await changes.evaluate(({ history, stop }) => {
        stop()
        return history
      })
      await test.info().attach('zoom-control', { body: JSON.stringify({ history, received: await read('received') }), contentType: 'application/json' })
    }
  })
}

test('toolbar zoom and reset invalidate old refs and coordinates without requiring a handback', async ({ buddy }) => {
  await withZoomPage(buddy, async ({ page, zoom }) => {
    await page.getByTestId('browser-more').click()
    const menu = await popupDocument(page, '.browser-zoom')
    const reset = menu.getByRole('button', { name: '恢复默认缩放' })
    await zoom(1.1, false, () => menu.getByRole('button', { name: '放大页面' }).click())
    await expect(reset).toHaveText('110%')
    await zoom(1, true, () => reset.click())
    await expect(reset).toHaveText('100%')
  })
})

async function withNativeZoom(buddy, run) {
  await withZoomPage(buddy, async (context) => {
    const { app, page, guest, surface } = context
    // Verify the X socket is owned by this worker's Xvfb before sending any XTest input.
    const input = await isolatedMouse(app)
    const native = await app.browserWindow(page)
    const point = await screenCenter({ native }, surface)
    const log = await guest.evaluateHandle((w) => {
      const events = []
      w.on('before-input-event', (_, { type, key, control, shift }) => events.push({ type, key, control, shift }))
      w.on('zoom-changed', (_, direction) => events.push({ type: 'zoom-changed', direction }))
      return events
    })
    const focus = async () => {
      await guest.evaluate(w => w.focus())
      await expect.poll(() => guest.evaluate(w => w.isFocused())).toBe(true)
    }
    const chord = async (key, ...args) => {
      await focus()
      const index = await log.evaluate(events => events.length)
      await input('keydown', 'Control_L')
      try {
        await input(...args)
      }
      finally {
        await input('keyup', 'Control_L')
      }
      // Chromium can consume keyUp after a handled accelerator. Verify the actual downs in the guest.
      const down = key => expect.objectContaining({ type: 'keyDown', key, control: true })
      const strokes = () => log.evaluate((events, index) => events.slice(index), index)
      await expect.poll(strokes).toEqual(expect.arrayContaining([
        down('Control'),
        ...key === '+' ? [down('Shift')] : [],
        key === 'wheel' ? { type: 'zoom-changed', direction: 'in' } : down(key),
      ]))
    }
    try {
      await run({ ...context, focus, input, chord, point })
    }
    finally {
      await test.info().attach('native-input', { body: JSON.stringify(await log.jsonValue()), contentType: 'application/json' })
    }
  })
}

test('native Ctrl plus, minus and zero keep agent control until a real text edit', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Needs the worker-owned Xvfb and XTest')
  await withNativeZoom(buddy, async ({ zoom, chord, focus, read, input, manual }) => {
    await zoom(1.1, false, () => chord('+', 'keydown', 'Shift_L', 'key', 'equal', 'keyup', 'Shift_L'))
    await zoom(1, true, () => chord('0', 'key', '0'))
    await zoom(0.9, false, () => chord('-', 'key', 'minus'))
    await focus()
    await read('document.querySelector("input").focus()')
    await input('key', 'a')
    await manual(['input', 'draft', true])
    expect(await read('document.querySelector("input").value')).toBe('a')
  })
})

test('native Ctrl wheel over the guest keeps agent control until a real click', async ({ buddy }) => {
  test.skip(process.platform !== 'linux', 'Needs the worker-owned Xvfb and XTest')
  await withNativeZoom(buddy, async ({ zoom, input, point, chord, manual }) => {
    await input('mousemove', point.x, point.y)
    await zoom(1.1, true, () => chord('wheel', 'click', 4))
    await input('mousemove', point.x, point.y, 'click', 1)
    await manual(['pointerdown', 'manual', true], ['click', 'manual', true])
  })
})
