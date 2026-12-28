import type { WebResultItem, WebSource, WebToolPresentation } from '../../../shared/runs/runEventPresentation'
import type { CreateBuddyToolPresentationInput } from '../events/toolPresentationSupport'
import { publicWebUrl } from '../../../platform/network/publicWebTransport'
import { webErrorCodeSchema, webSearchWeakReasonSchema } from '../../../shared/network/webProtocol'
import { redactSensitiveText } from '../../../shared/permissions/approvalReviewPayload'
import { isWebSourceUrl, WEB_CARD_LIMITS as limits, webToolCodeSchema, webToolProvider, webToolTarget } from '../../../shared/runs/runEventPresentation'
import { readRecord, readToolDetails } from '../events/toolPresentationSupport'

function label(value: unknown, limit: number) {
  if (typeof value !== 'string')
    return ''
  const text = redactSensitiveText(value).replace(/[\s\p{Cc}\u202A-\u202E\u2066-\u2069]+/gu, ' ').trim()
  return text.length <= limit ? text : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
}

function sourceUrl(value: unknown) {
  if (typeof value !== 'string' || !isWebSourceUrl(value) || redactSensitiveText(value) !== value)
    return null
  try {
    const url = publicWebUrl(value)
    const hash = value.indexOf('#')
    if (hash !== -1)
      url.hash = value.slice(hash)
    return url.href.length <= limits.url ? url : null
  }
  catch {
    return null
  }
}

function searchSources(value: unknown, limit: number) {
  const sources: WebSource[] = []
  const seen = new Set<string>()
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const item = readRecord(candidate)
      const url = sourceUrl(item?.url)
      if (!url || seen.has(url.href))
        continue
      if (sources.length === limit)
        return { sources, truncated: true }
      seen.add(url.href)
      const snippet = label(item?.snippet, limits.snippet)
      sources.push({
        url: url.href,
        title: label(item?.title, limits.title) || label(url.hostname, limits.title),
        ...(snippet && { snippet }),
        ...(item?.cited === true && { cited: true }),
      })
    }
  }
  return { sources, truncated: false }
}

function weakRating(detail: Record<string, unknown>) {
  if (detail.quality !== 'weak')
    return
  const reason = webSearchWeakReasonSchema.safeParse(detail.reason)
  if (reason.success)
    return { quality: 'weak' as const, reason: reason.data }
}

function searchRating(detail: Record<string, unknown>) {
  if (detail.ok)
    return detail.quality === 'strong' ? { quality: 'strong' as const } : weakRating(detail)
  if (detail.quality === 'empty' && (detail.code === 'WEB_EMPTY_CONTENT' || detail.code === 'WEB_DOMAIN_MISMATCH'))
    return { quality: 'empty' as const }
}

function resultFields(detail: Record<string, unknown>, operation: WebToolPresentation['operation']) {
  const provider = webToolProvider(detail.provider)
  const code = webToolCodeSchema.safeParse(detail.code)
  const attempted: NonNullable<WebResultItem['attempted']> = []
  if (Array.isArray(detail.attempts)) {
    for (const raw of detail.attempts.slice(0, limits.attempts)) {
      const attempt = readRecord(raw)
      const name = webToolProvider(attempt?.provider)
      if (!name || name === provider)
        continue
      const rating = operation === 'search' && attempt?.code === null && weakRating(attempt)
      if (rating) {
        attempted.push({ provider: name, code: null, ...rating })
        continue
      }
      const failure = webErrorCodeSchema.safeParse(attempt?.code)
      attempted.push(failure.success ? { provider: name, code: failure.data } : name)
    }
  }
  return {
    ok: detail.ok === true,
    provider,
    ...(code.success && { code: code.data }),
    ...(attempted.length && { attempted }),
  }
}

function fetchPreview(detail: Record<string, unknown>, url: URL | null) {
  if (detail.ok !== true)
    return {}
  const excerpt = url && detail.found !== false ? label(detail.excerpt, limits.excerpt) : ''
  const outline = Array.isArray(detail.outline) ? detail.outline.slice(0, limits.sections) : []
  const sectionCount = outline.filter((entry) => {
    const section = readRecord(entry)
    return typeof section?.section === 'number' && Number.isSafeInteger(section.section) && section.section > 0
      && typeof section.title === 'string' && section.title.trim()
  }).length
  return {
    ...(excerpt && { excerpt }),
    ...(typeof detail.found === 'boolean' && { found: detail.found }),
    ...(typeof detail.anchorFound === 'boolean' && { anchorFound: detail.anchorFound }),
    ...(sectionCount && { sectionCount }),
  }
}

function inputTargets(operation: WebToolPresentation['operation'], args: Record<string, unknown> | null) {
  if (operation === 'search') {
    const queries = Array.isArray(args?.queries) ? args.queries : [args?.query]
    return queries.slice(0, limits.items).map(query => label(query, 2048))
  }
  const urls = Array.isArray(args?.urls) ? args.urls : [args?.url]
  return urls.slice(0, limits.items).map(value => sourceUrl(value)?.hostname ?? '')
}

export function createWebToolPresentation(input: CreateBuddyToolPresentationInput): WebToolPresentation | null {
  if (input.toolName !== 'lexora_web_search' && input.toolName !== 'lexora_web_fetch')
    return null
  const operation = input.toolName === 'lexora_web_search' ? 'search' : 'fetch'
  const args = readRecord(input.arguments)
  const targets = inputTargets(operation, args)
  const domains = operation === 'search' && Array.isArray(args?.domains) ? args.domains.slice(0, 8).map(domain => label(domain, 253)) : []
  const details = readToolDetails(input.result)
  const base: Omit<WebToolPresentation, 'output' | 'truncated'> = {
    card: 'web',
    operation,
    target: label([...new Set([...targets, ...domains].filter(Boolean))].join(' · '), 4096),
    provider: webToolProvider(details?.provider ?? (input.result ? null : args?.provider)),
    description: label(args?.description, 4096) || null,
  }
  if (!details || typeof details.ok !== 'boolean')
    return { ...base, output: null, truncated: false }

  const results = Array.isArray(details.results) && details.results.length ? details.results : [details]
  const items: WebResultItem[] = []
  let truncated = results.length > limits.items
  const sourceLimit = Math.floor(limits.sources / Math.min(results.length, limits.items))
  for (const [index, value] of results.slice(0, limits.items).entries()) {
    const detail = readRecord(value)
    if (!detail || typeof detail.ok !== 'boolean')
      continue
    const fields = resultFields(detail, operation)
    if (operation === 'search') {
      const projected = searchSources(fields.ok ? detail.sources : null, sourceLimit)
      const sourcesTruncated = projected.truncated || detail.citationsTruncated === true
      truncated ||= sourcesTruncated
      items.push({
        ...fields,
        operation,
        query: label(detail.query ?? targets[index], limits.query),
        ...searchRating(detail),
        sources: projected.sources,
        ...(sourcesTruncated && { sourcesTruncated: true as const }),
      })
    }
    else {
      const url = sourceUrl(detail.url)
      const mode = detail.mode
      items.push({
        ...fields,
        operation,
        url: url?.href ?? null,
        title: url ? label(detail.title, limits.title) || label(url.hostname, limits.title) : label(targets[index], limits.title),
        mode: mode === 'http' || mode === 'render' || mode === 'remote' || mode === 'snapshot' ? mode : null,
        outputTruncated: detail.outputTruncated === true,
        acquisitionIncomplete: detail.acquisitionIncomplete === true,
        ...fetchPreview(detail, url),
      })
    }
  }
  const presentation: WebToolPresentation = {
    ...base,
    output: null,
    truncated,
    ...(items.length && { result: { partial: details.partial === true, items } }),
  }
  return { ...presentation, target: webToolTarget(presentation) }
}
