import type { DesktopUpdateCheckResult } from '../shared/desktopApi'
import type { DesktopUpdateChannel, DesktopUpdateCheckFailure } from '../shared/desktopUpdates'
import { readResponseBytes } from '../../platform/network/publicWebTransport'
import { WebError } from '../../shared/network/webProtocol'
import { compareDesktopVersions, desktopUpdateResultSchema, desktopVersionSchema, isDesktopBetaVersion, isDesktopVersionAllowed } from '../shared/desktopUpdates'
import { isLexoraReleaseUrl, RELEASES_API_URL, REPOSITORY_URL } from '../shared/productLinks'

export interface CheckForDesktopUpdateOptions {
  currentVersion: string
  channel?: DesktopUpdateChannel
  signal?: AbortSignal
  fetchRelease?: (url: string, init?: RequestInit) => Promise<Response>
  onRelease?: (release: GithubRelease, version: string, base?: GithubRelease) => void
}

export interface GithubRelease {
  draft: boolean
  html_url: string
  prerelease: boolean
  tag_name: string
  body?: string
  assets?: unknown
}

const RELEASE_TAG_PREFIX = 'v'
const MAX_RETRY_DELAY = 24 * 60 * 60 * 1000

export class DesktopUpdateCheckError extends Error {
  readonly code = 'UPDATE_CHECK_FAILED'
  readonly failure: DesktopUpdateCheckFailure

  constructor(failure: DesktopUpdateCheckFailure = { kind: 'unknown' }) {
    super('Lexora Buddy update check failed')
    this.name = 'DesktopUpdateCheckError'
    this.failure = failure
  }
}

function httpDate(value: string | null): number | undefined {
  if (!value)
    return
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toUTCString() === value ? timestamp : undefined
}

function httpFailure({ headers, status }: Response): DesktopUpdateCheckFailure {
  if (status !== 429 && status !== 403)
    return { kind: 'service' }

  const now = Date.now()
  const serverNow = httpDate(headers.get('date')) ?? now
  const retryTime = (delay: number) => delay > 0 && delay <= MAX_RETRY_DELAY ? now + delay : undefined
  const after = headers.get('retry-after') ?? ''
  const retryAfter = retryTime(/^\d+$/.test(after) ? Number(after) * 1000 : (httpDate(after) ?? Number.NaN) - serverNow)
  if (status === 403 && headers.get('x-ratelimit-remaining') !== '0' && retryAfter === undefined)
    return { kind: 'service' }

  const reset = headers.get('x-ratelimit-reset') ?? ''
  const retryAt = retryAfter ?? (/^\d+$/.test(reset) ? retryTime(Number(reset) * 1000 - serverNow) : undefined)
  return retryAt === undefined ? { kind: 'rate-limit' } : { kind: 'rate-limit', retryAt }
}

function transportError(error: unknown): DesktopUpdateCheckError {
  if (error instanceof WebError && error.code === 'WEB_RESPONSE_TOO_LARGE')
    return new DesktopUpdateCheckError({ kind: 'invalid-response' })
  if (error instanceof Error) {
    const code = 'code' in error ? error.code : undefined
    if (error.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'WEB_TIMEOUT'
      || error.message === 'net::ERR_TIMED_OUT' || error.message === 'net::ERR_CONNECTION_TIMED_OUT') {
      return new DesktopUpdateCheckError({ kind: 'timeout' })
    }
  }
  return new DesktopUpdateCheckError({ kind: 'network' })
}

export async function checkForDesktopUpdate(
  options: CheckForDesktopUpdateOptions,
): Promise<DesktopUpdateCheckResult> {
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  try {
    const releases: unknown[] = []
    let remainingBytes = 4 * 1024 * 1024
    for (let page = 1; ; page++) {
      signal.throwIfAborted()
      const url = page === 1 ? RELEASES_API_URL : `${RELEASES_API_URL}&page=${page}`
      const { body, hasNext } = await fetchReleasePage(options.fetchRelease ?? fetch, url, signal, remainingBytes)
      remainingBytes -= body.byteLength
      const batch: unknown = JSON.parse(new TextDecoder().decode(body))
      if (!Array.isArray(batch))
        throw new Error('GitHub release response is invalid')
      releases.push(...batch)
      if (!hasNext)
        break
      if (page >= 10)
        throw new Error('GitHub release listing is incomplete')
    }
    signal.throwIfAborted()
    const release = parseLatestBuddyRelease(releases, options.channel ?? 'stable')
    const current = desktopVersionSchema.parse(options.currentVersion)
    const result = desktopUpdateResultSchema.parse({
      currentVersion: current,
      latestVersion: release.version,
      releaseUrl: release.metadata.html_url,
      releaseNotes: typeof release.metadata.body === 'string' ? release.metadata.body.trim() : '',
      status: compareDesktopVersions(release.version, current) > 0
        ? 'update_available'
        : 'up_to_date',
    })
    try {
      options.onRelease?.(release.metadata, release.version, release.previous?.version === current ? release.previous.metadata : undefined)
    }
    catch {
      throw new DesktopUpdateCheckError()
    }
    return result
  }
  catch (error) {
    if (signal.aborted)
      throw new DesktopUpdateCheckError({ kind: signal.reason?.name === 'TimeoutError' ? 'timeout' : 'unknown' })
    if (error instanceof DesktopUpdateCheckError)
      throw error
    throw new DesktopUpdateCheckError({ kind: 'invalid-response' })
  }
}

const MAX_RELEASE_REDIRECTS = 2

// Chromium keeps a 301 without an expiry in its disk cache forever, and the host request layer does not follow
// redirects, so one stale 301 would fail every later check. Always revalidate and follow permanent redirects on the API origin.
async function fetchReleasePage(fetchRelease: NonNullable<CheckForDesktopUpdateOptions['fetchRelease']>, pageUrl: string, signal: AbortSignal, remainingBytes: number) {
  const origin = new URL(RELEASES_API_URL).origin
  let url = pageUrl
  for (let redirects = 0; redirects <= MAX_RELEASE_REDIRECTS; redirects++) {
    let response: Response
    try {
      response = await fetchRelease(url, {
        signal,
        redirect: 'manual',
        headers: {
          'accept': 'application/vnd.github+json',
          'cache-control': 'no-cache',
          'user-agent': 'Lexora-Buddy',
        },
      })
      if (response.ok) {
        const body = await readResponseBytes(response, remainingBytes, signal)
        return { body, hasNext: /<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? '') }
      }
    }
    catch (error) {
      throw transportError(error)
    }
    void response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!location || (response.status !== 301 && response.status !== 308))
      throw new DesktopUpdateCheckError(httpFailure(response))
    const target = new URL(location, url)
    if (target.origin !== origin || target.username || target.password)
      throw new Error('GitHub release request was redirected off the API origin')
    url = target.href
  }
  throw new Error('GitHub release request was redirected too many times')
}

function parseLatestBuddyRelease(value: unknown, channel: DesktopUpdateChannel): {
  metadata: GithubRelease
  version: string
  previous?: { metadata: GithubRelease, version: string }
} {
  if (!Array.isArray(value))
    throw new Error('GitHub release response is invalid')

  const releases = value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate))
      return []
    const release = candidate as Partial<GithubRelease>
    if (
      release.draft !== false
      || typeof release.prerelease !== 'boolean'
      || typeof release.tag_name !== 'string'
      || !release.tag_name.startsWith(RELEASE_TAG_PREFIX)
      || typeof release.html_url !== 'string'
      || !isLexoraReleaseUrl(release.html_url)
    ) {
      return []
    }

    try {
      const version = desktopVersionSchema.parse(release.tag_name.slice(RELEASE_TAG_PREFIX.length))
      if (!isDesktopVersionAllowed(version, channel) || release.prerelease !== isDesktopBetaVersion(version)
        || release.html_url !== `${REPOSITORY_URL}/releases/tag/v${version}`) {
        return []
      }
      return [{ metadata: release as GithubRelease, version }]
    }
    catch {
      return []
    }
  })
  if (releases.length === 0)
    throw new Error('GitHub release response is invalid')

  releases.sort((a, b) => compareDesktopVersions(b.version, a.version))
  return { ...releases[0]!, previous: releases[1] }
}
