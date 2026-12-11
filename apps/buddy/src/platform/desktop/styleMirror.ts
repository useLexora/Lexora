type Sheet = HTMLStyleElement | HTMLLinkElement
interface Target {
  shell: HTMLElement
  end: Comment
  copies: Map<Sheet, HTMLElement>
}

const selector = 'style,link[rel="stylesheet"]'
const themeKeys = ['style', 'lang', 'dir', 'class', 'data-buddy-theme', 'data-buddy-theme-id']
const mirrors = new WeakMap<Document, ReturnType<typeof createMirror>>()

function readContent(sheet: Sheet) {
  if (sheet.localName === 'style')
    return sheet.textContent
  return sheet.hasAttribute('href') ? (sheet as HTMLLinkElement).href : null
}

function setAttribute(element: Element, key: string, value: string | null) {
  if (value === null)
    element.removeAttribute(key)
  else element.setAttribute(key, value)
}

function writeContent(copy: HTMLElement, value: string | null) {
  if (copy.localName === 'style')
    copy.textContent = value
  else setAttribute(copy, 'href', value)
}

function snapshot(sheet: Sheet) {
  return { content: readContent(sheet), media: sheet.getAttribute('media') }
}

function applyTheme(target: Target, key: string, value: string | null) {
  setAttribute(target.shell.ownerDocument.documentElement, key, value)
  if (key === 'data-buddy-theme')
    target.shell.classList.toggle('is-dark', value === 'dark')
}

function createMirror(source: Document) {
  const { head, documentElement } = source
  const targets = new Set<Target>()
  let order = Array.from(head.querySelectorAll<Sheet>(selector))
  const sheets = new Map(order.map(sheet => [sheet, snapshot(sheet)]))
  const theme = new Map(themeKeys.map(key => [key, documentElement.getAttribute(key)]))

  function place(target: Target, sheet: Sheet, before?: Sheet) {
    const doc = target.shell.ownerDocument
    let copy = target.copies.get(sheet)
    if (!copy) {
      copy = doc.createElement(sheet.localName)
      const { content, media } = sheets.get(sheet)!
      if (sheet.localName === 'link')
        copy.setAttribute('rel', 'stylesheet')
      writeContent(copy, content)
      if (media !== null)
        copy.setAttribute('media', media)
      target.copies.set(sheet, copy)
    }
    const next = before ? target.copies.get(before)! : target.end
    if (copy.nextSibling !== next)
      doc.head.insertBefore(copy, next)
  }

  function changedSheets(records: MutationRecord[]) {
    const structure = new Set<Sheet>()
    const content = new Set<Sheet>()
    const media = new Set<Sheet>()
    const themeChanges = new Set<string>()
    let baseChanged = false
    function collect(element: Element) {
      if (element.localName === 'base')
        baseChanged = true
      else if (element.localName === 'style' || element.localName === 'link')
        structure.add(element as Sheet)
    }
    function collectTree(node: Node) {
      if (node.nodeType !== Node.ELEMENT_NODE)
        return
      const element = node as Element
      collect(element)
      if (element.firstElementChild)
        element.querySelectorAll('style,link,base').forEach(collect)
    }
    for (const record of records) {
      if (record.target === documentElement) {
        themeChanges.add(record.attributeName!)
      }
      else if (record.type === 'attributes') {
        const sheet = record.target as Sheet
        if (sheet.localName === 'base' && record.attributeName === 'href')
          baseChanged = true
        else if (sheet.localName === 'link' && record.attributeName === 'rel')
          structure.add(sheet)
        else if (sheet.localName === 'link' && record.attributeName === 'href')
          content.add(sheet)
        else if (record.attributeName === 'media')
          media.add(sheet)
      }
      else {
        const parent = record.type === 'childList' ? record.target as Element : record.target.parentElement
        const style = parent?.closest('style')
        if (style)
          content.add(style)
        record.removedNodes.forEach(collectTree)
        record.addedNodes.forEach(collectTree)
      }
    }
    if (baseChanged) {
      for (const sheet of sheets.keys()) {
        if (sheet.localName === 'link')
          content.add(sheet)
      }
    }
    return { structure, content, media, themeChanges }
  }

  function flush(records: MutationRecord[]) {
    const { structure, content, media, themeChanges } = changedSheets(records)
    let orderChanged = false
    for (const sheet of structure) {
      const present = head.contains(sheet) && sheet.matches(selector)
      if (sheets.has(sheet)) {
        orderChanged = true
        if (!present) {
          sheets.delete(sheet)
          for (const target of targets) {
            target.copies.get(sheet)!.remove()
            target.copies.delete(sheet)
          }
        }
      }
      else if (present) {
        sheets.set(sheet, snapshot(sheet))
        content.delete(sheet)
        media.delete(sheet)
      }
    }
    // Binary search only stable entries; moved nodes may already be in any DOM order.
    if (orderChanged)
      order = order.filter(sheet => !structure.has(sheet))
    for (const sheet of structure) {
      if (!sheets.has(sheet))
        continue
      let lo = 0
      let hi = order.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (order[mid].compareDocumentPosition(sheet) & Node.DOCUMENT_POSITION_FOLLOWING)
          lo = mid + 1
        else hi = mid
      }
      for (const target of targets) place(target, sheet, order[lo])
      order.splice(lo, 0, sheet)
    }
    for (const sheet of content) {
      const state = sheets.get(sheet)
      if (!state)
        continue
      const value = readContent(sheet)
      if (value === state.content)
        continue
      state.content = value
      for (const { copies } of targets) writeContent(copies.get(sheet)!, value)
    }
    for (const sheet of media) {
      const state = sheets.get(sheet)
      if (!state)
        continue
      const value = sheet.getAttribute('media')
      if (value === state.media)
        continue
      state.media = value
      for (const { copies } of targets) setAttribute(copies.get(sheet)!, 'media', value)
    }
    for (const key of themeChanges) {
      const value = documentElement.getAttribute(key)
      if (value === theme.get(key))
        continue
      theme.set(key, value)
      for (const target of targets) applyTheme(target, key, value)
    }
  }

  const observer = new MutationObserver(flush)
  observer.observe(head, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'rel', 'media'] })
  observer.observe(documentElement, { attributes: true, attributeFilter: themeKeys })
  return (shell: HTMLElement) => {
    const pending = observer.takeRecords()
    if (pending.length)
      flush(pending)
    const doc = shell.ownerDocument
    const target: Target = { shell, copies: new Map(), end: doc.head.appendChild(doc.createComment('styles')) }
    for (const sheet of order) place(target, sheet)
    for (const [key, value] of theme) applyTheme(target, key, value)
    targets.add(target)
    return () => {
      if (targets.delete(target) && !targets.size) {
        observer.disconnect()
        mirrors.delete(source)
      }
    }
  }
}

export function mirrorContentWindow(source: Document, shell: HTMLElement) {
  let attach = mirrors.get(source)
  if (!attach) {
    attach = createMirror(source)
    mirrors.set(source, attach)
  }
  return attach(shell)
}
