import { BROWSER_INSPECTED_STYLES, BROWSER_VALIDITY_ISSUES } from '../../../shared/browser/reading'
import { SENSITIVE_FIELD_PATTERN } from './browserPrivacy'

export const BROWSER_INSPECTION_FUNCTION = String.raw`function (mode, selector, since) {
  const doc = this.nodeType === 9 ? this : this.ownerDocument
  const view = doc.defaultView
  const perf = view.performance
  const items = []
  let sourceTruncated = false
  function bounded(value, length) {
    if (value.length > length) sourceTruncated = true
    return value.slice(0, length)
  }
  if (mode === 'performance') {
    const nav = perf.getEntriesByType('navigation')[0]
    const paints = perf.getEntriesByType('paint')
    const item = { kind: mode, timestamp: Date.now(), timeOrigin: perf.timeOrigin, readyState: doc.readyState }
    if (nav) {
      if (nav.responseStart) item.ttfbMs = nav.responseStart
      if (nav.responseEnd) item.responseEndMs = nav.responseEnd
      if (nav.domInteractive) item.domInteractiveMs = nav.domInteractive
      if (nav.domContentLoadedEventEnd) item.domContentLoadedMs = nav.domContentLoadedEventEnd
      if (nav.loadEventEnd) item.loadMs = nav.loadEventEnd
    }
    for (const paint of paints) {
      if (paint.name === 'first-paint') item.firstPaintMs = paint.startTime
      if (paint.name === 'first-contentful-paint') item.firstContentfulPaintMs = paint.startTime
    }
    items.push(item)
  } else if (mode === 'resources') {
    const entries = perf.getEntriesByType('resource')
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (perf.timeOrigin + entry.startTime < since) break
      if (entries.length - i > 200) { sourceTruncated = true; break }
      if (!/^https?:/i.test(entry.name)) continue
      const url = URL.parse(entry.name)
      if (!url) continue
      const item = {
        kind: mode, url: bounded(url.origin + url.pathname, 1024), initiatorType: bounded(entry.initiatorType, 32),
        startMs: entry.startTime, durationMs: entry.duration, transferBytes: entry.transferSize,
        encodedBytes: entry.encodedBodySize, decodedBytes: entry.decodedBodySize,
      }
      if (entry.responseStart >= entry.startTime && entry.responseStart > 0) item.ttfbMs = entry.responseStart - entry.startTime
      items.push(item)
    }
  } else {
    let root = this.nodeType === 9 ? doc.body : this
    if (selector) {
      try { root = this.querySelector(selector) }
      catch { return { error: 'invalid-selector' } }
    }
    if (!root || !root.isConnected || root.nodeType !== 1) return { error: 'missing-region' }
    if (mode === 'form') {
      const sensitive = ${SENSITIVE_FIELD_PATTERN}
      const forms = new Map()
      function protectedControl(field) {
        if (field.type === 'password' || field.type === 'file' || /\b(?:cc-|transaction-|one-time-code|current-password|new-password)/i.test(field.autocomplete)) return true
        const metadata = [field.name, field.id, field.placeholder, field.getAttribute('aria-label'), field.getAttribute('label')]
        const ids = [field.getAttribute('aria-labelledby'), field.getAttribute('aria-describedby')].join(' ').trim().split(/\s+/)
        if (ids.length > 16 || field.labels?.length > 16) return true
        for (const id of ids) if (id) metadata.push(doc.getElementById(id)?.textContent)
        for (const label of field.labels || []) metadata.push(label.textContent)
        if (metadata.some(text => text?.length > 1024)) return true
        const label = metadata.join(' ').normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
        return sensitive.test(label) || /\b(?:pin|secret|passcode|payment)\b|交易密码/i.test(label)
      }
      function inspect(field) {
        const form = field.form
        if (form && !forms.has(form)) forms.set(form, forms.size)
        const item = {
          kind: mode, tag: field.localName, type: field.type, index: items.length,
          visible: !field.closest('[hidden],[aria-hidden="true"]') && field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          disabled: field.matches(':disabled') || !!field.closest('[inert],[aria-disabled="true"]'),
          readOnly: !!field.readOnly || field.matches('[aria-readonly="true"]'), required: !!field.required,
          noValidate: !!form && (view.Element.prototype.hasAttribute.call(form, 'novalidate') ||
            (field.type === 'submit' || field.type === 'image') && field.formNoValidate),
          willValidate: field.willValidate, protected: protectedControl(field),
        }
        if (form) item.formIndex = forms.get(form)
        if (!item.protected) {
          const aria = field.getAttribute('aria-invalid')
          if (aria) item.ariaInvalid = aria.toLowerCase() !== 'false'
          if (item.willValidate) {
            const validity = field.validity
            item.valid = validity.valid
            item.issues = ${JSON.stringify(BROWSER_VALIDITY_ISSUES)}.filter(issue => validity[issue])
          }
        }
        items.push(item)
      }
      const walker = doc.createTreeWalker(root, 1)
      let visited = 0
      for (let node = root; node; node = walker.nextNode()) {
        if (++visited > 20000) { sourceTruncated = true; break }
        if (!(node instanceof view.HTMLInputElement || node instanceof view.HTMLTextAreaElement ||
          node instanceof view.HTMLSelectElement || node instanceof view.HTMLButtonElement) || node.type === 'hidden') continue
        if (items.length === 200) { sourceTruncated = true; break }
        inspect(node)
      }
    } else if (mode === 'css') {
      const style = view.getComputedStyle(root)
      const computed = {}
      for (const key of ${JSON.stringify(BROWSER_INSPECTED_STYLES)}) computed[key] = bounded(style[key], 128)
      items.push({ kind: mode, tag: bounded(root.localName, 64), computed })
    } else {
      function inspect(node, depth) {
        const { x, y, width, height } = node.getBoundingClientRect()
        const item = {
          kind: mode, tag: bounded(node.localName, 64), depth, childCount: node.childElementCount,
          rect: { x, y, width, height }, clientWidth: node.clientWidth, clientHeight: node.clientHeight,
          inViewport: width > 0 && height > 0 && x + width > 0 && y + height > 0 && x < view.innerWidth && y < view.innerHeight,
        }
        if (!node.closest('input,textarea,select,[contenteditable],[role="textbox"],[role="searchbox"],[role="combobox"]')) {
          item.scrollWidth = node.scrollWidth
          item.scrollHeight = node.scrollHeight
        }
        items.push(item)
      }
      inspect(root, 0)
      for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
        if (items.length === 200) { sourceTruncated = true; break }
        inspect(child, 1)
      }
    }
  }
  return { items, sourceTruncated }
}`
