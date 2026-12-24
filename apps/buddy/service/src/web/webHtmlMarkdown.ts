import type { parseHTML } from 'linkedom'
import { randomUUID } from 'node:crypto'
import TurndownService from 'turndown'

type HtmlDocument = ReturnType<typeof parseHTML>['document']
type HtmlElement = HtmlDocument['body']['children'][number]

const HEADINGS = 'h1, h2, h3, h4, h5, h6'

interface HtmlAnchors {
  attribute: string
  fragments: string[][]
  html: string
}

function fragmentName(hash: string) {
  if (!hash.startsWith('#') || hash.length < 2 || hash.length > 4096)
    return
  try {
    return decodeURIComponent(hash.slice(1))
  }
  catch { return undefined }
}

function remember(matches: Map<string, HtmlElement | null>, name: string, element: HtmlElement) {
  if (!matches.has(name))
    matches.set(name, element)
  else if (matches.get(name) !== element)
    matches.set(name, null)
}

function nextContent(node: HtmlElement['nextSibling']) {
  while (node && (node.nodeType === 8 || (node.nodeType === 3 && !node.textContent?.trim())))
    node = node.nextSibling
  return node
}

function anchorStart(element: HtmlElement) {
  if (element.localName === 'section') {
    const first = element.firstElementChild
    if (first?.matches(HEADINGS) && first === nextContent(element.firstChild) && first.textContent?.trim())
      return first
  }
  if (element.textContent?.trim())
    return element
  if (element.localName !== 'a')
    return
  const heading = element.closest(HEADINGS)
  if (heading?.textContent?.trim() && nextContent(heading.firstChild) === element)
    return heading
  const next = nextContent(element.nextSibling)
  if (next?.nodeType === 3)
    return element
  if (next?.nodeType === 1 && next.textContent?.trim())
    return next as HtmlElement
}

function findTargets(root: HtmlElement, url: string, names: Set<string>) {
  const targets = new Map<string, HtmlElement | null>()
  const selfLinks = new Map<string, HtmlElement | null>()
  const page = new URL(url).href.split('#')[0]
  for (const node of root.querySelectorAll('[id], a[name], a.selfRef, a.self-link')) {
    if (names.has(node.id))
      remember(targets, node.id, node)
    if (node.localName !== 'a')
      continue
    const name = node.getAttribute('name')
    if (name && names.has(name))
      remember(targets, name, node)
    if (!node.classList.contains('selfRef') && !node.classList.contains('self-link'))
      continue
    const href = node.getAttribute('href') ?? ''
    const split = href.indexOf('#')
    const linked = split >= 0 && href.slice(0, split) === page && fragmentName(href.slice(split))
    const heading = linked && names.has(linked) && node.closest(HEADINGS)
    if (linked && heading)
      remember(selfLinks, linked, heading)
  }
  for (const [name, heading] of selfLinks) {
    if (!targets.has(name))
      targets.set(name, heading)
  }
  return targets
}

export function prepareHtmlAnchors(document: HtmlDocument, url: string, fragments?: readonly string[]): HtmlAnchors | undefined {
  if (!fragments?.length)
    return
  const requested = new Map<string, string>()
  for (const hash of fragments.slice(0, 4)) {
    const name = fragmentName(hash)
    if (name)
      requested.set(hash, name)
  }
  if (!requested.size)
    return
  const main = document.querySelector('main, [role="main"]') ?? document.querySelector('article')
  const body = document.body
  const targets = findTargets(body, url, new Set(requested.values()))
  const groups = new Map<HtmlElement, string[]>()
  for (const [hash, name] of requested) {
    const target = targets.get(name)
    const start = target && anchorStart(target)
    if (start && !start.closest('aside, [role="navigation"], [role="doc-toc"], #toc, .toc'))
      groups.set(start, [...(groups.get(start) ?? []), hash])
  }
  if (!groups.size)
    return
  const attribute = `data-${randomUUID()}`
  const nodes = [...groups.keys()]
  nodes.forEach((node, index) => node.setAttribute(attribute, String(index)))
  const root = main && nodes.every(node => main.contains(node)) ? main : body
  return { attribute, fragments: [...groups.values()], html: root.outerHTML }
}

function markdownService(attribute?: string) {
  const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' })
  markdown.addRule('table', {
    filter: 'table',
    replacement: (_content, node) => {
      const elements = Array.from<HtmlElement>(node.querySelectorAll('tr'))
      const rows = elements.map(row => Array.from<HtmlElement>(row.querySelectorAll('th, td'))
        .map(cell => (cell.textContent ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()))
      if (!rows.length)
        return ''
      const width = rows.reduce((max, row) => Math.max(max, row.length), 0)
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`
      const lines = rows.map((cells, index) => {
        const id = attribute && elements[index]!.getAttribute(attribute)
        return id ? attribute + id + line(cells) : line(cells)
      })
      lines.splice(1, 0, line(Array.from<string>({ length: width }).fill('---')))
      return `\n\n${lines.join('\n')}\n\n`
    },
  })
  return markdown
}

export function htmlMarkdown(source: string | HtmlAnchors) {
  const markdown = markdownService()
  if (typeof source === 'string')
    return { content: markdown.turndown(source).trim() }
  const { attribute, fragments, html } = source
  const content = markdown.turndown(html.replaceAll(new RegExp(` ${attribute}="[0-3]"`, 'g'), '')).trim()
  const traced = markdownService(attribute).addRule('anchor', {
    filter: node => node.hasAttribute(attribute),
    replacement(text, node, options) {
      const marker = attribute + node.getAttribute(attribute)
      const value = markdown.rules.forNode(node).replacement!(text, node, options)
      if (node.closest('th, td, pre'))
        node.insertBefore(node.ownerDocument.createTextNode(marker), node.firstChild)
      return !value && node.localName === 'a' ? marker : value.replace(/\S/, first => marker + first)
    },
  })
  const starts = new Map<string, number>()
  let removed = 0
  const unmarked = traced.turndown(html).replaceAll(new RegExp(`${attribute}([0-3])`, 'g'), (marker, index: string, offset: number) => {
    for (const hash of fragments[Number(index)]!)
      starts.set(hash, starts.has(hash) ? -1 : offset - removed)
    removed += marker.length
    return ''
  })
  if (unmarked.trim() !== content)
    return { content }
  const leading = unmarked.length - unmarked.trimStart().length
  const anchorOffsets = new Map<string, number>()
  for (const [hash, offset] of starts) {
    if (offset < 0)
      continue
    let start = Math.max(0, offset - leading)
    while (start < content.length && /\s/.test(content[start]!))
      start++
    if (start < content.length)
      anchorOffsets.set(hash, start)
  }
  return { content, anchorOffsets }
}
