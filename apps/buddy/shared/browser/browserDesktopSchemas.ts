import type { DesktopBrowserAttachGuestInput, DesktopBrowserEnsureSessionInput, DesktopBrowserGuestDescriptor, DesktopBrowserMovePresentationInput, DesktopBrowserNavigateInput, DesktopBrowserOpenArtifactInput, DesktopBrowserPageReference, DesktopBrowserSecurityState, DesktopBrowserSessionInput, DesktopBrowserSetProfileModeInput, DesktopBrowserSetSurfaceInput, DesktopBrowserState } from './browserDesktopApi'
import { z } from 'zod'
import { taskFileTargetSchema } from '../files/taskFileApi'
import { DESKTOP_BROWSER_ERROR_CODES, DESKTOP_BROWSER_PROFILE_MODES, DESKTOP_BROWSER_SECURITY_KINDS } from './browserDesktopApi'
import { browserCertificateInteractionSchema, browserPasswordOptionsSchema } from './browserInteraction'
import { browserZoomFactorSchema, screenshotDestinationSchema } from './browserPreferences'
import { BROWSER_FAILURE_REASONS, BROWSER_NOTICE_KINDS } from './primitives'
import { browserDescriptorSchema, browserPageOwnerSchema, browserReferenceIdSchema, browserSourceSchema, browserTabIdSchema } from './session'

const browserConversationIdSchema = z.string().trim().min(1).max(128)
const browserSessionIdSchema = z.uuid()
const browserUrlSchema = z.string().trim().min(1).max(4_096).refine((value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  }
  catch {
    return false
  }
})
const browserPageUrlSchema = z.string().trim().min(1).max(32_768).refine((value) => {
  try {
    const url = new URL(value)
    return url.protocol === 'file:' || url.protocol === 'http:' || url.protocol === 'https:'
  }
  catch {
    return false
  }
})
const browserOriginSchema = z.string().min(1).max(4_096).refine((value) => {
  if (value === 'file://')
    return true
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.origin === value
  }
  catch {
    return false
  }
})

export const browserDiscoverForUserInputSchema = z.object({
  source: browserSourceSchema,
  conversationId: browserConversationIdSchema,
}).strict()

export const browserReferenceIdsInputSchema = z.object({
  conversationId: browserConversationIdSchema,
  referenceIds: z.array(browserReferenceIdSchema).min(1).max(64),
}).strict()

export const browserPageReferencesSchema: z.ZodType<DesktopBrowserPageReference[]> = z.array(z.object({
  browser: browserDescriptorSchema.refine(browser => !browser.ephemeral),
  referenceId: browserReferenceIdSchema,
  tabId: browserTabIdSchema,
  title: z.string().max(512),
  origin: browserOriginSchema.refine(origin => origin !== 'file://').optional(),
}).strict()).max(64)

export const browserEnsureSessionInputSchema: z.ZodType<DesktopBrowserEnsureSessionInput>
  = z.object({ manualTaskId: browserConversationIdSchema.optional(), conversationId: browserConversationIdSchema.nullable(), tabId: z.string().trim().min(1).max(134).optional() }).strict().refine(input => input.conversationId !== null || Boolean(input.tabId && input.tabId !== 'default'))

export const browserCaptureScreenshotInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  destination: screenshotDestinationSchema,
}).strict()

export const browserNavigateInputSchema: z.ZodType<DesktopBrowserNavigateInput> = z.object({
  sessionId: browserSessionIdSchema,
  url: browserUrlSchema,
}).strict()

export const browserOpenArtifactInputSchema: z.ZodType<DesktopBrowserOpenArtifactInput>
  = z.object({
    artifactId: z.string().trim().min(1).max(256),
    sessionId: browserSessionIdSchema,
  }).strict()

export const browserChooseHtmlInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  path: taskFileTargetSchema.shape.path.refine(path => !path.includes('\0') && !/^[\\/]{2}/.test(path) && /\.html?$/i.test(path)),
}).strict()

export const browserOpenFileInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  target: taskFileTargetSchema,
}).strict()

export const browserAttachGuestInputSchema: z.ZodType<DesktopBrowserAttachGuestInput>
  = z.object({
    sessionId: browserSessionIdSchema,
    webContentsId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict()

export const desktopBrowserGuestDescriptorSchema: z.ZodType<DesktopBrowserGuestDescriptor>
  = z.object({
    pageId: z.uuid().optional(),
    owner: browserPageOwnerSchema.optional(),
    conversationId: browserConversationIdSchema.optional(),
    partition: z.string().trim().min(1).max(256),
    sessionId: browserSessionIdSchema,
  }).strict()

export const desktopBrowserGuestDescriptorsSchema = z.array(desktopBrowserGuestDescriptorSchema)
  .max(16)

export const browserSetSurfaceInputSchema: z.ZodType<DesktopBrowserSetSurfaceInput>
  = z.object({
    sessionId: browserSessionIdSchema,
    visible: z.boolean(),
  }).strict()

export const browserManualTabTaskInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  conversationId: browserConversationIdSchema,
}).strict()

export const browserPasswordResponseSchema = z.object({
  sessionId: browserSessionIdSchema,
  requestId: z.uuid(),
  password: z.string().min(1).max(4_096).nullable(),
}).strict()

export const browserReturnControlInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  controlEpoch: z.number().int().nonnegative(),
}).strict()

export const browserSessionInputSchema: z.ZodType<DesktopBrowserSessionInput> = z.object({
  sessionId: browserSessionIdSchema,
}).strict()

const browserFindPage = z.object({
  sessionId: browserSessionIdSchema,
  pageId: z.uuid(),
  documentVersion: z.number().int().nonnegative(),
})

export const browserFindInputSchema = z.union([
  browserFindPage.extend({ action: z.enum(['open', 'clear', 'close', 'dismiss']) }).strict(),
  browserFindPage.extend({ action: z.enum(['search', 'next', 'previous']), text: z.string().min(1).max(2048) }).strict(),
])

export const browserCertificateResponseSchema = z.object({
  sessionId: browserSessionIdSchema,
  pageId: z.uuid(),
  action: z.enum(['trust', 'reject', 'revoke']),
  id: z.uuid(),
}).strict()

export const browserPageIdentitySchema = z.object({
  sessionId: browserSessionIdSchema,
  pageId: z.uuid(),
}).strict()

export const browserSetDevToolsOpenInputSchema = browserPageIdentitySchema.extend({
  open: z.boolean(),
}).strict()

export const browserSetZoomFactorInputSchema = z.object({
  sessionId: browserSessionIdSchema,
  zoomFactor: browserZoomFactorSchema.nullable(),
}).strict()

export const browserSetProfileModeInputSchema: z.ZodType<DesktopBrowserSetProfileModeInput>
  = z.object({
    profileMode: z.enum(DESKTOP_BROWSER_PROFILE_MODES),
    sessionId: browserSessionIdSchema,
  }).strict()

const desktopBrowserSecurityStateSchema: z.ZodType<DesktopBrowserSecurityState>
  = z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('blank'),
      origin: z.null(),
    }).strict(),
    z.object({
      kind: z.enum(DESKTOP_BROWSER_SECURITY_KINDS.filter(kind => kind !== 'blank')),
      origin: browserOriginSchema,
    }).strict(),
  ])

export const browserFaviconSchema = z.string().max(32_768).regex(/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/)

export const desktopBrowserStateSchema: z.ZodType<DesktopBrowserState> = z.object({
  certificate: z.discriminatedUnion('status', [
    z.object({ status: z.enum(['pending', 'trusted']), info: browserCertificateInteractionSchema, id: z.uuid() }).strict(),
    z.object({ status: z.enum(['blocked', 'expired']), info: browserCertificateInteractionSchema }).strict(),
  ]).optional(),
  passwordRequest: browserPasswordOptionsSchema.extend({ id: z.uuid(), origin: browserOriginSchema }).optional(),
  favicon: browserFaviconSchema.optional(),
  notice: z.object({
    id: z.uuid(),
    kind: z.enum(BROWSER_NOTICE_KINDS),
  }).strict().optional(),
  owner: browserPageOwnerSchema.optional(),
  background: z.literal(true).optional(),
  documentVersion: z.number().int().nonnegative().optional(),
  devToolsOpen: z.boolean().optional(),
  pendingUrl: browserPageUrlSchema.optional(),
  zoomFactor: browserZoomFactorSchema,
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  workState: z.enum(['working', 'user_controlled']).optional(),
  controller: z.enum(['agent', 'human']),
  controlEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  conversationId: browserConversationIdSchema.nullable(),
  error: z.object({
    code: z.enum(DESKTOP_BROWSER_ERROR_CODES),
    message: z.string().max(1_024),
    reason: z.enum(BROWSER_FAILURE_REASONS).optional(),
    blockedHost: z.string().min(1).max(253).optional(),
  }).strict().nullable(),
  pageId: z.uuid(),
  profileMode: z.enum(DESKTOP_BROWSER_PROFILE_MODES),
  security: desktopBrowserSecurityStateSchema,
  sessionId: browserSessionIdSchema,
  status: z.enum(['error', 'idle', 'loading', 'ready']),
  title: z.string().max(512),
  url: z.union([z.literal('about:blank'), browserPageUrlSchema]),
  visible: z.boolean(),
}).strict().refine(state => !state.background || !!state.owner)

const browserPresentationRectSchema = z.object({
  x: z.number().finite().min(-100_000).max(100_000),
  y: z.number().finite().min(-100_000).max(100_000),
  width: z.number().finite().nonnegative().max(100_000),
  height: z.number().finite().nonnegative().max(100_000),
}).strict()

export const browserMovePresentationInputSchema: z.ZodType<DesktopBrowserMovePresentationInput> = z.object({
  sessionId: browserSessionIdSchema,
  pageId: z.uuid(),
  destination: z.enum(['window', 'main', 'focus']),
}).strict()

export const browserPresentationInputSchema = z.object({
  presentationId: z.uuid(),
  nativeName: z.string().min(1).max(160).optional(),
  revision: z.number().int().nonnegative().optional(),
  sessionId: browserSessionIdSchema,
  pageId: z.uuid(),
  visible: z.boolean(),
  previewOnly: z.boolean().optional(),
  occluded: z.boolean().optional(),
  bounds: browserPresentationRectSchema,
  clip: browserPresentationRectSchema,
}).strict().refine(input => !(input.visible && input.occluded))
