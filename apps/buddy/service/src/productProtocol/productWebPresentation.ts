import type { WebResultItem, WebToolPresentation } from '../../../shared/runs/runEventPresentation'
import { redactSensitiveText } from '../../../shared/permissions/approvalReviewPayload'
import { webToolProvider } from '../../../shared/runs/runEventPresentation'
import { webResultGroups, webToolHeading } from '../../../shared/runs/webToolDisplay'
import { boundedToolPreview } from '../events/toolPresentationSupport'

const weakMatches = {
  navigation: 'Most of these results are navigation pages.',
  off_topic: 'These results may not be relevant to the search.',
  repeated: 'Another search returned the same results.',
}

const failures = {
  WEB_PROVIDER_UNAVAILABLE: 'The service is unavailable.',
  WEB_NETWORK_ERROR: 'The network connection failed.',
  WEB_HTTP_ERROR: 'The site returned an error.',
  WEB_RATE_LIMITED: 'Too many requests.',
  WEB_ACCESS_DENIED: 'The site denied access.',
  WEB_CHALLENGE: 'The site requires verification.',
  WEB_URL_BLOCKED: 'Access to this address is blocked.',
  WEB_DOMAIN_MISMATCH: 'No results matched the requested sites.',
  WEB_REFERENCE_EXPIRED: 'The reference has expired.',
  WEB_CURSOR_INVALID_OR_EXPIRED: 'The reading position is invalid or has expired.',
  WEB_SECTION_INVALID: 'The requested section is invalid.',
  WEB_OFFSET_INVALID: 'The reading position is invalid.',
  WEB_PAGE_NOT_FOUND: 'Page not found.',
  WEB_PAGE_SHELL: 'The page loaded without its content.',
  WEB_UNSUPPORTED_CONTENT: 'This content type is not supported.',
  WEB_EMPTY_CONTENT: 'The page has no readable content.',
  WEB_RENDER_REQUIRED: 'The page needs to be rendered before it can be read.',
  WEB_RESPONSE_TOO_LARGE: 'The response was too large.',
  WEB_CACHE_FAILED: 'The page could not be saved for later reading.',
  WEB_INVALID_RESPONSE: 'The response could not be read.',
  WEB_NATIVE_SEARCH_NOT_USED: 'The search did not run.',
  WEB_TIMEOUT: 'The request timed out.',
  WEB_CANCELLED: 'The request was cancelled.',
  WEB_BUSY: 'The service is busy.',
  WEB_QUEUE_TIMEOUT: 'The request timed out while waiting.',
}

function failure({ code, operation }: Pick<WebResultItem, 'code' | 'operation'>) {
  if (!code)
    return operation === 'search' ? 'Search failed.' : 'The page could not be read.'
  if (code === 'WEB_EMPTY_CONTENT' && operation === 'search')
    return 'No search results.'
  return failures[code]
}

function webPreview(blocks: (string | false | null)[], truncated: boolean) {
  const preview = boundedToolPreview(redactSensitiveText([...blocks, truncated && '…'].filter(Boolean).join('\n\n')))
  return { output: preview.output || null, truncated: truncated || preview.truncated }
}

export function mobileWebTarget(presentation: WebToolPresentation) {
  const { target, context } = webToolHeading(presentation)
  return redactSensitiveText([target, context].filter(Boolean).join(' · ')).slice(0, 4096).replace(/[\uD800-\uDBFF]$/, '')
}

export function legacyWebPresentation(presentation: WebToolPresentation): WebToolPresentation {
  const { result, operation, description, output, truncated } = presentation
  const legacy = { card: 'web' as const, operation, target: mobileWebTarget(presentation), provider: webToolProvider(presentation.provider), description, output, truncated }
  if (!result)
    return legacy
  const blocks = webResultGroups(result.items).map((group) => {
    if (group.operation === 'search') {
      const { item } = group
      return [
        result.items.length > 1 && item.query,
        ...item.sources.map(source => `${source.title}\n${source.url}`),
        !item.ok && failure(item),
        item.ok && !item.sources.length && 'No sources to show.',
        item.quality === 'weak' && item.reason && weakMatches[item.reason],
      ].filter(Boolean).join('\n\n')
    }
    const links = new Map<string | null, Set<string>>()
    for (const item of group.items) {
      const notes = links.get(item.url) ?? new Set<string>()
      if (!item.ok)
        notes.add(failure(item))
      if (item.ok && !item.url)
        notes.add('No public link is available for this page.')
      if (item.acquisitionIncomplete)
        notes.add('Only part of the page was available.')
      if (item.anchorFound === false)
        notes.add('The requested section was not found on this page.')
      if (item.found === false)
        notes.add('No matching text was found.')
      links.set(item.url, notes)
    }
    return [
      [group.title, group.host].filter(Boolean).join(' · '),
      ...[...links].flatMap(([url, notes]) => [url, ...notes]),
    ].filter(Boolean).join('\n')
  })
  return { ...legacy, ...webPreview(blocks, truncated) }
}

export function mobileWebDocument(presentation: WebToolPresentation, failed: boolean) {
  if (presentation.result)
    return legacyWebPresentation(presentation).output ?? ''
  const { description, output, truncated } = presentation
  return webPreview([failed && failure(presentation), description, output || mobileWebTarget(presentation)], truncated).output ?? ''
}
