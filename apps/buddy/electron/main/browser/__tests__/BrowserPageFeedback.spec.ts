import { deferred } from '@buddy-tests/deferred'
import { describe, expect, it } from 'vitest'
import { BrowserDebugger } from '../BrowserDebugger'
import { BrowserPageFeedback } from '../BrowserPageFeedback'

function fixture() {
  let painted: unknown
  let dirty = false
  let canPaint = true
  const connection = new BrowserDebugger({
    attach() {},
    detach() {},
    isAttached: () => true,
    async sendCommand(method, params) {
      if (method === 'Page.getLayoutMetrics') {
        return {
          cssVisualViewport: { clientHeight: 400, clientWidth: 600, pageX: 0, pageY: 0, zoom: 1.25 },
          visualViewport: { clientHeight: 850 },
        }
      }
      if (method === 'Overlay.hideHighlight') {
        dirty = true
        painted = undefined
      }
      if (method === 'Overlay.highlightNode')
        painted = params?.backendNodeId
      if (method === 'Overlay.highlightQuad')
        painted = params?.quad
    },
  })
  const feedback = new BrowserPageFeedback(connection, async () => {
    if (!canPaint)
      throw new Error('no fresh frame')
    dirty = false
  })
  return {
    feedback,
    visible: () => painted,
    clean: () => !dirty && !painted,
    block: () => { canPaint = false },
  }
}

describe('browser capture isolation', () => {
  it('holds redraws until the read finishes and restores only the latest feedback', async () => {
    const { feedback, visible, clean } = fixture()
    await feedback.highlight(7)
    expect(visible()).toBe(7)
    const started = deferred<void>()
    const finish = deferred<void>()
    const capture = feedback.capture(async () => {
      started.resolve()
      await finish.promise
      return clean()
    })
    await started.promise
    const next = feedback.highlight(8)
    expect(clean()).toBe(true)
    finish.resolve()
    expect(await capture).toBe(true)
    await next
    expect(visible()).toBe(8)
    await expect(feedback.capture(async () => {
      throw new Error('read failed')
    })).rejects.toThrow('read failed')
    expect(visible()).toBe(8)
  })

  it('refuses a stale compositor frame even if a previous cancel already hid the highlight', async () => {
    const { feedback, block, clean } = fixture()
    await feedback.highlight(7)
    await feedback.clear()
    block()
    await expect(feedback.capture(async () => clean())).rejects.toThrow('no fresh frame')
  })

  it('accounts for page zoom and the current display scale without resurrecting a cancelled cursor', async () => {
    const { feedback, visible, clean } = fixture()
    feedback.showCursor({ x: 68, y: 136, kind: 'click' })
    expect(await feedback.capture(async () => clean())).toBe(true)
    expect(visible()).toMatchObject({ 0: 50, 1: 100 })
    await feedback.capture(async () => {
      void feedback.clear('cursor')
      expect(clean()).toBe(true)
    })
    expect(visible()).toBeUndefined()
  })
})
