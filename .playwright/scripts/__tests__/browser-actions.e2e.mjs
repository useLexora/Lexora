import { Buffer } from 'node:buffer'
import { withBrowserAgent } from '../fixtures/browser-agent.mjs'
import { pointerEvents, withFramePage } from '../fixtures/browser-frames.mjs'
import { expect, test } from '../fixtures/electron.mjs'

const origin = 'http://browser.example.test'

function control(snapshot, name) {
  const element = snapshot.elements?.find(item => item.name === name && item.actions.length)
  expect(element, `Missing control: ${name}`).toBeDefined()
  return element
}

async function withActionPage(buddy, name, html, run) {
  const instance = await buddy.createInstance(`browser-${name}`)
  const url = `${origin}/${name}`
  const get = (_, response) => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    .end(`<!doctype html><title>${name}</title><link rel="icon" href="data:,">${html}`)
  await withBrowserAgent(instance, { get }, async (agent) => {
    const { app, call, send, finish } = agent
    await send('在本地测试页验证浏览器操作，私密输入由我提供，不提交表单。')
    const opened = await call('open', { kind: 'url', url })
    const { tabId } = opened
    const act = action => call('act', { tabId, action })
    const guest = expression => app.evaluate(({ webContents }, input) => webContents.getAllWebContents()
      .find(tab => tab.getURL() === input.url)
      .executeJavaScript(input.expression), { url, expression })
    await run({ ...agent, opened, tabId, act, guest })
    await finish(1)
  })
}

test('a site clearing private input synchronously reports no effect without exposing the value to the model', async ({ buddy }) => {
  await withActionPage(buddy, 'private-reset', `
    <input type="password" aria-label="Password">
    <script>
      window.rejections = 0
      document.querySelector('input').oninput = function () {
        if (this.value) window.rejections++
        this.value = ''
      }
    </script>`, async ({ opened, act, page, current, guest }) => {
    const request = page.getByTestId('browser-password-request')
    const sample = 'synthetic-rejected-input-34'
    const [result] = await Promise.all([
      act({ kind: 'fillPassword', ref: control(opened, 'Password').ref }),
      (async () => {
        await expect(request).toContainText(origin)
        await request.getByTestId('browser-password-input').fill(sample)
        await request.getByTestId('browser-password-submit').click()
        await expect(request).toBeHidden()
      })(),
    ])
    expect(JSON.stringify(await current()).includes(sample)).toBe(false)
    expect(result.receipt.effect).toBe('no-effect')
    expect(await guest('[window.rejections, document.querySelector("input").value === ""]')).toEqual([1, true])
  })
})

test('ordinary edits preserve a limited field, type with real key events and set rather than toggle a checkbox', async ({ buddy }) => {
  await withActionPage(buddy, 'form-events', `
    <input aria-label="Abbreviation" maxlength="3" value="old">
    <input aria-label="Draft"><input type="checkbox" aria-label="Publish later">
    <script>
      const [short, draft, later] = document.querySelectorAll('input')
      window.keys = []
      window.changes = []
      draft.onkeydown = event => { if (event.isTrusted) window.keys.push('down:' + event.key) }
      draft.onkeyup = event => { if (event.isTrusted) window.keys.push('up:' + draft.value) }
      later.onchange = () => window.changes.push(later.checked)
    </script>`, async ({ opened, act, guest }) => {
    const limited = await act({ kind: 'fill', ref: control(opened, 'Abbreviation').ref, text: 'oversize' })
    expect(limited.receipt.effect).toBe('no-effect')
    expect(await guest('short.value')).toBe('old')
    const typed = await act({ kind: 'type', ref: control(limited.observation, 'Draft').ref, text: 'ab', slowly: true })
    expect(typed.receipt.effect).toBe('confirmed')
    expect(await guest('[draft.value, window.keys]')).toEqual(['ab', ['down:a', 'up:a', 'down:b', 'up:ab']])
    let observation = typed.observation
    for (const checked of [true, true, false]) {
      const result = await act({ kind: 'setChecked', ref: control(observation, 'Publish later').ref, checked })
      expect(result.receipt.effect).toBe('confirmed')
      observation = result.observation
      expect(control(observation, 'Publish later').states).toContain(checked ? 'checked' : 'unchecked')
    }
    expect(await guest('[later.checked, window.changes]')).toEqual([false, [true, false]])
  })
})

test('the model sees batch limits and receipt guidance; edits stop when an earlier edit disables the next field', async ({ buddy }) => {
  const names = Array.from({ length: 8 }, (_, i) => `Destination ${i + 1}`)
  await withActionPage(buddy, 'form-batch', `
    ${names.map(name => `<input aria-label="${name}">`).join('')}
    <script>
      const fields = Array.from(document.querySelectorAll('input'))
      fields[0].oninput = () => { fields[1].disabled = fields[0].value === 'closed' }
    </script>`, async ({ act, opened, current, guest }) => {
    const batch = (snapshot, values) => act({
      kind: 'batch',
      actions: values.map((text, index) => ({ kind: 'fill', ref: control(snapshot, names[index]).ref, text })),
    })
    const values = names.map((_, i) => `City ${i + 1}`)
    const saved = await batch(opened, values)
    expect(saved.receipt).toMatchObject({ effect: 'confirmed', skipped: 0 })
    expect(saved.receipt.steps.map(step => step.effect)).toEqual(values.map(() => 'confirmed'))
    expect(await guest('fields.map(field => field.value)')).toEqual(values)

    const { messages, tools } = await current()
    const declaration = tools.find(tool => tool.function.name === 'lexora_browser_act').function
    expect(declaration.parameters.properties.action.properties.actions.maxItems).toBe(8)
    const guidance = JSON.stringify(messages.filter(message => ['system', 'developer'].includes(message.role)))
    expect(guidance).toContain('receipt.effect')
    expect(guidance).toContain('no-effect')

    const stopped = await batch(saved.observation, ['closed', 'unavailable', 'must not run'])
    expect(stopped).toMatchObject({
      code: 'BROWSER_TARGET_STALE',
      reason: 'TARGET_DISABLED',
      receipt: { effect: 'unknown', steps: [{ effect: 'confirmed' }, { effect: 'not-dispatched' }], skipped: 1 },
    })
    expect(await guest('fields[1].disabled')).toBe(true)
    expect(await guest('fields.map(field => field.value)')).toEqual(['closed', ...values.slice(1)])
  })
})

test('native numbers, dropdowns, menu commands and disclosures expose usable actions without exposing protected fields', async ({ buddy }) => {
  await withActionPage(buddy, 'native-controls', `
    <input type="number" aria-label="Units" value="1">
    <select aria-label="Delivery"><option>Standard</option><optgroup label="Other"><option value="x">Express</option></optgroup></select>
    <button id="pin" role="menuitem" onclick="this.textContent='Pinned'">Add shortcut</button>
    <input type="number" aria-label="PIN">
    <details><summary>Dispatch</summary>Outer notice<a style="display:contents" href="/outer">Details</a>
      <details><summary>More</summary>Inner notice<a style="display:contents" href="/inner">Extra</a></details>
    </details>`, async ({ tabId, opened, call, act, guest }) => {
    const read = async () => JSON.stringify(await call('read', { tabId, mode: 'text' }))
    expect(opened.elements.find(item => item.name === 'PIN')).toMatchObject({ inputMode: 'human', actions: [] })
    expect(opened.elements.find(item => item.name === 'Express')).toMatchObject({ actions: [] })
    expect(await read()).not.toContain('Outer notice')
    expect((await call('read', { tabId, mode: 'links' })).items).toEqual([])
    const changed = await act({ kind: 'batch', actions: [
      { kind: 'fill', ref: control(opened, 'Units').ref, text: '17' },
      { kind: 'select', ref: control(opened, 'Delivery').ref, by: 'label', values: ['Express'] },
    ] })
    expect(changed.receipt.effect).toBe('confirmed')
    const pinned = await act({ kind: 'click', ref: control(changed.observation, 'Add shortcut').ref })
    expect(await guest(`[document.querySelector('input').value, document.querySelector('select').value, document.querySelector('#pin').innerText]`)).toEqual(['17', 'x', 'Pinned'])
    const expanded = await act({ kind: 'click', ref: control(pinned.observation, 'Dispatch').ref })
    expect(control(expanded.observation, 'Dispatch').states).toContain('expanded')
    const text = await read()
    expect(text).toContain('Outer notice')
    expect(text).not.toContain('Inner notice')
    expect((await call('read', { tabId, mode: 'links' })).items).toMatchObject([{ url: `${origin}/outer` }])
  })
})

test('a same-origin popup becomes a controlled tab without access to its opener', async ({ buddy }) => {
  await withActionPage(buddy, 'popup', `
    <button onclick="window.open('/details', '_blank', 'popup')">Open detail</button>
    <p id="result"></p><script>if (location.pathname === '/details' && !window.opener) document.querySelector('#result').textContent = 'Independent detail'</script>`, async ({ opened, act, call }) => {
    const result = await act({ kind: 'click', ref: control(opened, 'Open detail').ref })
    expect(result.outcome).toMatchObject({ kind: 'opened-tab' })
    const { tabId } = result.outcome
    expect(tabId).not.toBe(opened.tabId)
    const snapshot = await call('snapshot', { tabId })
    expect(snapshot.url).toBe(`${origin}/details`)
    expect(JSON.stringify(snapshot)).toContain('Independent detail')
    await call('task_tabs', { action: 'close', tabId })
  })
})

test('acting on a targeted snapshot of 300 rows returns a compact partial diff with the edited row', async ({ buddy }) => {
  const rows = Array.from({ length: 300 }, (_, i) => `<div><input aria-label="Row ${i + 1}"></div>`)
  await withActionPage(buddy, 'many-rows', rows.join(''), async ({ tabId, call, act, guest }) => {
    const query = 'Row 297'
    const focused = await call('snapshot', { tabId, query })
    expect(focused.elements).toHaveLength(1)
    const result = await act({ kind: 'fill', ref: control(focused, query).ref, text: 'ready' })
    expect(result.receipt.effect).toBe('confirmed')
    expect(await guest('document.querySelectorAll("input")[296].value')).toBe('ready')
    const { observation } = result
    const edited = control(observation, query)
    expect(edited.value).toBe('ready')
    expect(observation.elements.length).toBeLessThan(40)
    expect(observation.truncated).toBe(true)
    expect(observation.truncation.reasons).toContainEqual(expect.stringMatching(/^(element|text)-limit$/))
    expect(observation.diff).toMatchObject({ baseObservationId: focused.observationId, partial: true, changed: expect.arrayContaining([edited.ref]) })
  })
})

test('a drag reaches its destination with the button held and a covered click reaches neither layer', async ({ buddy }) => {
  await withActionPage(buddy, 'pointer', `
    <style>button { padding: 12px } span { position: relative; display: inline-block } i { position: absolute; inset: 0 }</style>
    <button id="start">Parcel</button><button id="end">Shelf</button>
    <span><button>Covered</button><i></i></span><output></output>
    <script>
      let held = false, moved = false
      window.clicks = 0
      document.querySelector('span').onclick = () => window.clicks++
      document.querySelector('#start').onmousedown = event => { held = event.isTrusted && event.button === 0 }
      const shelf = document.querySelector('#end')
      shelf.onmousemove = event => { moved = held && event.isTrusted && event.buttons === 1 }
      shelf.onmouseup = event => {
        if (moved && event.isTrusted) document.querySelector('output').textContent = 'Parcel delivered'
      }
    </script>`, async ({ opened, act, guest }) => {
    const drag = await act({ kind: 'drag', ref: control(opened, 'Parcel').ref, toRef: control(opened, 'Shelf').ref })
    expect(drag.receipt.effect).toBe('dispatched')
    expect(await guest('document.querySelector("output").textContent')).toBe('Parcel delivered')
    const covered = await act({ kind: 'click', ref: control(drag.observation, 'Covered').ref })
    expect(covered).toMatchObject({ code: 'BROWSER_TARGET_STALE', reason: 'TARGET_COVERED', receipt: { effect: 'not-dispatched' } })
    expect(await guest('window.clicks')).toBe(0)
  })
})

test('clickAt reaches the requested canvas pixel inside a same-origin iframe', async ({ buddy }) => {
  await withFramePage(buddy, {}, async ({ snapshot, act, events }) => {
    control(await snapshot(), 'Paint')
    // Frame content starts at (40, 36) in the top viewport; canvas starts at (120, 16) in the frame.
    const result = await act({ kind: 'clickAt', x: 40 + 120 + 19, y: 36 + 16 + 13 })
    expect(await events(), JSON.stringify({ code: result.code, reason: result.reason, receipt: result.receipt }))
      .toEqual(pointerEvents('/same', 'canvas', { x: 19, y: 13 }))
    expect(result.receipt.effect).toBe('dispatched')
  })
})

test('cross-site OOPIFs expose distinct controls and deliver trusted clicks, nested canvas input and typing', async ({ buddy }) => {
  await withFramePage(buddy, { crossSite: true }, async ({ snapshot, act, events, evaluate }) => {
    const initial = await snapshot()
    const outer = control(initial, 'Outer')
    const nested = control(initial, 'Nested')
    expect(outer.ref).not.toBe(nested.ref)
    const first = await act({ kind: 'click', ref: outer.ref })
    const expected = pointerEvents('/outer', 'outer')
    expect(await events()).toEqual(expected)
    expect(first.receipt.effect).toBe('dispatched')
    const second = await act({ kind: 'click', ref: control(await snapshot(), 'Nested').ref })
    expected.push(...pointerEvents('/nested', 'nested'))
    expect(await events()).toEqual(expected)
    expect(second.receipt.effect).toBe('dispatched')

    // The second frame adds (28, 72), including its border, before the canvas offset.
    const canvas = await act({ kind: 'clickAt', x: 40 + 28 + 120 + 19, y: 36 + 72 + 16 + 13 })
    expected.push(...pointerEvents('/nested', 'canvas', { x: 19, y: 13 }))
    expect(await events()).toEqual(expected)
    expect(canvas.receipt.effect).toBe('dispatched')
    const typed = await act({ kind: 'type', ref: control(await snapshot(), 'City').ref, text: 'ab', slowly: true })
    expect(await evaluate('/nested', 'document.querySelector("input").value')).toBe('ab')
    expect((await events()).filter(event => event.type === 'input')).toEqual(['a', 'b'].map(data => ({ frame: '/nested', target: 'input', type: 'input', trusted: true, data })))
    expect(typed.receipt.effect).toBe('confirmed')
  })
})

for (const { crossSite, name, frame } of [{ crossSite: false, name: 'Paint', frame: '/same' }, { crossSite: true, name: 'Nested', frame: '/nested' }]) {
  test(`${crossSite ? 'nested OOPIF' : 'same-origin iframe'} refs cannot click through a top-level cover or survive a frame reload`, async ({ buddy }) => {
    await withFramePage(buddy, { crossSite }, async ({ snapshot, act, events, evaluate }) => {
      const click = ref => act({ kind: 'click', ref })
      const beforeCover = control(await snapshot(), name).ref
      await evaluate('/main', 'document.querySelector("#cover").hidden = false')
      const covered = await click(beforeCover)
      expect(await events()).toEqual([])
      expect(covered).toMatchObject({ code: 'BROWSER_TARGET_STALE', reason: 'TARGET_COVERED', receipt: { effect: 'not-dispatched' } })
      await evaluate('/main', 'document.querySelector("#cover").hidden = true')

      const beforeReload = control(await snapshot(), name).ref
      await evaluate(crossSite ? '/outer' : '/main', `new Promise(resolve => {
        const child = document.querySelector('iframe')
        child.onload = () => resolve(true)
        child.src = child.src
      })`)
      const stale = await click(beforeReload)
      expect(await events()).toEqual([])
      expect(stale).toMatchObject({ code: 'BROWSER_TARGET_STALE', receipt: { effect: 'not-dispatched' } })
      const fresh = await click(control(await snapshot(), name).ref)
      expect(await events()).toEqual(pointerEvents(frame, name.toLowerCase()))
      expect(fresh.receipt.effect).toBe('dispatched')
    })
  })
}

test('fullPage delivers the offscreen footer to the model without scrolling the page', async ({ buddy }) => {
  await withActionPage(buddy, 'full-page', `
    <style>body { margin: 0 } header { height: 180vh; background: black } footer { height: 40px; background: lime }</style>
    <header>Start</header><footer>End</footer>`, async ({ app, call, guest, tabId }) => {
    const viewport = await guest('innerHeight')
    const png = await call('snapshot', { tabId, mode: 'screenshot', fullPage: true })
    expect(png?.slice(0, 24)).toMatch(/^iVBORw0KGgo/)
    await test.info().attach('browser-full-page', { body: Buffer.from(png, 'base64'), contentType: 'image/png' })
    const image = await app.evaluate(({ nativeImage }, png) => {
      const image = nativeImage.createFromDataURL(`data:image/png;base64,${png}`)
      const { width, height } = image.getSize()
      const pixel = y => [...image.crop({ x: Math.floor(width / 2), y, width: 1, height: 1 }).toBitmap()]
      return { height, top: pixel(10), bottom: pixel(height - 10) }
    }, png)
    expect(image.height).toBeGreaterThan(viewport)
    expect(image.top).toEqual([0, 0, 0, 255])
    expect(image.bottom).toEqual([0, 255, 0, 255])
    expect(await guest('scrollY')).toBe(0)
  })
})
