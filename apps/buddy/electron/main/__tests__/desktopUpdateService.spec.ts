import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareDesktopVersions, desktopVersionSchema } from '../../shared/desktopUpdates'
import { RELEASES_API_URL } from '../../shared/productLinks'
import { checkForDesktopUpdate, DesktopUpdateCheckError } from '../desktopUpdateService'

function release(version: string, fields = {}) {
  return { draft: false, prerelease: version.includes('-beta.'), tag_name: `v${version}`, html_url: `https://github.com/useLexora/Lexora/releases/tag/v${version}`, ...fields }
}

describe('checkForDesktopUpdate', () => {
  it('accepts only stable and numbered Beta versions and compares Beta identifiers numerically', () => {
    const versions = ['1.2.0', '1.2.0-beta.10', '1.2.0-beta.2', '1.1.9']
    expect(versions.sort(compareDesktopVersions)).toEqual(['1.1.9', '1.2.0-beta.2', '1.2.0-beta.10', '1.2.0'])
    for (const version of ['1.2.0-beta', '1.2.0-beta.0', '1.2.0-beta.01', '01.2.0', '1.2.0-alpha.1', '1.2.0+build', '1.2.0\n', '1.2.0-beta.1\r\n'])
      expect(desktopVersionSchema.safeParse(version).success).toBe(false)
  })

  it.each([
    { channel: 'stable' as const, expected: '1.10.0', notes: 'x'.repeat(20_000) },
    { channel: 'beta' as const, expected: '2.0.0-beta.10', notes: '' },
  ])('selects the highest trusted version for $channel and preserves complete release notes', async ({ channel, expected, notes }) => {
    const result = await checkForDesktopUpdate({
      currentVersion: '1.0.0',
      channel,
      fetchRelease: async () => new Response(JSON.stringify([
        release('2.0.0-beta.2'),
        release('1.9.0'),
        release('1.10.0', { body: 'x'.repeat(20_000) }),
        release('2.0.0-beta.10'),
        release('9.0.0', { prerelease: true }),
        release('9.0.0-beta.1', { prerelease: false }),
        release('9.0.0-beta.2', { draft: true }),
        release('9.0.0-beta.3', { html_url: release('1.10.0').html_url }),
        release('2.0.0', { tag_name: 'web-v2.0.0', html_url: 'https://github.com/useLexora/Lexora/releases/tag/web-v2.0.0' }),
        release('9.0.0', { html_url: 'https://example.invalid/download' }),
        release('6.0.0-beta'),
      ])),
    })
    expect(result).toEqual({
      currentVersion: '1.0.0',
      latestVersion: expected,
      releaseUrl: `https://github.com/useLexora/Lexora/releases/tag/v${expected}`,
      releaseNotes: notes,
      status: 'update_available',
    })
  })

  it('promotes Beta subscribers to stable without downgrading on a stable-channel switch', async () => {
    for (const currentVersion of ['1.1.0', '1.2.0-beta.10', '1.2.0']) {
      const result = await checkForDesktopUpdate({ currentVersion, channel: 'beta', fetchRelease: async () => new Response(JSON.stringify([release('1.2.0'), release('1.2.0-beta.11')])) })
      expect(result).toMatchObject({ latestVersion: '1.2.0', status: currentVersion === '1.2.0' ? 'up_to_date' : 'update_available' })
    }
    const result = await checkForDesktopUpdate({ currentVersion: '1.2.0-beta.10', channel: 'stable', fetchRelease: async () => new Response(JSON.stringify([release('1.1.1'), release('1.2.0-beta.11')])) })
    expect(result).toMatchObject({ latestVersion: '1.1.1', status: 'up_to_date' })
  })

  it('reads linked pages so frequent Beta releases cannot hide a stable update', async () => {
    const urls: string[] = []
    const result = await checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async (url) => {
      urls.push(url)
      return urls.length === 1
        ? new Response(JSON.stringify([release('2.0.0-beta.1')]), { headers: { link: `<${RELEASES_API_URL}&page=2>; rel="next"` } })
        : new Response(JSON.stringify([release('1.1.0')]))
    } })
    expect(result.latestVersion).toBe('1.1.0')
    expect(urls).toEqual([RELEASES_API_URL, `${RELEASES_API_URL}&page=2`])
  })

  it('fails rather than claiming a complete result when listing exceeds the bounded page limit', async () => {
    await expect(checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async () => new Response(JSON.stringify([release('1.1.0')]), { headers: { link: '<https://example.invalid/>; rel="next"' } }) })).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' })
  })

  it('revalidates instead of trusting a cached response and controls redirects itself', async () => {
    const requests: (RequestInit | undefined)[] = []
    await checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async (_url, init) => {
      requests.push(init)
      return new Response(JSON.stringify([release('1.0.0')]))
    } })
    expect(requests).toMatchObject([{ redirect: 'manual', headers: { 'cache-control': 'no-cache' } }])
  })

  it('follows a permanent redirect on the GitHub API origin', async () => {
    const urls: string[] = []
    const moved = 'https://api.github.com/repositories/1/releases?per_page=100'
    const result = await checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async (url) => {
      urls.push(url)
      return urls.length === 1
        ? new Response(null, { status: 301, headers: { location: moved } })
        : new Response(JSON.stringify([release('1.1.0')]))
    } })
    expect(result.latestVersion).toBe('1.1.0')
    expect(urls).toEqual([RELEASES_API_URL, moved])
  })

  it('refuses redirects that leave the API origin or never end', async () => {
    let calls = 0
    await expect(checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async () => {
      calls++
      return new Response(null, { status: 301, headers: { location: 'https://example.invalid/releases' } })
    } })).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' })
    expect(calls).toBe(1)

    calls = 0
    await expect(checkForDesktopUpdate({ currentVersion: '1.0.0', fetchRelease: async () => {
      calls++
      return new Response(null, { status: 308, headers: { location: 'https://api.github.com/repositories/1/releases' } })
    } })).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED' })
    expect(calls).toBe(3)
  })

  it('never replaces a delivery plan with a partial or invalid release list', async () => {
    const onRelease = vi.fn()
    const cancel = vi.fn()
    await expect(checkForDesktopUpdate({
      currentVersion: '1.0.0',
      onRelease,
      fetchRelease: async url => url === RELEASES_API_URL
        ? Response.json([release('1.1.0')], { headers: { link: `<${RELEASES_API_URL}&page=2>; rel="next"` } })
        : new Response(new ReadableStream({ cancel }), { status: 429 }),
    })).rejects.toHaveProperty('failure', { kind: 'rate-limit' })
    expect(cancel).toHaveBeenCalledOnce()
    for (const response of [
      new Response('not JSON'),
      Response.json([release('1.1.0', { html_url: 'https://example.com/release' })]),
      Response.json([release('1.1.0', { body: 'x'.repeat(1024 * 1024 + 1) })]),
      new Response('x'.repeat(4 * 1024 * 1024 + 1)),
    ]) {
      await expect(checkForDesktopUpdate({
        currentVersion: '1.0.0',
        onRelease,
        fetchRelease: async () => response,
      })).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED', failure: { kind: 'invalid-response' } })
    }
    expect(onRelease).not.toHaveBeenCalled()
  })

  it('stops reading a stalled response when the check times out', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull: () => controller.abort(new DOMException('private reason', 'TimeoutError')),
      cancel,
    }, { highWaterMark: 0 })
    await expect(checkForDesktopUpdate({
      currentVersion: '1.0.0',
      signal: controller.signal,
      fetchRelease: async () => new Response(body),
    })).rejects.toHaveProperty('failure', { kind: 'timeout' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('keeps network errors, timeout reasons and cancellation private', async () => {
    for (const [reason, kind] of [
      [new Error('HTTP 403: https://example.invalid/?token=secret'), 'network'],
      [new DOMException('secret', 'TimeoutError'), 'timeout'],
      [new Error('net::ERR_TIMED_OUT'), 'timeout'],
    ] as const) {
      const failed = checkForDesktopUpdate({
        currentVersion: '1.0.0',
        fetchRelease: async () => {
          throw reason
        },
      })
      await expect(failed).rejects.toBeInstanceOf(DesktopUpdateCheckError)
      await expect(failed).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED', message: 'Lexora Buddy update check failed', failure: { kind } })
      await expect(failed).rejects.not.toHaveProperty('cause')
    }
    await expect(checkForDesktopUpdate({
      currentVersion: '1.0.0',
      signal: AbortSignal.abort(),
      fetchRelease: async () => new Response('[]'),
    })).rejects.toMatchObject({ code: 'UPDATE_CHECK_FAILED', failure: { kind: 'unknown' } })
  })
})

describe('release endpoint throttling', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  const server = now - 300_000
  const date = new Date(server).toUTCString()
  function request(status: number, headers: Record<string, string>) {
    return expect(checkForDesktopUpdate({
      currentVersion: '0.27.1',
      fetchRelease: async () => new Response('rate limit exceeded: secret', { status, headers }),
    })).rejects
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('translates GitHub Unix seconds and both Retry-After forms to local time, preferring the explicit delay', async () => {
    vi.useFakeTimers({ now })
    const reset = String(server / 1000 + 180)
    await request(403, { 'Date': date, 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': reset }).toHaveProperty('failure', { kind: 'rate-limit', retryAt: now + 180_000 })
    await request(403, { 'Date': date, 'Retry-After': '15', 'X-RateLimit-Reset': reset }).toHaveProperty('failure', { kind: 'rate-limit', retryAt: now + 15_000 })
    await request(429, { 'Date': date, 'Retry-After': new Date(server + 60_000).toUTCString() }).toHaveProperty('failure', { kind: 'rate-limit', retryAt: now + 60_000 })
    await request(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now / 1000 + 30) }).toHaveProperty('failure', { kind: 'rate-limit', retryAt: now + 30_000 })
  })

  it('does not infer throttling from the body, a reset header alone or an unrelated service outage', async () => {
    vi.useFakeTimers({ now })
    await request(403, {}).toHaveProperty('failure', { kind: 'service' })
    await request(403, { 'X-RateLimit-Remaining': '1', 'X-RateLimit-Reset': String(now / 1000 + 30) }).toHaveProperty('failure', { kind: 'service' })
    await request(503, { 'X-RateLimit-Remaining': '0', 'Retry-After': '60' }).toHaveProperty('failure', { kind: 'service' })
  })

  it('does not lock checks on expired, malformed or unreasonably distant deadlines', async () => {
    vi.useFakeTimers({ now })
    for (const value of ['0', '-1', '1.5', '1e3', '9999999999999999999', new Date(now - 60_000).toUTCString(), new Date(now + 7 * 86_400_000).toUTCString()]) {
      await request(403, { 'Retry-After': value }).toHaveProperty('failure', { kind: 'service' })
      await request(429, { 'Retry-After': value }).toHaveProperty('failure', { kind: 'rate-limit' })
    }
    for (const reset of [String(now / 1000 - 1), 'not-a-time', String(now)])
      await request(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': reset }).toHaveProperty('failure', { kind: 'rate-limit' })
  })
})
