import type { BrowserPage } from './BrowserPageSession'

export interface BrowserCursorPoint {
  kind: 'click' | 'hover' | 'input' | 'scroll'
  x: number
  y: number
}

const draw = `(point => {
  const previous = globalThis.actionCursor
  if (previous) clearTimeout(previous.timer)
  if (!point) {
    previous?.root.remove()
    delete globalThis.actionCursor
    return
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  let cursor = previous
  if (!cursor?.root.isConnected) {
    const root = document.createElement('div')
    root.setAttribute('aria-hidden', 'true')
    root.inert = true
    root.style.cssText = 'all:initial!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important'
    const shadow = root.attachShadow({ mode: 'closed' })
    const arrow = document.createElement('div')
    arrow.style.cssText = 'position:absolute;width:18px;height:23px;filter:drop-shadow(0 1px 2px #14234180);pointer-events:none'
    const tip = document.createElement('div')
    tip.style.cssText = 'width:100%;height:100%;background:white;clip-path:polygon(0 0,100% 61%,59% 66%,78% 95%,53% 100%,36% 72%,4% 97%)'
    const fill = tip.cloneNode()
    fill.style.background = '#5357e6'
    fill.style.transform = 'scale(.74) translate(-2%, 3%)'
    tip.append(fill)
    arrow.append(tip)
    const pulse = document.createElement('div')
    pulse.style.cssText = 'position:absolute;box-sizing:border-box;width:26px;height:26px;left:-13px;top:-13px;border:2px solid #777bff;border-radius:50%;background:#7378ff40;pointer-events:none'
    shadow.append(pulse, arrow)
    document.documentElement.append(root)
    cursor = globalThis.actionCursor = { root, pulse }
  }
  const { root, pulse } = cursor
  root.style.setProperty('transition', reduced ? 'none' : 'transform 130ms ease-out', 'important')
  root.style.setProperty('transform', 'translate3d(' + point.x + 'px,' + point.y + 'px,0)', 'important')
  pulse.hidden = point.kind === 'hover'
  pulse.style.borderRadius = point.kind === 'input' ? '5px' : '50%'
  pulse.getAnimations().forEach(animation => animation.cancel())
  if (!reduced && !pulse.hidden) {
    const from = point.kind === 'scroll' ? 'translateY(-8px)' : 'scale(.45)'
    pulse.animate([{ transform: from, opacity: 1 }, { transform: 'scale(1.35)', opacity: 0 }], { duration: 460, delay: 100, fill: 'both' })
  }
  cursor.timer = setTimeout(() => root.remove(), 1700)
})`

export class BrowserActionCursor {
  #page?: BrowserPage

  show(page: BrowserPage, point: BrowserCursorPoint) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y))
      return
    this.#page = page
    void page.executeJavaScriptInIsolatedWorld?.(1001, [{ code: `${draw}(${JSON.stringify(point)})` }]).catch(() => {})
  }

  async clear() {
    const page = this.#page
    this.#page = undefined
    if (page && !page.isDestroyed())
      await page.executeJavaScriptInIsolatedWorld?.(1001, [{ code: `${draw}(null)` }]).catch(() => {})
  }
}
