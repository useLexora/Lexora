import type { BrowserObservation } from '../../../shared/browser'
import type { cdpDomSnapshotSchema, cdpLayoutMetricsSchema } from './browserCdpSchemas'
import type { BrowserDebugger } from './BrowserDebugger'
import type { BrowserPageFeedback } from './BrowserPageFeedback'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { BROWSER_MAX_SCREENSHOT_BYTES } from '../../../shared/browser'
import { cdpFrameTreeNodeSchema, cdpFrameTreeSchema, cdpIsolatedWorldSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { collectDomFieldEntries, hasPngSignature } from './browserObservationProjection'

interface FullPageCapture {
  connection: Pick<BrowserDebugger, 'sendCommand'>
  feedback?: Pick<BrowserPageFeedback, 'capture'>
  screenshotId: string
  mainFrameId?: string
  frameTree?: unknown
  domSnapshot?: z.infer<typeof cdpDomSnapshotSchema>
  layoutMetrics?: z.infer<typeof cdpLayoutMetricsSchema>
  privacyUnavailable: boolean
  sensitive: boolean
}

interface FullPageResult {
  screenshotIssue?: BrowserObservation['screenshotIssue']
  screenshot?: { bytes: Uint8Array, fullPage: true, height: number, screenshotId: string, width: number }
}

const MAX_EDGE = 16_384
const MAX_PIXELS = 8 * 1_024 * 1_024
const dataSchema = z.object({ data: z.string().min(44).max(Math.ceil(BROWSER_MAX_SCREENSHOT_BYTES / 3) * 4) })
const guardSchema = z.object({ dpr: z.number().min(0.25).max(8), sensitive: z.boolean(), stable: z.boolean() })

const GUARD = `(() => {
  const root = document
  let changed = false
  const observer = new MutationObserver(() => { changed = true })
  observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
  return function(finish) {
    if (finish) observer.disconnect()
    const stable = !changed && root === document && !window.frames.length && !root.querySelector('iframe,frame,object,embed,fencedframe,portal')
    let sensitive = false
    for (const field of root.querySelectorAll('input,textarea,[contenteditable],[role="textbox"],[role="searchbox"],[role="spinbutton"]')) {
      if (field instanceof HTMLInputElement && ['hidden','button','submit','reset','radio','checkbox','image'].includes(field.type)) continue
      if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value || field.type === 'file' : field.textContent) {
        sensitive = true
        break
      }
    }
    return { stable, sensitive, dpr: devicePixelRatio }
  }
})()`

function privacyIssue(input: FullPageCapture): BrowserObservation['screenshotIssue'] {
  const { domSnapshot, mainFrameId } = input
  if (input.sensitive)
    return 'sensitive-input'
  if (input.privacyUnavailable || !mainFrameId || !domSnapshot || domSnapshot.documents.length !== 1)
    return 'privacy-unavailable'
  const tree = cdpFrameTreeSchema.safeParse(input.frameTree)
  const root = tree.success && cdpFrameTreeNodeSchema.safeParse(tree.data.frameTree)
  if (!root || !root.success || root.data.frame.id !== mainFrameId || root.data.childFrames?.length)
    return 'privacy-unavailable'
  const { nodes, frameId } = domSnapshot.documents[0]
  if (domSnapshot.strings[frameId] !== mainFrameId || !nodes.nodeName?.length || nodes.nodeName.length !== nodes.backendNodeId.length || nodes.attributes?.length !== nodes.nodeName.length)
    return 'privacy-unavailable'
  for (const index of nodes.nodeName) {
    const tag = domSnapshot.strings[index]
    if (!tag || /^(?:iframe|frame|object|embed|fencedframe|portal)$/i.test(tag))
      return 'privacy-unavailable'
  }
  for (const values of [nodes.inputValue, nodes.textValue]) {
    if (values && (values.index.length !== values.value.length || values.index.some(i => i >= nodes.backendNodeId.length) || values.value.some(i => domSnapshot.strings[i] === undefined)))
      return 'privacy-unavailable'
  }
  for (const entry of collectDomFieldEntries(domSnapshot).values()) {
    const type = entry.attributes.get('type')?.trim().toLowerCase() ?? ''
    if (entry.tagName === 'INPUT' && ['hidden', 'button', 'submit', 'reset', 'radio', 'checkbox', 'image'].includes(type))
      continue
    if (entry.isFormControl && (entry.hasNonEmptyValue || type === 'password' || type === 'file'))
      return 'sensitive-input'
  }
}

function fits(width: number, height: number) {
  return width > 0 && height > 0 && width <= MAX_EDGE && height <= MAX_EDGE && width * height <= MAX_PIXELS
}

async function capture(input: FullPageCapture): Promise<FullPageResult> {
  const { connection, screenshotId, mainFrameId } = input
  const size = input.layoutMetrics?.cssContentSize
  if (!size || !fits(Math.ceil(size.width), Math.ceil(size.height)))
    return { screenshotIssue: 'capture-failed' }
  const width = Math.ceil(size.width)
  const height = Math.ceil(size.height)
  const { executionContextId } = cdpIsolatedWorldSchema.parse(await connection.sendCommand('Page.createIsolatedWorld', { frameId: mainFrameId, worldName: 'lexora-browser-full-page' }))
  const guard = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.evaluate', { contextId: executionContextId, expression: GUARD, silent: true }))
  const objectId = guard.result.objectId
  if (guard.exceptionDetails || typeof objectId !== 'string' || !objectId)
    return { screenshotIssue: 'privacy-unavailable' }

  const check = async (finish: boolean) => {
    const status = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function(finish) { return this(finish) }',
      arguments: [{ value: finish }],
      returnByValue: true,
      silent: true,
    }))
    if (status.exceptionDetails)
      throw new Error('Browser screenshot privacy check unavailable')
    return guardSchema.parse(status.result.value)
  }
  let finished = false
  try {
    const before = await check(false)
    if (before.sensitive || !before.stable)
      return { screenshotIssue: before.sensitive ? 'sensitive-input' : 'privacy-unavailable' }
    if (!fits(Math.ceil(width * before.dpr), Math.ceil(height * before.dpr)))
      return { screenshotIssue: 'capture-failed' }
    const result = await connection.sendCommand('Page.captureScreenshot', {
      captureBeyondViewport: true,
      clip: { x: size.x, y: size.y, width, height, scale: 1 / before.dpr },
      format: 'png',
      fromSurface: true,
    }).catch(() => undefined)
    const after = await check(true)
    finished = true
    if (after.sensitive || !after.stable || before.dpr !== after.dpr)
      return { screenshotIssue: after.sensitive ? 'sensitive-input' : 'privacy-unavailable' }
    const encoded = dataSchema.safeParse(result)
    if (!encoded.success || encoded.data.data.length % 4 !== 0 || !/^[A-Z0-9+/]+={0,2}$/i.test(encoded.data.data))
      return { screenshotIssue: 'capture-failed' }
    const bytes = Buffer.from(encoded.data.data, 'base64')
    if (bytes.byteLength < 45 || bytes.byteLength > BROWSER_MAX_SCREENSHOT_BYTES || !hasPngSignature(bytes)
      || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR'
      || bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND') {
      return { screenshotIssue: 'capture-failed' }
    }
    const actualWidth = bytes.readUInt32BE(16)
    const actualHeight = bytes.readUInt32BE(20)
    if (!fits(actualWidth, actualHeight) || Math.abs(actualWidth - width) > 1 || Math.abs(actualHeight - height) > 1)
      return { screenshotIssue: 'capture-failed' }
    return { screenshot: { bytes, fullPage: true, height: actualHeight, screenshotId, width: actualWidth } }
  }
  finally {
    if (!finished)
      await check(true).catch(() => {})
    await connection.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {})
  }
}

export async function captureBrowserFullPage(input: FullPageCapture): Promise<FullPageResult> {
  const screenshotIssue = privacyIssue(input)
  if (screenshotIssue)
    return { screenshotIssue }
  try {
    return await (input.feedback ? input.feedback.capture(() => capture(input)) : capture(input))
  }
  catch {
    return { screenshotIssue: 'privacy-unavailable' }
  }
}
