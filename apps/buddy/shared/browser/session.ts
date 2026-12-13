import { z } from 'zod'
import { browserConversationIdSchema, browserErrorSchema, browserIdSchema, browserOriginSchema, browserRuntimeUrlSchema } from './primitives'

export const browserTabIdSchema = z.string().regex(/^t[0-9a-f]{12}$/)
export const browserTurnSchema = z.object({
  branchId: z.string().min(1).max(128),
  generation: z.number().int().nonnegative(),
}).strict()
const browserExecutionSchema = z.object({
  runId: z.string().min(1).max(128),
  buddyId: z.string().min(1).max(128),
}).strict()

export const browserPageOwnerSchema = browserExecutionSchema.extend({
  turn: browserTurnSchema.optional(),
  tabId: browserTabIdSchema.optional(),
}).refine(owner => Boolean(owner.turn) === Boolean(owner.tabId))

export type BrowserPageOwner = z.infer<typeof browserPageOwnerSchema>

export function browserAgentTabId(runId: string, tabId?: string): string {
  return `agent:${tabId ?? runId}`
}

export function sameBrowserExecution(a: BrowserPageOwner | undefined, b: BrowserPageOwner | undefined) {
  return a?.runId === b?.runId && a?.buddyId === b?.buddyId && a?.turn?.generation === b?.turn?.generation && a?.turn?.branchId === b?.turn?.branchId
}

export const browserClaimTargetSchema = z.object({
  sessionId: browserIdSchema,
  pageId: browserIdSchema,
  documentVersion: z.number().int().nonnegative(),
  locationRevision: z.number().int().nonnegative(),
  controlEpoch: z.number().int().nonnegative(),
}).strict()

const browserWorkspace = z.object({
  conversationId: browserConversationIdSchema,
  owner: browserExecutionSchema.extend({ turn: browserTurnSchema }),
}).strict()

export const browserWorkspaceParamsSchema = z.discriminatedUnion('action', [
  browserWorkspace.extend({ action: z.literal('begin'), allowUserTabs: z.literal(true).optional() }),
  browserWorkspace.extend({ action: z.enum(['list', 'finish']) }),
  browserWorkspace.extend({ action: z.literal('claim'), tabId: browserTabIdSchema, target: browserClaimTargetSchema }),
])
export type BrowserWorkspaceParams = z.infer<typeof browserWorkspaceParamsSchema>

export const browserAcquireControlParamsSchema = z.object({
  owner: browserPageOwnerSchema.optional(),
  pageId: browserIdSchema,
  sessionId: browserIdSchema,
}).strict()

export const browserReleaseControlParamsSchema = z.object({
  owner: browserPageOwnerSchema.optional(),
  controlEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  pageId: browserIdSchema,
  sessionId: browserIdSchema,
}).strict()

export const browserControlLeaseSchema = z.object({
  owner: browserPageOwnerSchema.optional(),
  controller: z.literal('agent'),
  controlEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  pageId: browserIdSchema,
  sessionId: browserIdSchema,
}).strict()

export const browserCancelParamsSchema = z.object({
  conversationId: browserConversationIdSchema,
  owner: browserPageOwnerSchema,
}).strict()

export const browserFindSessionParamsSchema = browserCancelParamsSchema

export const browserSessionParamsSchema = z.object({
  owner: browserPageOwnerSchema.optional(),
  sessionId: browserIdSchema,
}).strict()

export const browserSecurityStateSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('blank'),
    origin: z.null(),
  }).strict(),
  z.object({
    kind: z.enum(['certificate-error', 'insecure', 'local', 'secure']),
    origin: browserOriginSchema,
  }).strict(),
])

export const browserStateSnapshotSchema = z.object({
  owner: browserPageOwnerSchema.optional(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  workState: z.enum(['working', 'user_controlled']).optional(),
  controller: z.enum(['agent', 'human']),
  controlEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  conversationId: browserConversationIdSchema,
  error: browserErrorSchema.nullable(),
  pageId: browserIdSchema,
  profileMode: z.enum(['default', 'incognito']),
  security: browserSecurityStateSchema,
  sessionId: browserIdSchema,
  status: z.enum(['error', 'idle', 'loading', 'ready']),
  title: z.string().max(512),
  url: z.union([z.literal('about:blank'), browserRuntimeUrlSchema]),
  visible: z.boolean(),
}).strict()

export type BrowserAcquireControlParams = z.infer<typeof browserAcquireControlParamsSchema>

export type BrowserReleaseControlParams = z.infer<typeof browserReleaseControlParamsSchema>

export type BrowserControlLease = z.infer<typeof browserControlLeaseSchema>

export type BrowserSessionParams = z.infer<typeof browserSessionParamsSchema>

export type BrowserStateSnapshot = z.infer<typeof browserStateSnapshotSchema>
