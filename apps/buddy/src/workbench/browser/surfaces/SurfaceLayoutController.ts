import type { SurfaceLayout, SurfaceLayoutLease, SurfaceLayoutOptions } from '@/shared/ui/surfaces/surfaceLayout'

import { hiddenSurfaceGeometry } from '@/shared/ui/surfaces/surfaceLayout'

interface SurfaceEntry {
  element: HTMLElement
  options: SurfaceLayoutOptions
  observed: HTMLElement[]
}

export class SurfaceLayoutController implements SurfaceLayout {
  readonly #entries = new Map<HTMLElement, SurfaceEntry>()
  readonly #observed = new Map<HTMLElement, number>()
  readonly #transitions = new Map<Element, number>()
  #resize: ResizeObserver | null = null
  #mutation: MutationObserver | null = null
  #observationChanged = true
  #queued = false
  #started = false
  #frame = 0
  readonly #documents = new Map<Document, SurfaceLayoutController>()
  readonly #window: Window & typeof globalThis

  constructor(owner: Window & typeof globalThis = window) {
    this.#window = owner
  }

  start(): void {
    if (this.#started)
      return
    this.#started = true
    for (const layout of this.#documents.values()) layout.start()
    const window = this.#window
    const { document } = window
    this.#resize = new window.ResizeObserver(this.invalidate)
    this.#mutation = new window.MutationObserver(this.invalidate)
    for (const element of this.#observed.keys()) this.#resize.observe(element)
    window.addEventListener('resize', this.invalidate)
    document.addEventListener('scroll', this.invalidate, true)
    document.addEventListener('transitionrun', this.#transitionStarted, true)
    document.addEventListener('transitionend', this.#transitionStopped, true)
    document.addEventListener('transitioncancel', this.#transitionStopped, true)
    this.invalidate()
  }

  attach(element: HTMLElement, options: SurfaceLayoutOptions): SurfaceLayoutLease {
    const doc = element.ownerDocument
    if (doc !== this.#window.document && doc.defaultView) {
      let layout = this.#documents.get(doc)
      if (!layout) {
        layout = new SurfaceLayoutController(doc.defaultView)
        this.#documents.set(doc, layout)
        if (this.#started)
          layout.start()
      }
      const lease = layout.attach(element, options)
      return { update: lease.update, dispose: () => {
        lease.dispose()
        if (layout.#entries.size === 0 && this.#documents.get(doc) === layout) {
          layout.dispose()
          this.#documents.delete(doc)
        }
      } }
    }
    if (this.#entries.has(element))
      throw new Error('Surface is already attached')
    const entry: SurfaceEntry = { element, options, observed: [] }
    this.#entries.set(element, entry)
    element.dataset.workbenchSurface = ''
    this.#park(element, options.retainSizeWhenHidden)
    this.#observe(entry)
    this.invalidate()
    return {
      update: (next) => {
        if (this.#entries.get(element) !== entry)
          return
        entry.options = next
        this.#observe(entry)
        if (!next.visible || next.anchor?.ownerDocument !== element.ownerDocument)
          this.#park(element, next.retainSizeWhenHidden)
        this.invalidate()
      },
      dispose: () => {
        if (this.#entries.get(element) !== entry)
          return
        this.#entries.delete(element)
        this.#unobserve(entry)
        this.#park(element, entry.options.retainSizeWhenHidden)
        delete element.dataset.workbenchSurface
        this.invalidate()
      },
    }
  }

  readonly invalidate = (): void => {
    if (!this.#started || this.#queued)
      return
    this.#queued = true
    queueMicrotask(() => {
      this.#queued = false
      if (!this.#started)
        return
      if (this.#observationChanged) {
        this.#mutation?.disconnect()
        for (const element of this.#observed.keys()) this.#mutation?.observe(element, { attributes: true, attributeFilter: ['hidden', 'inert', 'class', 'style'] })
        this.#observationChanged = false
      }
      for (const entry of this.#entries.values()) this.#layout(entry)
      for (const layout of this.#documents.values()) layout.invalidate()
    })
  }

  readonly #transitionStarted = (event: Event): void => {
    const target = this.#layoutTransitionTarget(event)
    if (!target)
      return
    this.#transitions.set(target, (this.#transitions.get(target) ?? 0) + 1)
    this.#follow()
  }

  readonly #transitionStopped = (event: Event): void => {
    const target = this.#layoutTransitionTarget(event)
    if (!target)
      return
    const count = (this.#transitions.get(target) ?? 0) - 1
    if (count > 0)
      this.#transitions.set(target, count)
    else
      this.#transitions.delete(target)
    if (target.parentElement)
      this.#layoutScopes([target.parentElement])
    if (!this.#transitions.size) {
      this.#window.cancelAnimationFrame(this.#frame)
      this.#frame = 0
    }
  }

  #layoutTransitionTarget(event: Event): Element | null {
    const { propertyName, pseudoElement } = event as TransitionEvent
    return !pseudoElement && event.target instanceof this.#window.Element && event.target.getAttribute('data-workbench-layout-transition') === propertyName ? event.target : null
  }

  #follow(): void {
    if (this.#frame || !this.#started)
      return
    this.#frame = this.#window.requestAnimationFrame(() => {
      this.#frame = 0
      const scopes = new Set<Element>()
      for (const element of this.#transitions.keys()) {
        if (!element.isConnected || !element.parentElement)
          this.#transitions.delete(element)
        else
          scopes.add(element.parentElement)
      }
      this.#layoutScopes([...scopes])
      if (this.#transitions.size)
        this.#follow()
    })
  }

  #layoutScopes(scopes: readonly Element[]): void {
    for (const entry of this.#entries.values()) {
      if (entry.options.visible && entry.options.anchor && scopes.some(scope => scope.contains(entry.options.anchor)))
        this.#layout(entry)
    }
  }

  dispose(): void {
    this.#started = false
    for (const layout of this.#documents.values()) layout.dispose()
    this.#documents.clear()
    const window = this.#window
    const { document } = window
    window.removeEventListener('resize', this.invalidate)
    document.removeEventListener('scroll', this.invalidate, true)
    document.removeEventListener('transitionrun', this.#transitionStarted, true)
    document.removeEventListener('transitionend', this.#transitionStopped, true)
    document.removeEventListener('transitioncancel', this.#transitionStopped, true)
    window.cancelAnimationFrame(this.#frame)
    this.#frame = 0
    this.#transitions.clear()
    this.#resize?.disconnect()
    this.#resize = null
    this.#mutation?.disconnect()
    this.#mutation = null
    this.#observationChanged = true
    this.#queued = false
    for (const { element, options } of this.#entries.values()) this.#park(element, options.retainSizeWhenHidden)
    this.#entries.clear()
    this.#observed.clear()
  }

  #observe(entry: SurfaceEntry): void {
    const parents: HTMLElement[] = []
    const anchor = entry.options.anchor
    for (let element = anchor?.ownerDocument === entry.element.ownerDocument ? anchor : null; element; element = element.parentElement) parents.push(element)
    if (parents.length === entry.observed.length && parents.every((element, index) => element === entry.observed[index]))
      return
    this.#unobserve(entry)
    entry.observed = parents
    for (const element of parents) {
      const count = this.#observed.get(element) ?? 0
      this.#observed.set(element, count + 1)
      if (!count) {
        this.#resize?.observe(element)
        this.#observationChanged = true
      }
    }
  }

  #unobserve(entry: SurfaceEntry): void {
    for (const element of entry.observed) {
      const count = this.#observed.get(element) ?? 0
      if (count > 1) {
        this.#observed.set(element, count - 1)
      }
      else {
        this.#observed.delete(element)
        this.#resize?.unobserve(element)
        this.#observationChanged = true
      }
    }
    entry.observed = []
  }

  #park(element: HTMLElement, retainSize = false): void {
    const window = this.#window
    const width = retainSize ? element.style.width || `${window.innerWidth}px` : '1px'
    const height = retainSize ? element.style.height || `${window.innerHeight}px` : '1px'
    Object.assign(element.style, { position: 'fixed', visibility: retainSize ? 'visible' : 'hidden', opacity: retainSize ? '0' : '1', pointerEvents: 'none', left: retainSize ? '0' : '-10000px', top: '0', width, height, clipPath: 'none' })
    element.tabIndex = -1
    element.inert = true
    element.setAttribute('aria-hidden', 'true')
  }

  #layout({ element, options }: SurfaceEntry): void {
    const window = this.#window
    const anchor = options.anchor
    if (!options.visible || !anchor?.isConnected || anchor.ownerDocument !== element.ownerDocument || anchor.closest('[hidden], [inert]') || window.getComputedStyle(anchor).visibility === 'hidden') {
      this.#park(element, options.retainSizeWhenHidden)
      options.onLayout?.(hiddenSurfaceGeometry)
      return
    }
    const bounds = anchor.getBoundingClientRect()
    const clip = { left: Math.max(0, bounds.left), top: Math.max(0, bounds.top), right: Math.min(window.innerWidth, bounds.right), bottom: Math.min(window.innerHeight, bounds.bottom) }
    let layer = 0
    for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
      const style = window.getComputedStyle(parent)
      layer = Math.max(layer, Number.parseInt(style.zIndex, 10) || 0)
      const rect = parent.getBoundingClientRect()
      const scaleX = parent.offsetWidth ? rect.width / parent.offsetWidth : 1
      const scaleY = parent.offsetHeight ? rect.height / parent.offsetHeight : 1
      if (/auto|scroll|hidden|clip/.test(style.overflowX)) {
        const left = rect.left + parent.clientLeft * scaleX
        clip.left = Math.max(clip.left, left)
        clip.right = Math.min(clip.right, left + parent.clientWidth * scaleX)
      }
      if (/auto|scroll|hidden|clip/.test(style.overflowY)) {
        const top = rect.top + parent.clientTop * scaleY
        clip.top = Math.max(clip.top, top)
        clip.bottom = Math.min(clip.bottom, top + parent.clientHeight * scaleY)
      }
    }
    if (clip.right <= clip.left || clip.bottom <= clip.top) {
      this.#park(element, options.retainSizeWhenHidden)
      options.onLayout?.(hiddenSurfaceGeometry)
      return
    }
    Object.assign(element.style, {
      position: 'fixed',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: options.interactive && !options.childrenOnly ? 'auto' : 'none',
      left: `${bounds.left}px`,
      top: `${bounds.top}px`,
      width: `${bounds.width}px`,
      height: `${bounds.height}px`,
      zIndex: String(layer + (options.layer === 'decoration' ? 2 : 1)),
      clipPath: `inset(${clip.top - bounds.top}px ${bounds.right - clip.right}px ${bounds.bottom - clip.bottom}px ${clip.left - bounds.left}px)`,
    })
    options.onLayout?.({
      visible: true,
      bounds: { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height },
      clip: { x: clip.left, y: clip.top, width: clip.right - clip.left, height: clip.bottom - clip.top },
    })
    element.tabIndex = options.interactive && !options.childrenOnly ? 0 : -1
    element.inert = !options.interactive
    if (options.interactive)
      element.removeAttribute('aria-hidden')
    else
      element.setAttribute('aria-hidden', 'true')
  }
}
