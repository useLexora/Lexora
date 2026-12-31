import type { z } from 'zod'
import type { BrowserDebugger, BrowserDebuggerListener } from './BrowserDebugger'
import type { DomFieldMetadataEntry } from './browserObservationProjection'
import { cdpAttachedFrameSchema, cdpAxTreeSchema, cdpDomSnapshotSchema, cdpFrameTreeNodeSchema, cdpFrameTreeSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { collectDomFieldEntries, deduplicateAccessibilityNodes, MAX_OBSERVED_FRAMES, scopeAccessibilityNodes } from './browserObservationProjection'

export interface BrowserFrame {
  id: string
  parentId?: string
  sessionId?: string
  loaderId?: string
}

export type BrowserFrameMap = ReadonlyMap<string, BrowserFrame>

type DomSnapshot = z.infer<typeof cdpDomSnapshotSchema>

interface FrameSession {
  sessionId?: string
  parentSessionId?: string
  frameId?: string
  parentFrameId?: string
  ready: Promise<boolean>
}

interface SessionSnapshot {
  session: FrameSession
  tree?: unknown
  dom?: DomSnapshot
}

// A page's Page.getFrameTree only covers the frames in its renderer. Each
// out-of-process frame has its own DOM, AX, Runtime and backend id namespace.
export class BrowserFrameRegistry {
  readonly #connection: BrowserDebugger
  readonly #invalidate: () => void
  readonly #children = new Map<string, FrameSession>()
  #root?: FrameSession
  #unsubscribe?: () => void
  #revision = 0
  readonly #overflow = new Map<string, Omit<FrameSession, 'ready'>>()

  constructor(connection: BrowserDebugger, invalidate: () => void) {
    this.#connection = connection
    this.#invalidate = invalidate
  }

  get revision() { return this.#revision }

  #changed() {
    this.#revision++
    this.#invalidate()
  }

  #remove(sessionId: string) {
    this.#children.delete(sessionId)
    this.#overflow.delete(sessionId)
    for (const child of this.#children.values()) {
      if (child.parentSessionId === sessionId && child.sessionId)
        this.#remove(child.sessionId)
    }
    for (const [id, child] of this.#overflow) {
      if (child.parentSessionId === sessionId)
        this.#overflow.delete(id)
    }
  }

  #admit() {
    // Keep only routing metadata for excess live targets. When a slot opens
    // the next target must be enabled before we can report full coverage.
    for (const [id, pending] of this.#overflow) {
      if (this.#children.size >= MAX_OBSERVED_FRAMES - 1)
        break
      this.#overflow.delete(id)
      const session = { ...pending, ready: Promise.resolve(false) }
      this.#children.set(id, session)
      session.ready = this.#enable(id)
    }
  }

  readonly #onEvent: BrowserDebuggerListener = (method, params, parentSessionId) => {
    if (parentSessionId && !this.#children.has(parentSessionId))
      return
    if (method === 'Target.attachedToTarget') {
      const attached = cdpAttachedFrameSchema.safeParse(params)
      if (!attached.success)
        return
      const { sessionId, targetInfo } = attached.data
      if (this.#children.has(sessionId) || this.#overflow.has(sessionId))
        return
      this.#overflow.set(sessionId, { sessionId, parentSessionId, frameId: targetInfo.targetId, parentFrameId: targetInfo.parentFrameId })
      this.#admit()
      this.#changed()
    }
    else if (method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') {
      const session = this.#children.get(params.sessionId) ?? this.#overflow.get(params.sessionId)
      if (session && session.parentSessionId === parentSessionId) {
        this.#remove(params.sessionId)
        this.#admit()
        this.#changed()
      }
    }
    else if (method === 'Page.frameAttached' || method === 'Page.frameDetached' || method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
      this.#changed()
    }
  }

  async #enable(sessionId?: string) {
    const session = this.#connection.session(sessionId)
    const result = await Promise.allSettled([
      session.sendCommand('Page.enable'),
      session.sendCommand('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe', exclude: false }],
      }),
    ])
    return result.every(entry => entry.status === 'fulfilled')
  }

  async #sessions() {
    if (!this.#root) {
      this.#unsubscribe = this.#connection.subscribe(this.#onEvent)
      this.#root = { ready: this.#unsubscribe ? this.#enable() : Promise.resolve(true) }
    }
    // Auto-attach reports existing children before its response; their own
    // auto-attach commands can synchronously discover another generation.
    const sessions = new Set([this.#root])
    for (let depth = 0; depth < MAX_OBSERVED_FRAMES; depth++) {
      await Promise.all([...sessions].map(session => session.ready))
      const count = sessions.size
      for (const child of this.#children.values())
        sessions.add(child)
      if (sessions.size === count || sessions.size > MAX_OBSERVED_FRAMES)
        break
    }
    return [this.#root, ...this.#children.values()]
  }

  async watch(): Promise<boolean> {
    const sessions = await this.#sessions()
    const revision = this.#revision
    const ready = await Promise.all(sessions.map(session => session.ready))
    return Boolean(this.#unsubscribe) && !this.#overflow.size && revision === this.#revision && ready.every(Boolean)
  }

  async #snapshot(session: FrameSession): Promise<SessionSnapshot> {
    const client = this.#connection.session(session.sessionId)
    const [tree, dom] = await Promise.all([
      client.sendCommand('Page.getFrameTree').catch(() => undefined),
      client.sendCommand('DOMSnapshot.captureSnapshot', { computedStyles: [] })
        .then(result => cdpDomSnapshotSchema.safeParse(result).data, () => undefined),
    ])
    return { session, tree, dom }
  }

  // Frame ids can survive a document replacement. Check the original loader
  // once before using a child reference, even if a navigation event was lost.
  async assertDocument(frame: BrowserFrame) {
    if (!frame.parentId || !frame.loaderId)
      return
    const session = this.#connection.session(frame.sessionId)
    const tree = cdpFrameTreeSchema.safeParse(await session.sendCommand('Page.getFrameTree').catch(() => undefined))
    const pending: unknown[] = tree.success ? [tree.data.frameTree] : []
    for (let remaining = MAX_OBSERVED_FRAMES; pending.length && remaining > 0; remaining--) {
      const node = cdpFrameTreeNodeSchema.safeParse(pending.shift()).data
      if (!node)
        break
      if (node.frame.id === frame.id && node.frame.loaderId === frame.loaderId && node.frame.parentId === frame.parentId)
        return
      pending.push(...node.childFrames?.slice(0, remaining) ?? [])
    }
    this.#changed()
    throw new BrowserHostError('BROWSER_TARGET_STALE', 'Browser child document changed', 'DOCUMENT_CHANGED')
  }

  async capture(documentFrameId?: string) {
    const sessions = await this.#sessions()
    const revision = this.#revision
    const snapshots = await Promise.all(sessions.map(session => this.#snapshot(session)))
    const frames = new Map<string, BrowserFrame>()
    const fields = new Map<string, Map<number, DomFieldMetadataEntry>>()
    const ownerCounts = new Map<string, number>()
    let unavailable = (await Promise.all(sessions.map(session => session.ready))).includes(false)
    let truncated = this.#overflow.size > 0
    for (const { session, tree, dom } of snapshots) {
      const parsed = cdpFrameTreeSchema.safeParse(tree)
      const pending: { node: unknown, parentId?: string }[] = parsed.success ? [{ node: parsed.data.frameTree }] : []
      if (!pending.length) {
        unavailable = true
        if (!session.sessionId && documentFrameId)
          frames.set(documentFrameId, { id: documentFrameId })
      }
      while (pending.length) {
        if (frames.size >= MAX_OBSERVED_FRAMES) {
          truncated = true
          break
        }
        const { node, parentId: expectedParent } = pending.shift()!
        const entry = cdpFrameTreeNodeSchema.safeParse(node)
        if (!entry.success) {
          unavailable = true
          continue
        }
        const { frame, childFrames } = entry.data
        const { id, loaderId } = frame
        const parentId = frame.parentId ?? expectedParent ?? session.parentFrameId
        const parent = parentId && frames.get(parentId)
        const root = !expectedParent && !session.sessionId
        if (frames.has(id) || (root && (parentId || (documentFrameId && documentFrameId !== id)))
          || (!root && (!parent || parent.sessionId !== (expectedParent ? session.sessionId : session.parentSessionId)))
          || (expectedParent && expectedParent !== parentId)
          || (!expectedParent && session.frameId && (session.frameId !== id || (session.parentFrameId && session.parentFrameId !== parentId)))) {
          unavailable = true
          continue
        }
        frames.set(id, { id, loaderId, parentId, sessionId: session.sessionId })
        for (const child of childFrames ?? []) {
          if (pending.length + frames.size >= MAX_OBSERVED_FRAMES) {
            truncated = true
            break
          }
          pending.push({ node: child, parentId: id })
        }
      }
      if (!dom) {
        unavailable = true
        continue
      }
      for (const document of dom.documents) {
        const frameId = dom.strings[document.frameId]
        const frame = frames.get(frameId)
        if (!frame || frame.sessionId !== session.sessionId || fields.has(frameId)) {
          unavailable = true
          continue
        }
        fields.set(frameId, collectDomFieldEntries({ documents: [document], strings: dom.strings }))
        let count = 0
        for (const tag of document.nodes.nodeName ?? []) {
          if (/^(?:iframe|frame)$/i.test(dom.strings[tag]))
            count++
          else if (/^(?:fencedframe|portal)$/i.test(dom.strings[tag]))
            unavailable = true
        }
        ownerCounts.set(frameId, count)
      }
    }
    for (const { parentId } of frames.values()) {
      if (parentId)
        ownerCounts.set(parentId, (ownerCounts.get(parentId) ?? 0) - 1)
    }
    // A remote owner exists in the parent DOM even when its session could
    // not be attached. Never describe that observation as complete.
    if ([...ownerCounts.values()].some(count => count > 0) || fields.size !== frames.size)
      unavailable = true
    const mainFrameId = frames.keys().next().value
    const privacyUnavailable = unavailable || truncated
    const results = await Promise.allSettled([...frames.values()].map(async ({ id, sessionId }) => {
      if (!fields.has(id))
        throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Frame DOM is unavailable')
      const tree = await this.#connection.session(sessionId).sendCommand('Accessibility.getFullAXTree', { frameId: id })
      const nodes = scopeAccessibilityNodes(cdpAxTreeSchema.parse(tree).nodes, id)
      return nodes.filter(node => node.frameId === id)
    }))
    if (results.some(result => result.status === 'rejected'))
      unavailable = true
    const nodes = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    return {
      revision,
      frames,
      mainFrameId,
      fields,
      unavailable,
      truncated,
      tree: snapshots[0].tree,
      dom: snapshots[0].dom,
      nodes: deduplicateAccessibilityNodes(nodes),
      privacyUnavailable: privacyUnavailable || (frames.size > 1 && unavailable),
      semanticUnavailable: !mainFrameId || results[0]?.status !== 'fulfilled',
    }
  }

  dispose() {
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    this.#children.clear()
    this.#overflow.clear()
  }
}
