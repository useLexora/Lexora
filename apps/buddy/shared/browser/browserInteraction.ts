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
export const browserPasswordOptionsSchema = z.object({
  mode: z.enum(['login', 'password', 'otp']).optional(),
  submit: z.boolean().optional(),
  allowReuse: z.boolean().optional(),
}).strict()
export type BrowserPasswordOptions = z.infer<typeof browserPasswordOptionsSchema>
export const browserPasswordInteractionSchema = z.object({
  kind: z.literal('password'),
  ...passwordTarget,
  ...browserPasswordOptionsSchema.shape,
  origin: browserOriginSchema.refine(origin => origin !== 'file://'),
  privateMode: z.boolean(),
  certificate: browserCertificateInteractionSchema.optional(),
}).strict().refine(value => !value.certificate || value.certificate.origin === value.origin)
export type BrowserPasswordInteraction = z.infer<typeof browserPasswordInteractionSchema>
export const browserInteractionSchema = z.discriminatedUnion('kind', [browserCertificateInteractionSchema, browserPasswordInteractionSchema])
export type BrowserInteraction = z.infer<typeof browserInteractionSchema>

export function canUseBrowserAccounts(request: BrowserPasswordInteraction) {
  return request.mode !== 'otp' && !request.privateMode && !request.certificate && request.origin.startsWith('https:')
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
const submit = z.boolean().optional()
const singleLine = z.string().regex(/^[^\r\n]+$/)
const secret = singleLine.min(1).max(4096)
const password = z.object({ kind: z.literal('password'), password: secret, submit }).strict()
const login = z.object({ kind: z.literal('login'), username: singleLine.trim().min(1).max(320), password: secret, submit }).strict()
const otp = z.object({ kind: z.literal('otp'), code: singleLine.min(1).max(128), submit }).strict()
const account = z.object({
  kind: z.literal('account'),
  id: privateId,
  mode: z.enum(['login', 'password']).optional(),
  reuse: z.boolean().optional(),
  submit,
}).strict()
export const browserPrivateCredentialSchema = z.discriminatedUnion('kind', [password, login, otp])
export const browserPrivateReplySchema = z.discriminatedUnion('kind', [browserPrivateCredentialSchema, account])
export type BrowserPrivateReply = z.infer<typeof browserPrivateReplySchema>
export const browserPrivateResponseSchema = browserPrivateTargetSchema.extend({ reply: browserPrivateReplySchema }).strict()
export type BrowserPrivateResponse = z.infer<typeof browserPrivateResponseSchema>

export function matchesBrowserPrivateReply(request: BrowserPasswordOptions, reply: BrowserPrivateReply) {
  const mode = request.mode ?? 'password'
  if (!!request.submit !== !!reply.submit)
    return false
  if (reply.kind !== 'account')
    return mode === reply.kind
  return mode === (reply.mode ?? 'password') && (!reply.reuse || (request.allowReuse === true && mode === 'login'))
}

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
  login,
  otp,
  account,
])
export type BrowserInteractionResult = z.infer<typeof browserInteractionResultSchema>
export type BrowserInteractionHandler = (message: BrowserInteractionMessage, signal: AbortSignal) => Promise<BrowserInteractionResult>
