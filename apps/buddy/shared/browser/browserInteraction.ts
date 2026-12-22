import { z } from 'zod'
import { browserOriginSchema } from './primitives'

export const BROWSER_INTERACTION_TIMEOUT_MS = 5 * 60_000

export const browserCertificateInteractionSchema = z.object({
  kind: z.literal('certificate'),
  origin: browserOriginSchema.refine(origin => origin.startsWith('https:')),
  error: z.string().regex(/^ERR_CERT_[A-Z0-9_]{1,80}$/),
  fingerprint: z.hex().length(64),
}).strict()
export type BrowserCertificateInteraction = z.infer<typeof browserCertificateInteractionSchema>

const passwordTarget = { sessionId: z.uuid(), requestId: z.uuid() }
export const browserPasswordInteractionSchema = z.object({
  kind: z.literal('password'),
  ...passwordTarget,
  origin: browserOriginSchema.refine(origin => origin !== 'file://'),
  privateMode: z.boolean(),
  certificate: browserCertificateInteractionSchema.optional(),
}).strict().refine(value => !value.certificate || value.certificate.origin === value.origin)
export type BrowserPasswordInteraction = z.infer<typeof browserPasswordInteractionSchema>
export const browserInteractionSchema = z.discriminatedUnion('kind', [browserCertificateInteractionSchema, browserPasswordInteractionSchema])
export type BrowserInteraction = z.infer<typeof browserInteractionSchema>

export function canUseBrowserAccounts(request: BrowserPasswordInteraction) {
  return !request.privateMode && !request.certificate && request.origin.startsWith('https:')
}

const privateId = z.string().regex(z.regexes.uuid())
export const browserPrivateTargetSchema = z.object({
  approvalId: privateId,
  runId: z.string().min(1).max(128),
  reviewVersion: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type BrowserPrivateTarget = z.infer<typeof browserPrivateTargetSchema>
export const browserPrivateAccountsSchema = z.object({
  accounts: z.array(z.object({ id: privateId, username: z.string().min(1).max(320) }).strict()).max(100),
}).strict()
export type BrowserPrivateAccount = z.infer<typeof browserPrivateAccountsSchema>['accounts'][number]
const password = z.object({ kind: z.literal('password'), password: z.string().min(1).max(4096) }).strict()
const account = z.object({ kind: z.literal('account'), id: privateId }).strict()
export const browserPrivateResponseSchema = browserPrivateTargetSchema.extend({
  reply: z.discriminatedUnion('kind', [password, account]),
}).strict()
export type BrowserPrivateResponse = z.infer<typeof browserPrivateResponseSchema>

export const browserInteractionMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('request'), interaction: browserInteractionSchema, accounts: browserPrivateAccountsSchema.shape.accounts.optional() }).strict(),
  z.object({ kind: z.literal('local'), ...passwordTarget, accept: z.boolean() }).strict(),
])
export type BrowserInteractionMessage = z.infer<typeof browserInteractionMessageSchema>
export const browserInteractionRpcSchema = z.object({ operationId: z.uuid(), message: browserInteractionMessageSchema }).strict()
export const browserInteractionResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approved') }).strict(),
  z.object({ kind: z.literal('denied') }).strict(),
  z.object({ kind: z.literal('local') }).strict(),
  password,
  account,
])
export type BrowserInteractionResult = z.infer<typeof browserInteractionResultSchema>
export type BrowserInteractionHandler = (message: BrowserInteractionMessage, signal: AbortSignal) => Promise<BrowserInteractionResult>
