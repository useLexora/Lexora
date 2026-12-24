import type { WebSearchResponse } from './webSearchBackends'
import { domainToASCII } from 'node:url'
import { WebError } from '../../../shared/network/webProtocol'

function normalizeDomain(value: string) {
  const host = value.trim().replace(/\.$/, '')
  if (!/^[\p{L}\p{N}\p{M}.-]+$/u.test(host))
    throw new WebError('WEB_DOMAIN_MISMATCH')
  const ascii = domainToASCII(host)
  if (!ascii.includes('.') || ascii.length > 253 || ascii.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-')))
    throw new WebError('WEB_DOMAIN_MISMATCH')
  return ascii
}

function includesHost(domain: string, host: string) {
  return host === domain || host.endsWith(`.${domain}`)
}

export function searchOperators(query: string) {
  return query.replace(/"(?:[^"\\]|\\.)*(?:"|$)|“[^”]*(?:”|$)|(?<!\S)'[^']*(?:'|$)/gu, text => ' '.repeat(text.length))
}

function singleSite(query: string) {
  if (/\bOR\b|\|/u.test(query) || query.match(/(?:^|\s)site:/gi)?.length !== 1)
    return
  const site = query.match(/(?:^|\s)site:(?:https?:\/\/)?([\p{L}\p{N}\p{M}.-]+)(?=\/|\s|$)/iu)?.[1]
  return site?.includes('.') ? normalizeDomain(site) : undefined
}

export function webSearchScope(query: string, domains?: string[], preferredDomains?: string[]) {
  const site = singleSite(searchOperators(query))
  const preferred = preferredDomains?.map(normalizeDomain) ?? []
  let allowed = [...new Set(domains?.map(normalizeDomain))]
  if (site) {
    allowed = !allowed.length || allowed.some(domain => includesHost(domain, site))
      ? [site]
      : allowed.filter(domain => includesHost(site, domain))
    if (!allowed.length)
      throw new WebError('WEB_DOMAIN_MISMATCH')
  }
  const clause = allowed.map(host => `site:${host}`).join(' OR ')
  const scopedQuery = !clause || site ? query : `${allowed.length === 1 ? clause : `(${clause})`} ${query}`
  return {
    domains: allowed,
    query: scopedQuery,
    filter(response: WebSearchResponse): WebSearchResponse {
      if (!response.sources.length)
        throw new WebError('WEB_EMPTY_CONTENT')
      if (!allowed.length && !preferred.length)
        return response
      const ranked = response.sources.flatMap((source) => {
        const host = new URL(source.url).hostname.replace(/\.$/, '')
        if (allowed.length && !allowed.some(domain => includesHost(domain, host)))
          return []
        const rank = (source.cited ? 2 : 0) + Number(preferred.some(domain => includesHost(domain, host)))
        return [{ source, rank }]
      })
      if (!ranked.length)
        throw new WebError('WEB_DOMAIN_MISMATCH')
      const sources = ranked.sort((a, b) => b.rank - a.rank).map(item => item.source)
      if (sources.length === response.sources.length)
        return { ...response, sources }
      const { generatedSummary: _summary, ...rest } = response
      return { ...rest, sources, filteredCount: response.sources.length - sources.length }
    },
  }
}
