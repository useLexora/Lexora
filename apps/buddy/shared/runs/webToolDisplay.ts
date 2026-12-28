import type { WebResultItem, WebToolPresentation } from './runEventPresentation'
import { isWebSourceUrl, visibleWebFetchLabel, webToolTarget } from './runEventPresentation'

type WebFetchItem = Extract<WebResultItem, { operation: 'fetch' }>
interface WebPageGroup {
  operation: 'fetch'
  title: string
  host: string
  items: WebFetchItem[]
}

type WebResultGroup = WebPageGroup | { operation: 'search', item: Extract<WebResultItem, { operation: 'search' }> }

function webPageKey(href: string) {
  if (!isWebSourceUrl(href))
    return null
  const url = new URL(href)
  url.hash = ''
  return url.href
}

export function webResultGroups(items: readonly WebResultItem[]) {
  const groups: WebResultGroup[] = []
  const pages = new Map<string, WebPageGroup>()
  for (const item of items) {
    if (item.operation === 'search') {
      groups.push({ operation: 'search', item })
      continue
    }
    const key = item.url && webPageKey(item.url)
    const host = key ? new URL(key).hostname : ''
    const title = visibleWebFetchLabel(item.title).trim()
    const label = title === item.url || title === key || title.toLowerCase() === host ? '' : title
    const page = item.ok && key && pages.get(key)
    if (page) {
      page.title ||= label
      page.items.push(item)
      continue
    }
    const group: WebPageGroup = { operation: 'fetch', title: label, host, items: [item] }
    if (item.ok && key)
      pages.set(key, group)
    groups.push(group)
  }
  return groups
}

export function webToolHeading(presentation: WebToolPresentation) {
  const { operation, result } = presentation
  if (!result)
    return { target: webToolTarget(presentation), context: '' }
  if (operation === 'search') {
    const target = webToolTarget(presentation)
    const queries = [...new Set(result.items.flatMap(item => item.operation === 'search' && item.query ? [item.query] : []))]
    const prefix = queries.join(' · ')
    if (prefix && (target === prefix || target.startsWith(`${prefix} · `)))
      return { target: queries.join(', '), context: target.slice(prefix.length + 3) }
    return { target, context: '' }
  }
  const pages = webResultGroups(result.items).filter(group => group.operation === 'fetch')
  const hosts = new Set(pages.filter(page => page.title && page.host).map(page => page.host))
  const target = [...new Set(pages.map(page => page.title || page.host).filter(Boolean))].join(', ')
  const context = [...hosts].filter(host => !pages.some(page => page.host === host && !page.title)).join(', ')
  return { target: target || visibleWebFetchLabel(presentation.target), context }
}
