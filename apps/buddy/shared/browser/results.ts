import { z } from 'zod'
import { browserWaitOutcomeSchema } from './actions'
import { browserObservationSchema, browserScreenshotImageSchema } from './observation'
import { BROWSER_BATCH_MAX_ACTIONS, BROWSER_NOTICE_KINDS, BROWSER_UPLOAD_MAX_FILES, browserActionKindSchema, browserErrorCodeSchema, browserErrorSchema, browserPathSchema } from './primitives'
import { browserReadContentSchema } from './reading'
import { browserClaimTargetSchema, browserControlLeaseSchema, browserDescriptorSchema, browserStateSnapshotSchema, browserTabIdSchema } from './session'

export const browserFailureResultSchema = z.object({
  error: browserErrorSchema,
  ok: z.literal(false),
}).strict()

const taskTab = z.object({
  browser: browserDescriptorSchema.optional(),
  tabId: browserTabIdSchema,
  visible: z.boolean(),
  workState: z.enum(['idle', 'working', 'user_controlled']),
}).strict()

const browserTabSummarySchema = z.union([
  taskTab.extend({
    canControl: z.literal(true),
    userTab: z.literal(true).optional(),
    workState: z.enum(['idle', 'working']),
    ...browserStateSnapshotSchema.pick({ title: true, url: true, status: true }).shape,
  }),
  taskTab.extend({
    canControl: z.literal(false),
    reason: z.literal('user_tab'),
    target: browserClaimTargetSchema,
    ...browserStateSnapshotSchema.pick({ title: true, url: true, status: true }).shape,
  }),
  taskTab.extend({
    canControl: z.literal(false),
    reason: z.enum(['user_controlled', 'other_owner', 'unavailable', 'busy']),
  }),
]).refine(tab => !tab.browser?.ephemeral || (!('target' in tab) && !(tab.canControl && tab.userTab)))
export type BrowserTabSummary = z.infer<typeof browserTabSummarySchema>

export const browserTabsResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), tabs: z.array(browserTabSummarySchema) }).strict(),
  browserFailureResultSchema,
])
export type BrowserTabsResult = z.infer<typeof browserTabsResultSchema>

export const browserOpenResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    state: browserStateSnapshotSchema,
    until: browserWaitOutcomeSchema.optional(),
  }).strict(),
  browserFailureResultSchema,
])

export const browserObserveResultSchema = z.discriminatedUnion('ok', [
  z.object({
    observation: browserObservationSchema,
    ok: z.literal(true),
  }).strict(),
  browserFailureResultSchema,
])

export const browserReadResultSchema = z.discriminatedUnion('ok', [
  z.object({ content: browserReadContentSchema, ok: z.literal(true) }).strict(),
  browserFailureResultSchema,
])

export type BrowserReadResult = z.infer<typeof browserReadResultSchema>

const actionEffect = z.enum(['not-dispatched', 'dispatched', 'confirmed', 'no-effect', 'unknown'])
const actionEvidence = z.enum([
  'value-matched',
  'value-mismatch',
  'checked',
  'selection',
  'scrolled',
  'focused',
  'input-events',
  'navigation',
  'dialog',
  'new-tab',
  'download',
  'files-selected',
  'submitted',
  'form-invalid',
  'wait-satisfied',
  'wait-timeout',
  'blocked',
  'page-changed',
])
const actionStep = z.object({
  effect: actionEffect,
  evidence: z.array(actionEvidence).max(16).optional(),
}).strict()
export const browserActionReceiptSchema = actionStep.extend({
  steps: z.array(actionStep.extend({ code: browserErrorCodeSchema.optional() })).max(BROWSER_BATCH_MAX_ACTIONS).optional(),
  skipped: z.number().int().min(0).max(BROWSER_BATCH_MAX_ACTIONS).optional(),
})
export type BrowserActionReceipt = z.infer<typeof browserActionReceiptSchema>

export const browserActionOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('uploaded'), filenames: z.array(z.string().min(1).max(1_024)).min(1).max(BROWSER_UPLOAD_MAX_FILES) }).strict(),
  z.object({ kind: z.literal('downloaded'), path: browserPathSchema, bytes: z.number().int().nonnegative().safe() }).strict(),
  z.object({ kind: z.literal('opened-tab'), tabId: browserTabIdSchema }).strict(),
  z.object({ kind: z.literal('blocked'), reason: z.enum(BROWSER_NOTICE_KINDS), requiresUser: z.boolean() }).strict(),
])
export type BrowserActionOutcome = z.infer<typeof browserActionOutcomeSchema>

export const browserActResultSchema = z.discriminatedUnion('ok', [
  z.object({
    actionKind: browserActionKindSchema,
    receipt: browserActionReceiptSchema.optional(),
    outcome: browserActionOutcomeSchema.optional(),
    observation: browserObservationSchema,
    ok: z.literal(true),
    state: browserStateSnapshotSchema,
  }).strict(),
  browserFailureResultSchema.extend({ receipt: browserActionReceiptSchema.optional() }),
])

export const browserValidateActionResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  browserFailureResultSchema,
])

export const browserAcquireControlResultSchema = z.discriminatedUnion('ok', [
  z.object({
    lease: browserControlLeaseSchema,
    ok: z.literal(true),
  }).strict(),
  browserFailureResultSchema,
])

export const browserReleaseControlResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  browserFailureResultSchema,
])

export const browserStateResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    state: browserStateSnapshotSchema,
  }).strict(),
  browserFailureResultSchema,
])

export const browserCloseResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }).strict(),
  browserFailureResultSchema,
])

export type BrowserOpenResult = z.infer<typeof browserOpenResultSchema>

export type BrowserObserveResult = z.infer<typeof browserObserveResultSchema>

export type BrowserActResult = z.infer<typeof browserActResultSchema>

export type BrowserValidateActionResult = z.infer<typeof browserValidateActionResultSchema>

export type BrowserAcquireControlResult = z.infer<typeof browserAcquireControlResultSchema>

export type BrowserReleaseControlResult = z.infer<typeof browserReleaseControlResultSchema>

export type BrowserStateResult = z.infer<typeof browserStateResultSchema>

export type BrowserCloseResult = z.infer<typeof browserCloseResultSchema>

export const browserScreenshotReadResultSchema = z.discriminatedUnion('ok', [
  z.object({ image: browserScreenshotImageSchema, ok: z.literal(true) }).strict(),
  browserFailureResultSchema,
])

export type BrowserScreenshotReadResult = z.infer<typeof browserScreenshotReadResultSchema>
