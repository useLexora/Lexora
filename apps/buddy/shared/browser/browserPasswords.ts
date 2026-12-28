import type { BrowserPrivateReply } from './browserInteraction'
import { z } from 'zod'
import { browserPrivateCredentialSchema } from './browserInteraction'

export const passwordOriginSchema = z.string().max(512).refine((value) => {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.origin === value
})
const username = z.string().trim().min(1).max(320)
const secret = z.string().min(1).max(4096)
const passphrase = z.string().min(8).max(256)
export const savedAccountSchema = z.object({ id: z.uuid(), origin: passwordOriginSchema, username }).strict()
export type SavedAccount = z.infer<typeof savedAccountSchema>
export interface BrowserPasswordSettings {
  enabled: boolean
  configured: boolean
  authorized?: string[]
}
export type BrowserPasswordAnswer = string | (BrowserPrivateReply & { isCurrent?: () => boolean })
const request = { sessionId: z.uuid(), requestId: z.uuid() }
const intent = { mode: z.enum(['password', 'login']).optional(), submit: z.boolean().optional() }
export const passwordReplySchema = z.discriminatedUnion('choice', [
  z.object({ ...request, choice: z.literal('input'), reply: browserPrivateCredentialSchema }).strict(),
  z.object({ ...request, ...intent, choice: z.literal('use'), id: z.uuid(), reuse: z.boolean().optional() }).strict(),
  z.object({ ...request, ...intent, choice: z.literal('save'), username, password: secret, passphrase, id: z.uuid().optional() }).strict(),
])
export const passwordCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), origin: passwordOriginSchema.optional() }).strict(),
  z.object({ action: z.literal('settings') }).strict(),
  z.object({ action: z.literal('enable'), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('save'), id: z.uuid().optional(), origin: passwordOriginSchema, username, password: secret, passphrase }).strict(),
  z.object({ action: z.literal('reveal'), id: z.uuid(), passphrase }).strict(),
  z.object({ action: z.literal('remove'), id: z.uuid(), passphrase }).strict(),
  z.object({ action: z.literal('revoke'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('rotate'), passphrase, next: passphrase }).strict(),
  z.object({ action: z.literal('respond'), reply: passwordReplySchema }).strict(),
])
export type PasswordCommand = z.infer<typeof passwordCommandSchema>
export type PasswordReply = z.infer<typeof passwordReplySchema>
export type PasswordChange = Exclude<PasswordCommand, { action: 'list' | 'settings' | 'reveal' | 'respond' }>
export type PasswordChangeResult = 'ok' | 'invalid' | 'duplicate' | 'unavailable' | 'expired' | 'locked' | 'not-saved'
export interface BrowserPasswordsApi {
  list: (origin?: string) => Promise<SavedAccount[]>
  settings: () => Promise<BrowserPasswordSettings>
  onAutofillChanged: (listener: () => void) => () => void
  change: (command: PasswordChange) => Promise<PasswordChangeResult>
  reveal: (id: string, passphrase: string) => Promise<{ result: PasswordChangeResult, password?: string }>
  respond: (reply: PasswordReply) => Promise<PasswordChangeResult>
}
