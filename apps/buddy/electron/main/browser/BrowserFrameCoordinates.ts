import type { BrowserPoint } from './browserActionTarget'
import type { BrowserCdpSession, BrowserDebugger } from './BrowserDebugger'
import type { BrowserFrame, BrowserFrameMap } from './BrowserFrameRegistry'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import { z } from 'zod'
import { cdpDescribeNodeSchema, cdpFrameOwnerSchema, cdpIsolatedWorldSchema, cdpLayoutMetricsSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'

const pointSchema = z.object({ x: z.number(), y: z.number() })
const hitSchema = z.object({ backendNodeId: z.number().int().positive(), frameId: z.string().min(1) })
const elementAtPoint = `function (x, y) {
  let hit = document.elementFromPoint(x, y)
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(x, y)
    if (!inner || hit === inner) break
    hit = inner
  }
  return hit
}`

// Work in each frame's CSS viewport. CDP boxes are session-relative, not
// necessarily top-level, and a same-process parent may itself be nested.
const inspectOwner = `function (direction, point) {
  if (!this.isConnected || this.ownerDocument !== document || !this.matches('iframe,frame')
    || !this.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return null
  if (direction === 'focus') {
    for (let el = this; el; el = el.getRootNode().host) {
      if (el.getRootNode().activeElement !== el) return null
    }
    return true
  }
  for (let el = this; el; el = el.parentElement || el.getRootNode().host) {
    const style = getComputedStyle(el)
    if (style.offsetPath !== 'none' || style.perspective !== 'none' || style.rotate !== 'none'
      || style.scale.split(' ').some(value => parseFloat(value) < 0)) return null
    if (style.transform === 'none') continue
    const m = new DOMMatrixReadOnly(style.transform)
    if (!m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0) return null
  }
  const rect = this.getBoundingClientRect()
  const sx = rect.width / this.offsetWidth, sy = rect.height / this.offsetHeight
  if (!(sx > 0 && sy > 0)) return null
  const css = getComputedStyle(this)
  const left = rect.left + sx * (this.clientLeft + parseFloat(css.paddingLeft))
  const top = rect.top + sy * (this.clientTop + parseFloat(css.paddingTop))
  const x = direction === 'up' ? left + point.x * sx : point.x
  const y = direction === 'up' ? top + point.y * sy : point.y
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || (${elementAtPoint})(x, y) !== this) return null
  if (direction === 'up') return { x, y }
  return { x: (x - left) / sx, y: (y - top) / sy }
}`

function detached() {
  return new BrowserHostError('BROWSER_TARGET_STALE', 'Browser frame is no longer available', 'TARGET_DETACHED')
}

function covered() {
  return new BrowserHostError('BROWSER_TARGET_STALE', 'Browser frame is outside the viewport or covered', 'TARGET_COVERED')
}

async function createWorld(client: BrowserCdpSession, frameId: string) {
  const world = await client.sendCommand('Page.createIsolatedWorld', { frameId, worldName: 'lexora-browser-actions' })
  return cdpIsolatedWorldSchema.parse(world).executionContextId
}

export class BrowserFrameCoordinates {
  readonly #connection: BrowserDebugger
  readonly #frames: BrowserFrameMap
  readonly #assertCurrent: () => void

  constructor(connection: BrowserDebugger, frames: BrowserFrameMap, assertCurrent: () => void) {
    this.#connection = connection
    this.#frames = frames
    this.#assertCurrent = assertCurrent
  }

  #frame(frameId: string) {
    const frame = this.#frames.get(frameId)
    if (!frame)
      throw detached()
    return frame
  }

  #ancestors(frameId: string) {
    const chain: BrowserFrame[] = []
    let frame = this.#frame(frameId)
    while (frame.parentId) {
      chain.push(frame)
      frame = this.#frame(frame.parentId)
    }
    return chain
  }

  async #owner(frame: BrowserFrame, direction: 'up' | 'down' | 'focus', point?: BrowserPoint, expectedOwner?: number) {
    this.#assertCurrent()
    const parent = this.#frame(frame.parentId!)
    const client = this.#connection.session(parent.sessionId)
    const [owner, executionContextId] = await Promise.all([
      client.sendCommand('DOM.getFrameOwner', { frameId: frame.id }).then(result => cdpFrameOwnerSchema.parse(result)),
      createWorld(client, parent.id),
    ])
    if (expectedOwner !== undefined && owner.backendNodeId !== expectedOwner)
      throw detached()
    const { object: { objectId } } = cdpResolveNodeSchema.parse(await client.sendCommand('DOM.resolveNode', { ...owner, executionContextId }))
    try {
      const response = cdpRuntimeResultSchema.parse(await client.sendCommand('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: inspectOwner,
        arguments: [{ value: direction }, { value: point ?? null }],
        returnByValue: true,
        silent: true,
      }))
      this.#assertCurrent()
      if (response.exceptionDetails)
        throw detached()
      return response.result.value
    }
    finally {
      await client.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
    }
  }

  async point(frameId: string, direction: 'up' | 'down', point: BrowserPoint) {
    const chain = this.#ancestors(frameId)
    for (const frame of direction === 'up' ? chain : chain.reverse()) {
      const projected = pointSchema.safeParse(await this.#owner(frame, direction, point))
      if (!projected.success)
        throw covered()
      point = projected.data
    }
    return point
  }

  #sessionRoot(frameId: string) {
    let frame = this.#frame(frameId)
    while (frame.parentId && this.#frame(frame.parentId).sessionId === frame.sessionId)
      frame = this.#frame(frame.parentId)
    return frame.id
  }

  sessionToViewport(frameId: string, point: BrowserPoint) {
    return this.point(this.#sessionRoot(frameId), 'up', point)
  }

  viewportToSession(frameId: string, point: BrowserPoint) {
    return this.point(this.#sessionRoot(frameId), 'down', point)
  }

  async focused(frameId: string) {
    for (const frame of this.#ancestors(frameId)) {
      if (await this.#owner(frame, 'focus') !== true)
        return false
    }
    return true
  }

  async hit(mainFrameId: string, point: BrowserPoint): Promise<SemanticBrowserTarget> {
    this.#assertCurrent()
    point = pointSchema.parse(point)
    const { cssVisualViewport } = cdpLayoutMetricsSchema.parse(await this.#connection.sendCommand('Page.getLayoutMetrics'))
    if (!(point.x >= 0 && point.y >= 0 && point.x < cssVisualViewport.clientWidth && point.y < cssVisualViewport.clientHeight))
      throw covered()
    let frame = this.#frame(mainFrameId)
    if (this.#frames.size === 1) {
      const hit = hitSchema.parse(await this.#connection.sendCommand('DOM.getNodeForLocation', { x: Math.floor(point.x), y: Math.floor(point.y) }))
      if (hit.frameId !== mainFrameId)
        throw detached()
      return { backendDOMNodeId: hit.backendNodeId, frameId: mainFrameId, role: '', name: '', actions: [] }
    }
    // DOM.getNodeForLocation pierces local iframes, but stops on a remote
    // owner. Walk each owner explicitly so the two cases use the same checks.
    for (;;) {
      this.#assertCurrent()
      const client = this.#connection.session(frame.sessionId)
      const contextId = await createWorld(client, frame.id)
      const result = cdpRuntimeResultSchema.parse(await client.sendCommand('Runtime.evaluate', {
        contextId,
        expression: `(${elementAtPoint})(${point.x}, ${point.y})`,
        silent: true,
      }))
      const { objectId } = result.result
      if (result.exceptionDetails || typeof objectId !== 'string')
        throw covered()
      const { node } = cdpDescribeNodeSchema.parse(await client.sendCommand('DOM.describeNode', { objectId, depth: 0 })
        .finally(() => client.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})))
      if (!/^(?:iframe|frame)$/i.test(node.nodeName ?? ''))
        return { backendDOMNodeId: node.backendNodeId, frameId: frame.id, role: '', name: '', actions: [] }
      const child = node.frameId && this.#frames.get(node.frameId)
      if (!child || child.parentId !== frame.id)
        throw detached()
      const local = pointSchema.safeParse(await this.#owner(child, 'down', point, node.backendNodeId))
      if (!local.success)
        throw covered()
      frame = child
      point = local.data
    }
  }
}
