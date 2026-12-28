import type { BrowserDebuggerPort } from '../BrowserDebugger'
import { Buffer } from 'node:buffer'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { cdpDomSnapshotSchema } from '../browserCdpSchemas'
import { captureBrowserFullPage } from '../browserFullPageScreenshot'
import { createScreenshotRef } from '../browserObservationProjection'

const screenshotId = '927fe1a5-b840-4f31-a501-01a53e0a0051'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZ0AAAAASUVORK5CYII='

function fixture() {
  class Field { type = 'text'; value = '' }
  const field = new Field()
  const state = {
    root: { querySelector: () => null, querySelectorAll: () => [field] },
    dpr: 1,
    field,
    frameCount: 0,
    png,
    released: false,
    disconnected: false,
    duringCapture: () => {},
    mutate: () => {},
  }
  let guard: (finish: boolean) => unknown
  const captures: (Record<string, unknown> | undefined)[] = []
  const sendCommand: BrowserDebuggerPort['sendCommand'] = async (method, params) => {
    switch (method) {
      case 'Page.createIsolatedWorld':
        return { executionContextId: 3 }
      case 'Runtime.evaluate': {
        guard = runInNewContext(String(params?.expression), {
          document: state.root,
          window: { frames: { length: state.frameCount } },
          HTMLInputElement: Field,
          HTMLTextAreaElement: Field,
          devicePixelRatio: state.dpr,
          MutationObserver: class {
            constructor(listener: () => void) { state.mutate = listener }
            observe() {}
            disconnect() { state.disconnected = true }
          },
        })
        return { result: { objectId: 'guard' } }
      }
      case 'Runtime.callFunctionOn': {
        const args = params?.arguments as { value: boolean }[]
        return { result: { value: guard(args[0].value) } }
      }
      case 'Runtime.releaseObject':
        state.released = true
        return {}
      case 'Page.captureScreenshot':
        captures.push(params)
        state.duringCapture()
        return { data: state.png }
      default: throw new Error('Unexpected CDP request')
    }
  }
  const domSnapshot = cdpDomSnapshotSchema.parse({
    documents: [{
      frameId: 0,
      nodes: { attributes: [[], []], backendNodeId: [1, 2], nodeName: [1, 2] },
      layout: { bounds: [[0, 0, 1, 1], [0, 500, 1, 1]], nodeIndex: [0, 1] },
    }],
    strings: ['main', '#document', 'BODY', 'INPUT', 'type', 'text', 'autocomplete', 'one-time-code', 'fixture-code', 'IFRAME'],
  })
  const input = {
    connection: { sendCommand },
    screenshotId,
    mainFrameId: 'main',
    frameTree: { frameTree: { frame: { id: 'main' } } },
    domSnapshot,
    layoutMetrics: {
      cssContentSize: { x: 0, y: 0, width: 1, height: 1 },
      cssVisualViewport: { clientHeight: 0.5, clientWidth: 1, pageX: 0, pageY: 0 },
    },
    privacyUnavailable: false,
    sensitive: false,
  }
  return { captures, input, state }
}

describe('browser full-page screenshot boundary', () => {
  it('uses document rather than viewport bounds, validates PNG dimensions, and clears the isolated guard', async () => {
    const { captures, input, state } = fixture()
    state.dpr = 2
    const result = await captureBrowserFullPage(input)
    expect(captures).toEqual([{ captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1, height: 1, scale: 0.5 }, format: 'png', fromSurface: true }])
    expect(result.screenshot?.bytes).toEqual(Buffer.from(png, 'base64'))
    expect(createScreenshotRef(result.screenshot!, ['explicit-request'])).toMatchObject({ fullPage: true, screenshotId, height: 1, width: 1 })
    expect(state).toMatchObject({ disconnected: true, released: true })
  })

  it('rejects offscreen live values even when they are absent from AX and the HTML value attribute', async () => {
    const { captures, input } = fixture()
    const { nodes } = input.domSnapshot.documents[0]
    nodes.nodeName![1] = 3
    nodes.attributes![1] = [4, 5, 6, 7]
    nodes.inputValue = { index: [1], value: [8] }
    expect(await captureBrowserFullPage(input)).toEqual({ screenshotIssue: 'sensitive-input' })
    expect(captures).toHaveLength(0)
  })

  it('fails closed for missing or partial frame data, embedded content, and unavailable privacy checks', async () => {
    const { captures, input, state } = fixture()
    const frame = { id: 'main' }
    for (const options of [
      { domSnapshot: undefined },
      { frameTree: undefined },
      { privacyUnavailable: true },
      { frameTree: { frameTree: { frame, childFrames: [{ frame: { id: 'other' } }] } } },
      { connection: { sendCommand: async () => { throw new Error('not available') } } },
    ]) {
      expect(await captureBrowserFullPage({ ...input, ...options })).toEqual({ screenshotIssue: 'privacy-unavailable' })
    }
    state.frameCount = 1
    expect(await captureBrowserFullPage(input)).toEqual({ screenshotIssue: 'privacy-unavailable' })
    state.frameCount = 0
    input.domSnapshot.documents[0].nodes.nodeName![1] = 9
    expect(await captureBrowserFullPage(input)).toEqual({ screenshotIssue: 'privacy-unavailable' })
    expect(captures).toHaveLength(0)
  })

  it('discards pixels if a value or the document changes between the live checks', async () => {
    const before = fixture()
    before.state.field.value = 'fixture-before'
    expect(await captureBrowserFullPage(before.input)).toEqual({ screenshotIssue: 'sensitive-input' })
    expect(before.captures).toHaveLength(0)
    const after = fixture()
    after.state.duringCapture = () => {
      after.state.field.value = 'fixture-after'
    }
    expect(await captureBrowserFullPage(after.input)).toEqual({ screenshotIssue: 'sensitive-input' })
    expect(after.captures).toHaveLength(1)
    const swapped = fixture()
    swapped.state.duringCapture = () => swapped.state.mutate()
    expect(await captureBrowserFullPage(swapped.input)).toEqual({ screenshotIssue: 'privacy-unavailable' })
    expect(swapped.state).toMatchObject({ disconnected: true, released: true })
  })

  it('bounds CSS and device dimensions before capture, and rejects malformed or oversized PNG output', async () => {
    const { input, captures, state } = fixture()
    for (const [width, height, dpr] of [[1, 16_385, 1], [4_096, 4_096, 1], [2_048, 2_048, 2], [0, 100, 1]]) {
      input.layoutMetrics.cssContentSize = { x: 0, y: 0, width, height }
      state.dpr = dpr
      expect(await captureBrowserFullPage(input)).toEqual({ screenshotIssue: 'capture-failed' })
    }
    expect(captures).toHaveLength(0)
    const broken = fixture()
    broken.state.png = 'invalid'
    expect(await captureBrowserFullPage(broken.input)).toEqual({ screenshotIssue: 'capture-failed' })
    const bytes = Buffer.from(png, 'base64')
    bytes.writeUInt32BE(100_000, 16)
    broken.state.png = bytes.toString('base64')
    expect(await captureBrowserFullPage(broken.input)).toEqual({ screenshotIssue: 'capture-failed' })
  })
})
