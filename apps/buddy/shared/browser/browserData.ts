import { z } from 'zod'

export const browserClearDataInputSchema = z.object({
  siteData: z.boolean(),
  cache: z.boolean(),
}).strict().refine(input => input.siteData || input.cache)

export type BrowserClearDataInput = z.infer<typeof browserClearDataInputSchema>
export const browserDataSummarySchema = z.object({
  cacheBytes: z.number().nonnegative(),
  cookieSiteCount: z.number().int().nonnegative(),
}).strict()
export type BrowserDataSummary = z.infer<typeof browserDataSummarySchema>

const siteHost = z.string().min(1).max(255).refine((value) => {
  const url = URL.parse(`https://${value}`)
  return !value.startsWith('.') && !value.includes('*') && url?.hostname === value
})
const siteOrigin = z.string().max(300).refine((value) => {
  const url = URL.parse(value)
  return !!url && (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value && siteHost.safeParse(url.hostname).success
})
const pageTarget = z.object({
  kind: z.literal('page'),
  sessionId: z.uuid(),
  pageId: z.uuid(),
  origin: siteOrigin,
}).strict()

export const browserSiteDataQuerySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }).strict(),
  pageTarget,
])
export type BrowserSiteDataQuery = z.infer<typeof browserSiteDataQuerySchema>

export const browserSiteDataSchema = z.object({
  host: siteHost,
  hostCookies: z.number().int().nonnegative(),
  domainCookies: z.number().int().nonnegative(),
  origins: z.array(siteOrigin),
}).strict()
export type BrowserSiteData = z.infer<typeof browserSiteDataSchema>

export const browserClearSiteDataInputSchema = z.discriminatedUnion('kind', [
  pageTarget,
  z.object({ kind: z.literal('origin'), origin: siteOrigin }).strict(),
  z.object({ kind: z.enum(['hostCookies', 'domainCookies']), host: siteHost }).strict(),
])
export type BrowserClearSiteDataInput = z.infer<typeof browserClearSiteDataInputSchema>

export const browserClearDataResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(['BROWSER_IN_USE', 'BROWSER_CLEAR_FAILED']) }).strict(),
])
export type BrowserClearDataResult = z.infer<typeof browserClearDataResultSchema>
