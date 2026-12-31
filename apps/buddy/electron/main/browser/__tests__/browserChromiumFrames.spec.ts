import type { BrowserDebuggerListener, BrowserDebuggerPort } from '../BrowserDebugger'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { BrowserDebugger } from '../BrowserDebugger'
import { MAX_OBSERVED_FRAMES } from '../browserObservationProjection'
import { BrowserPageDiagnostics } from '../BrowserPageDiagnostics'
import { SemanticBrowserDriver } from '../SemanticBrowserDriver'

const input = {
  pageId: 'ed312709-baf9-44b3-a292-108055838477',
  sessionId: '6f828cc1-6549-4245-b26e-43b2917c9281',
  status: 'ready' as const,
  title: 'Nested documents',
  url: 'https://example.test/',
}

interface Options { noAttach?: boolean, covered?: boolean, delivered?: boolean, detachOnMove?: boolean, replaced?: string, motion?: 'owner' | 'ancestor' }

function fixture(options: Options = {}) {
  let listener: BrowserDebuggerListener | undefined
  let attached = false
  const mouse: Record<string, unknown>[] = []
  const points: unknown[] = []
  const emit = (...args: Parameters<BrowserDebuggerListener>) => listener?.(...args)
  const detach = () => emit('Target.detachedFromTarget', { sessionId: 'cdp-child' })
  const sendCommand = vi.fn<BrowserDebuggerPort['sendCommand']>(async (method, params, sessionId) => {
    const frameId = sessionId?.slice(4) ?? 'main'
    const parentId = frameId === 'main' ? undefined : frameId === 'child' ? 'main' : 'child'
    const child = frameId === 'main' ? 'child' : frameId === 'child' ? 'nested' : undefined
    const hidden = frameId === 'child'
    if (method === 'Target.setAutoAttach') {
      if (options.noAttach)
        throw new Error('unsupported target domain')
      if (child) {
        emit('Target.attachedToTarget', {
          sessionId: `cdp-${child}`,
          targetInfo: { type: 'iframe', targetId: child, parentFrameId: frameId },
        }, sessionId)
      }
      return {}
    }
    if (method === 'Page.getFrameTree')
      return { frameTree: { frame: { id: frameId, parentId, loaderId: options.replaced === frameId ? 'replacement' : `loader-${frameId}`, url: input.url } } }
    if (method === 'DOM.getDocument')
      return { root: { frameId, backendNodeId: 1 } }
    if (method === 'Page.getLayoutMetrics')
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientHeight: 600, clientWidth: 800 } }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        strings: [frameId, 'INPUT', 'type', hidden ? 'password' : 'text', 'IFRAME', 'BUTTON'],
        documents: [{
          frameId: 0,
          nodes: {
            backendNodeId: child ? [7, 8, 99] : [7, 8],
            attributes: child ? [[2, 3], [], []] : [[2, 3], []],
            nodeName: child ? [1, 5, 4] : [1, 5],
          },
          layout: { bounds: [[0, 0, 120, 40]], nodeIndex: [0] },
        }],
      }
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (params?.frameId !== frameId)
        throw new Error('frame accessed from another session')
      return { nodes: [
        { nodeId: '1', ignored: false, frameId, backendDOMNodeId: 7, role: { value: 'textbox' }, name: { value: `${frameId} field` }, value: { value: hidden ? 'private fixture' : `${frameId} ordinary` } },
        { nodeId: '2', ignored: false, frameId, backendDOMNodeId: 8, role: { value: 'button' }, name: { value: `${frameId} action` } },
      ] }
    }
    if (method === 'Page.createIsolatedWorld') {
      if (frameId !== params?.frameId)
        throw new Error('wrong isolated world')
      return { executionContextId: 3 }
    }
    if (method === 'DOM.getFrameOwner')
      return { backendNodeId: child === params?.frameId ? 99 : 0 }
    if (method === 'Runtime.evaluate')
      return { result: { objectId: 'point' } }
    if (method === 'DOM.describeNode')
      return { node: child ? { backendNodeId: 99, nodeName: 'IFRAME', frameId: child } : { backendNodeId: 8, nodeName: 'CANVAS' } }
    if (method === 'DOM.resolveNode')
      return { object: { objectId: `node-${params?.backendNodeId}` } }
    if (method === 'DOM.getBoxModel') {
      const quad = [0, 0, 40, 0, 40, 60, 0, 60]
      return { model: { content: quad, border: quad } }
    }
    if (method === 'Runtime.callFunctionOn') {
      const args = (params?.arguments as { value: unknown }[] | undefined)?.map(arg => arg.value) ?? []
      if (params?.objectId === 'node-99') {
        if (options.motion) {
          const ancestor = { getRootNode: () => ({}) }
          const document = {}
          const owner = { isConnected: true, ownerDocument: document, matches: () => true, checkVisibility: () => true, parentElement: ancestor }
          const style = (node: unknown) => ({
            offsetPath: (options.motion === 'owner' ? node === owner : node === ancestor) ? 'path("M50 50L50 100")' : 'none',
            offsetRotate: '180deg',
            rotate: 'none',
            perspective: 'none',
            transform: 'none',
            scale: 'none',
          })
          const inspect = runInNewContext(`(${params?.functionDeclaration})`, { document, getComputedStyle: style })
          return { result: { value: inspect.apply(owner, args) } }
        }
        const point = args[1] as { x: number, y: number }
        const sign = args[0] === 'up' ? 1 : -1
        return { result: { value: options.covered && !parentId ? null : { x: point.x + sign * 30, y: point.y + sign * 20 } } }
      }
      if (args[0] === 'text') {
        const items = ['first', 'second'].map(text => ({ kind: 'text', text: `${frameId} ${text}` }))
        return { result: { value: { items, sourceTruncated: false, url: input.url } } }
      }
      if (params?.objectId === 'listener')
        return { result: { value: options.delivered !== false && frameId === 'nested' } }
      if (args[0] === 'click')
        return { result: { objectId: 'listener' } }
      if (frameId !== 'nested')
        throw new Error('action routed to wrong document')
      points.push(args[2])
      return { result: { value: {
        connected: true,
        covered: false,
        disabled: false,
        editable: false,
        fieldMetadata: { ariaLabel: '', autocomplete: '', id: '', label: '', name: '', placeholder: '', type: '' },
        focusable: true,
        readOnly: false,
        selectable: false,
        stable: true,
        visible: true,
        center: { x: 20, y: 30 },
      } } }
    }
    if (method === 'Input.dispatchMouseEvent') {
      if (sessionId !== 'cdp-nested')
        throw new Error('mouse sent through an unverified renderer')
      mouse.push(params!)
      if (params?.type === 'mouseMoved' && options.detachOnMove)
        detach()
    }
    return {}
  })
  const connection = new BrowserDebugger({
    attach: async () => { attached = true },
    detach: async () => { attached = false },
    isAttached: () => attached,
    sendCommand,
    subscribe: (callback) => {
      listener = callback
      return () => {
        listener = undefined
      }
    },
  })
  const driver = new SemanticBrowserDriver({ connection })
  const dispose = () => {
    driver.dispose()
    connection.dispose()
  }
  return { driver, detach, emit, mouse, points, sendCommand, dispose }
}

describe('chromium frame routing', () => {
  it('keeps coincident DOM/AX ids separate, scopes nested reads and invalidates child refs and cursors on detach', async () => {
    const { driver, detach, dispose } = fixture()
    try {
      const observation = await driver.observe(input)
      expect(observation.truncated).toBe(false)
      expect(observation.elements).toHaveLength(6)
      expect(JSON.stringify(observation)).not.toContain('private fixture')
      expect(observation.elements.find(el => el.name === 'child field')).toMatchObject({ inputMode: 'human', actions: [], valueState: 'redacted' })
      expect(observation.elements.find(el => el.name === 'main field')?.value).toBe('main ordinary')
      expect(observation.elements.find(el => el.name === 'nested field')?.value).toBe('nested ordinary')
      const { observationId, documentRevision } = observation
      const target = { observationId, documentRevision, frameId: 'nested', ref: observation.elements.find(el => el.name === 'nested action')!.ref }
      const diagnostics = new BrowserPageDiagnostics()
      const read = await driver.read({ ...input, target, maxItems: 1 }, diagnostics)
      expect(read).toMatchObject({ frameId: 'nested', items: [{ text: 'nested first' }], truncated: true })
      expect(await driver.observe({ ...input, mode: 'screenshot' })).toMatchObject({ screenshotIssue: 'sensitive-input' })
      detach()
      expect(() => driver.resolveTarget(target)).toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_STALE' }))
      expect(driver.resolveTarget({ ...target, ref: observation.elements.find(el => el.name === 'main action')!.ref }).frameId).toBe('main')
      await expect(driver.read({ ...input, cursor: read.cursor }, diagnostics)).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      await expect(driver.executeAction({ ...observation, action: { kind: 'clickAt', x: 100, y: 100 } })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
    }
    finally { dispose() }
  })

  it('projects a nested ref and a viewport click into the exact same live frame and checks trusted input delivery', async () => {
    const options: Options = {}
    const { driver, mouse, points, dispose } = fixture(options)
    try {
      const observation = await driver.observe(input)
      const { ref, frameId } = observation.elements.find(el => el.name === 'nested action')!
      const click = () => driver.executeAction({ ...observation, frameId, action: { kind: 'click', ref } })
      await expect(click()).resolves.toEqual({ effect: 'dispatched', evidence: ['input-events'] })
      expect(mouse[1]).toMatchObject({ type: 'mousePressed', x: 20, y: 30 })
      options.delivered = false
      await expect(driver.executeAction({ ...observation, action: { kind: 'clickAt', x: 135, y: 105 } })).resolves.toEqual({ effect: 'unknown' })
      expect(points.at(-1)).toEqual({ x: 75, y: 65 })
      expect(mouse.at(-1)).toMatchObject({ type: 'mouseReleased', x: 75, y: 65 })
      expect(mouse.filter(event => event.type === 'mousePressed')).toHaveLength(2)
      options.covered = true
      await expect(click()).rejects.toMatchObject({ reason: 'TARGET_COVERED' })
      options.covered = false
      options.detachOnMove = true
      await expect(click()).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      expect(mouse.filter(event => event.type === 'mousePressed')).toHaveLength(2)
    }
    finally { dispose() }
  })

  it.each(['owner', 'ancestor'] as const)('rejects CSS motion paths on an iframe %s before dispatch', async (motion) => {
    const { driver, mouse, dispose } = fixture({ motion })
    try {
      const observation = await driver.observe(input)
      const { ref, frameId } = observation.elements.find(el => el.name === 'nested action')!
      await expect(driver.executeAction({ ...observation, frameId, action: { kind: 'click', ref } })).rejects.toMatchObject({ reason: 'TARGET_COVERED' })
      await expect(driver.executeAction({ ...observation, action: { kind: 'clickAt', x: 75, y: 60 } })).rejects.toMatchObject({ reason: 'TARGET_COVERED' })
      expect(mouse).toEqual([])
    }
    finally { dispose() }
  })

  it('watches without sampling DOM, promotes overflow only as slots open and recovers full coverage after teardown', async () => {
    const { driver, emit, sendCommand, dispose } = fixture()
    try {
      await expect(driver.watchFrames()).resolves.toBe(true)
      expect(sendCommand.mock.calls.map(([method]) => method)).not.toContain('DOMSnapshot.captureSnapshot')
      const count = MAX_OBSERVED_FRAMES - 1
      for (let n = 0; n < count; n++) {
        emit('Target.attachedToTarget', { sessionId: `cdp-extra-${n}`, targetInfo: { type: 'iframe', targetId: `extra-${n}`, parentFrameId: 'main' } })
      }
      const remove = (n: number) => emit('Target.detachedFromTarget', { sessionId: `cdp-extra-${n}` })
      await expect(driver.watchFrames()).resolves.toBe(false)
      expect((await driver.observe(input)).truncation?.reasons).toContain('frame-limit')
      remove(0)
      await expect(driver.watchFrames()).resolves.toBe(false)
      expect(sendCommand).toHaveBeenCalledWith('Page.enable', undefined, `cdp-extra-${count - 2}`)
      remove(count - 1)
      await expect(driver.watchFrames()).resolves.toBe(true)
      for (let n = 1; n < count - 1; n++)
        remove(n)
      const fresh = await driver.observe(input)
      expect(fresh.truncated).toBe(false)
      await expect(driver.executeAction({ ...fresh, action: { kind: 'clickAt', x: 135, y: 105 } })).resolves.toMatchObject({ effect: 'dispatched' })
    }
    finally { dispose() }
  })

  it('rejects a replacement loader even when frame ids match and the navigation event was lost', async () => {
    const options: Options = {}
    const { driver, mouse, dispose } = fixture(options)
    try {
      const observation = await driver.observe(input)
      const { ref, frameId } = observation.elements.find(el => el.name === 'nested action')!
      options.replaced = frameId
      await expect(driver.executeAction({ ...observation, frameId, action: { kind: 'click', ref } })).rejects.toMatchObject({ reason: 'DOCUMENT_CHANGED' })
      expect(mouse).toEqual([])
      expect(() => driver.resolveTarget({ ...observation, ref })).toThrow(expect.objectContaining({ code: 'BROWSER_TARGET_STALE' }))
    }
    finally { dispose() }
  })

  it('marks missing child support incomplete and never captures or dispatches a blind coordinate', async () => {
    const { driver, sendCommand, mouse, dispose } = fixture({ noAttach: true })
    try {
      const observation = await driver.observe(input)
      expect(observation.truncation?.reasons).toContain('frame-unavailable')
      expect(observation.elements.map(element => element.name)).toContain('main action')
      const visual = await driver.observe({ ...input, mode: 'screenshot' })
      expect(visual).toMatchObject({ screenshotIssue: 'privacy-unavailable', truncated: true })
      expect(sendCommand.mock.calls.map(([method]) => method)).not.toContain('Page.captureScreenshot')
      await expect(driver.executeAction({ ...observation, action: { kind: 'clickAt', x: 135, y: 105 } })).rejects.toMatchObject({ code: 'BROWSER_TARGET_STALE' })
      expect(mouse).toEqual([])
    }
    finally { dispose() }
  })
})
