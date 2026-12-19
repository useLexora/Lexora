import type { Cookie, Session } from 'electron'
import type { BrowserClearDataInput, BrowserClearSiteDataInput, BrowserDataSummary, BrowserSiteData } from '../../../shared/browser/browserData'

export async function readBrowserDataSummary(sessions: Session[]): Promise<BrowserDataSummary> {
  const summaries = await Promise.all(sessions.map(async session => ({
    cacheBytes: await session.getCacheSize(),
    cookies: await session.cookies.get({}),
  })))
  return {
    cacheBytes: summaries.reduce((total, item) => total + item.cacheBytes, 0),
    cookieSiteCount: new Set(summaries.flatMap(item => item.cookies.flatMap(cookie => cookie.domain ? [cookie.domain.replace(/^\./, '')] : []))).size,
  }
}

export async function readBrowserSiteData(session: Session, origins: string[], pageHost?: string): Promise<BrowserSiteData[]> {
  const sites = new Map<string, BrowserSiteData>()
  function site(host: string) {
    let entry = sites.get(host)
    if (!entry) {
      entry = { host, hostCookies: 0, domainCookies: 0, origins: [] }
      sites.set(host, entry)
    }
    return entry
  }
  for (const origin of new Set(origins)) {
    const url = URL.parse(origin)
    if (url && (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin)
      site(url.hostname).origins.push(origin)
  }
  for (const cookie of await session.cookies.get({})) {
    const host = cookie.domain?.replace(/^\./, '')
    if (!host)
      continue
    const shared = cookie.domain?.startsWith('.')
    if (pageHost && host !== pageHost && !(shared && pageHost.endsWith(`.${host}`)))
      continue
    site(host)[shared ? 'domainCookies' : 'hostCookies']++
  }
  return [...sites.values()].sort((a, b) => a.host.localeCompare(b.host))
}

async function expireCookie(session: Session, host: string, cookie: Cookie) {
  const shared = cookie.domain === `.${host}`
  if (!cookie.path?.startsWith('/') || cookie.hostOnly === shared)
    throw new Error('Invalid browser cookie scope')
  // Electron expands clearData({ origins, dataTypes: ['cookies'] }) to the registrable domain.
  await session.cookies.set({
    url: `https://${host}/`,
    ...(shared && { domain: cookie.domain }),
    name: cookie.name,
    value: '',
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    expirationDate: 1,
  })
}

async function clearCookies(session: Session, host: string, shared: boolean) {
  const domain = shared ? `.${host}` : host
  const matches = (cookie: Cookie) => cookie.domain === domain
  const cookies = (await session.cookies.get({ domain: host })).filter(matches)
  await finishClearing(cookies.map(cookie => () => expireCookie(session, host, cookie)))
  if ((await session.cookies.get({ domain: host })).some(matches))
    throw new Error('Browser cookies still present')
}

export async function clearBrowserSiteData(session: Session, input: BrowserClearSiteDataInput): Promise<void> {
  if ('host' in input)
    return clearCookies(session, input.host, input.kind === 'domainCookies')
  const { origin } = input
  const url = new URL(origin)
  if (url.origin !== origin || (url.protocol !== 'https:' && url.protocol !== 'http:'))
    throw new Error('Invalid browser site origin')
  await finishClearing([
    () => clearCookies(session, url.hostname, false),
    () => session.clearStorageData({ origin, storages: ['filesystem', 'indexdb', 'localstorage', 'serviceworkers', 'cachestorage'] }),
  ])
}

export async function clearBrowserData(sessions: Session[], input: BrowserClearDataInput): Promise<void> {
  const operations = sessions.flatMap(session => [
    ...(input.siteData
      ? [
          () => session.clearData({ dataTypes: ['cookies', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL', 'backgroundFetch'] }),
          () => session.clearAuthCache(),
        ]
      : []),
    ...(input.cache ? [() => session.clearCache(), () => session.clearStorageData({ storages: ['cachestorage'] })] : []),
  ])
  await finishClearing(operations)
}

async function finishClearing(operations: Array<() => Promise<void>>) {
  const results = await Promise.allSettled(operations.map(async operation => operation()))
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length)
    throw new AggregateError(failures.map(result => result.reason), 'Browser data clearing failed')
}
