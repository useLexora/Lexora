import type { BrowserDebugger } from './BrowserDebugger'
import { cdpLayoutMetricsSchema } from './browserCdpSchemas'

export interface BrowserCursorPoint {
  kind: 'click' | 'hover' | 'input' | 'scroll'
  x: number
  y: number
}

type Highlight = { element: number } | { cursor: BrowserCursorPoint, pressed: boolean }

export class BrowserPageFeedback {
  readonly #connection: BrowserDebugger
  #current?: Highlight
  #painted?: Highlight
  readonly #waitForPaint: () => Promise<void>
  #needsPaint = false
  #enabled = false
  #pending: Promise<unknown> = Promise.resolve()
  #pulse?: ReturnType<typeof setTimeout>
  #expiry?: ReturnType<typeof setTimeout>

  constructor(connection: BrowserDebugger, waitForPaint: () => Promise<void>) {
    this.#waitForPaint = waitForPaint
    this.#connection = connection
  }

  highlight(element: number) {
    this.#current = { element }
    return this.#queue(() => this.#paint())
  }

  showCursor(cursor: BrowserCursorPoint) {
    if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y))
      return
    clearTimeout(this.#pulse)
    clearTimeout(this.#expiry)
    this.#current = { cursor, pressed: cursor.kind !== 'hover' }
    void this.#queue(() => this.#paint()).catch(() => {})
    if (cursor.kind !== 'hover') {
      this.#pulse = setTimeout(() => {
        if (this.#current && 'cursor' in this.#current && this.#current.cursor === cursor) {
          this.#current = { cursor, pressed: false }
          void this.#queue(() => this.#paint()).catch(() => {})
        }
      }, 240)
    }
    this.#expiry = setTimeout(() => void this.clear('cursor'), 1700)
  }

  async clear(kind?: 'cursor' | 'element') {
    if (kind !== 'element') {
      clearTimeout(this.#pulse)
      clearTimeout(this.#expiry)
    }
    if (kind && (!this.#current || !(kind in this.#current)))
      return
    this.#current = undefined
    await this.#queue(() => this.#paint()).catch(() => {})
  }

  capture<T>(read: () => Promise<T>) {
    // Chromium composites inspector highlights into capturePage. Keep new paints
    // behind the read, including hover updates and cursor timers.
    return this.#queue(async () => {
      await this.#hide()
      try {
        if (this.#needsPaint) {
          await this.#waitForPaint()
          this.#needsPaint = false
        }
        return await read()
      }
      finally {
        await this.#paint().catch(() => {})
      }
    })
  }

  async #hide() {
    if (this.#painted) {
      await this.#connection.sendCommand('Overlay.hideHighlight')
      this.#painted = undefined
      this.#needsPaint = true
    }
  }

  async #paint() {
    const current = this.#current
    if (this.#painted === current)
      return
    if (!current)
      return this.#hide()
    if (!this.#enabled) {
      this.#connection.ensureAttached()
      await this.#connection.sendCommand('DOM.enable')
      await this.#connection.sendCommand('Overlay.enable')
      this.#enabled = true
    }
    if (current !== this.#current)
      return
    if ('element' in current) {
      this.#painted = current
      await this.#connection.sendCommand('Overlay.highlightNode', {
        backendNodeId: current.element,
        highlightConfig: {
          showInfo: true,
          showStyles: false,
          showAccessibilityInfo: false,
          contentColor: { r: 59, g: 130, b: 246, a: 0.08 },
          contentOutlineColor: { r: 59, g: 130, b: 246, a: 1 },
        },
      })
    }
    else {
      const { cssVisualViewport: css, visualViewport } = cdpLayoutMetricsSchema.parse(await this.#connection.sendCommand('Page.getLayoutMetrics'))
      if (current !== this.#current || !css.clientHeight || !visualViewport?.clientHeight)
        return
      // The inspector scales quads by the display scale, while input uses CSS pixels.
      const zoom = css.zoom ?? 1
      const inverseScale = css.clientHeight * zoom / visualViewport.clientHeight
      const x = current.cursor.x * zoom * inverseScale
      const y = current.cursor.y * zoom * inverseScale
      const size = (current.pressed ? 24 : 18) * inverseScale
      const stem = 2 * inverseScale
      const { kind } = current.cursor
      const quad = kind === 'input'
        ? [x - stem, y - size / 2, x + stem, y - size / 2, x + stem, y + size / 2, x - stem, y + size / 2]
        : [x, y, x + size, y + size * 0.66, x + size * 0.48, y + size * 0.72, x + size * 0.1, y + size * 1.18]
      this.#painted = current
      await this.#connection.sendCommand('Overlay.highlightQuad', {
        quad,
        color: { r: 83, g: 87, b: 230, a: current.pressed ? 0.68 : 1 },
        outlineColor: { r: 255, g: 255, b: 255, a: 1 },
      })
    }
  }

  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(operation)
    this.#pending = result.catch(() => {})
    return result
  }
}
