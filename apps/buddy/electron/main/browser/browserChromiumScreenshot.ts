import type { BrowserCdpSession } from './BrowserDebugger'
import { Buffer } from 'node:buffer'
import { z } from 'zod'
import { BROWSER_MAX_SCREENSHOT_BYTES } from '../../../shared/browser'
import { cdpIsolatedWorldSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { hasPngSignature } from './browserObservationProjection'

interface CssRect { x: number, y: number, height: number, width: number }

const screenshotSchema = z.object({ data: z.string().min(60).max(Math.ceil(BROWSER_MAX_SCREENSHOT_BYTES / 3) * 4) })

export async function captureChromiumViewport(client: BrowserCdpSession, frameId: string, viewport: CssRect, clip?: CssRect) {
  const { executionContextId } = cdpIsolatedWorldSchema.parse(await client.sendCommand('Page.createIsolatedWorld', {
    frameId,
    worldName: 'lexora-browser-screenshot',
  }))
  const ratio = cdpRuntimeResultSchema.parse(await client.sendCommand('Runtime.evaluate', {
    contextId: executionContextId,
    expression: 'devicePixelRatio',
    returnByValue: true,
    silent: true,
  }))
  const dpr = z.number().min(0.25).max(8).parse(ratio.result.value)
  const { width, height } = clip ?? viewport
  if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768 || width * height > 32 * 1_024 * 1_024)
    throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser screenshot exceeds the capture bounds')
  const { data } = screenshotSchema.parse(await client.sendCommand('Page.captureScreenshot', {
    captureBeyondViewport: false,
    clip: { x: viewport.x + (clip?.x ?? 0), y: viewport.y + (clip?.y ?? 0), width, height, scale: 1 / dpr },
    format: 'png',
    fromSurface: true,
  }))
  if (data.length % 4 || !/^[A-Z0-9+/]+={0,2}$/i.test(data))
    throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Invalid browser screenshot encoding')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.byteLength > BROWSER_MAX_SCREENSHOT_BYTES || !hasPngSignature(bytes) || bytes.readUInt32BE(8) !== 13
    || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND') {
    throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Invalid browser screenshot')
  }
  const actualWidth = bytes.readUInt32BE(16)
  const actualHeight = bytes.readUInt32BE(20)
  if (!actualWidth || !actualHeight || Math.abs(actualWidth - width) > 1 || Math.abs(actualHeight - height) > 1)
    throw new BrowserHostError('BROWSER_PAGE_FAILED', 'Browser screenshot dimensions changed')
  return { bytes, width: actualWidth, height: actualHeight }
}
