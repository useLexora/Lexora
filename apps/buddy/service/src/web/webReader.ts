import type { WebCapabilityService } from './WebCapabilityService'
import type { WebContentPages } from './WebContentCache'
import type { FetchResult } from './WebDocumentOperation'
import type { WebEvidence } from './WebEvidence'
import type { WebFetchInput } from './webToolInputs'
import { WebError } from '../../../shared/network/webProtocol'
import { runWebBatch } from './webBatch'
import { WEB_PAGE_BYTES } from './WebContentCache'

interface ReaderOptions {
  service: Pick<WebCapabilityService, 'fetch'>
  conversationId: string
  evidence: WebEvidence
  pages?: WebContentPages
}

interface SharedFetch {
  url: string
  first: string
  fragments: string[]
  request?: Promise<FetchResult>
}

function groupTargets(evidence: WebEvidence, targets: string[], byRef: boolean) {
  const groups = new Map<string, SharedFetch>()
  const requests = new Map<string, { url: string, hash: string, group: SharedFetch }>()
  for (const target of targets) {
    const url = byRef ? evidence.resolveSource(target) : target.trim()
    if (!url)
      continue
    const parsed = URL.parse(url)
    const hash = parsed?.hash ?? ''
    if (parsed)
      parsed.hash = ''
    const address = parsed?.href ?? url
    let group = groups.get(address)
    if (!group) {
      group = { url: address, first: target, fragments: [] }
      groups.set(address, group)
    }
    if (hash && !group.fragments.includes(hash))
      group.fragments.push(hash)
    requests.set(target, { url, hash, group })
  }
  return requests
}

function failedReference(ref: string, code: 'WEB_REFERENCE_EXPIRED' | 'WEB_SECTION_INVALID' | 'WEB_OFFSET_INVALID' = 'WEB_REFERENCE_EXPIRED') {
  return { ok: false as const, ref, code, provider: null, attempts: [] }
}

function readDocument(evidence: WebEvidence, ref: string, input: WebFetchInput, pageBytes: number) {
  try {
    const page = evidence.read(ref, input, pageBytes)
    return page ? { ...page, provider: 'local', mode: 'snapshot' as const } : failedReference(ref)
  }
  catch (error) {
    if (error instanceof WebError && (error.code === 'WEB_SECTION_INVALID' || error.code === 'WEB_OFFSET_INVALID'))
      return failedReference(ref, error.code)
    throw error
  }
}

export function readWebTargets(options: ReaderOptions, input: WebFetchInput, targets: string[], signal: AbortSignal | undefined) {
  const { service, evidence, pages, conversationId } = options
  const { cursor, provider } = input
  const byRef = !!(input.ref || input.refs)
  const requests = groupTargets(evidence, cursor || signal?.aborted ? [] : targets, byRef)
  const pageBytes = Math.floor(WEB_PAGE_BYTES / targets.length)
  return runWebBatch(targets, signal, async (target, signal) => {
    if (cursor) {
      if (!pages)
        throw new Error('WEB_CURSOR_INVALID_OR_EXPIRED')
      return { ...pages.read(target, cursor, provider), mode: 'snapshot' as const }
    }
    if (byRef && target.startsWith('doc:'))
      return readDocument(evidence, target, input, pageBytes)
    const request = requests.get(target)
    if (!request)
      return failedReference(target)
    const { group, url, hash } = request
    const sourceRef = byRef ? target : undefined
    group.request ??= service.fetch({
      url: group.url,
      fragments: group.fragments,
      provider,
      conversationId,
      signal,
      sourceRef,
      pages,
      evidence: evidence.writer(),
      pageBytes,
    })
    const fetched = await group.request
    signal.throwIfAborted()
    if (!fetched.ok) {
      if (fetched.code === 'WEB_CANCELLED')
        throw new WebError(fetched.code)
      return { ...fetched, url, ...(sourceRef && { sourceRef }) }
    }
    const { fragmentPages, usage, outline, nextOffset, nextCursor, ...page } = fetched
    const anchor = fragmentPages?.get(hash)
    const window = anchor ?? {
      ...(nextOffset !== undefined && { nextOffset }),
      ...(nextCursor !== undefined && { nextCursor }),
    }
    return {
      ...page,
      ...window,
      ...(hash && { anchorFound: !!anchor, url: `${page.url.split('#', 1)[0]}${hash}` }),
      ...(sourceRef && { sourceRef }),
      ...(target === group.first && { ...(usage && { usage }), ...(outline && { outline }) }),
      contentPath: pages ? null : page.contentPath,
    }
  })
}
