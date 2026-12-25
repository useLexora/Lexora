import type { Api, Model } from '../agent/contracts/ai'
import type { ReadFileSnapshot } from '../agent/files/readFileSnapshot'
import { Buffer } from 'node:buffer'
import { Worker } from 'node:worker_threads'

export interface ImageResizeOptions {
  maxWidth?: number
  maxHeight?: number
  maxBytes?: number
  jpegQuality?: number
}

export interface ResizedImage {
  data: string
  mimeType: string
  originalWidth: number
  originalHeight: number
  width: number
  height: number
  wasResized: boolean
}

export interface ImageJob {
  inputBytes: Uint8Array
  mimeType: string
  options?: ImageResizeOptions
  png?: boolean
}

// Keep Photon, its WASM heap and decoded pixels out of the service process.
// The worker is produced alongside the service's other assets by Vite.
async function processImage(job: ImageJob, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const workerPath = import.meta.url.endsWith('.ts') ? './image-resize-worker.ts' : './image-resize-worker.js'
  const worker = new Worker(new URL(workerPath, import.meta.url))
  const completion = Promise.withResolvers<ResizedImage | null>()
  const cancel = () => completion.reject(signal?.reason)
  try {
    signal?.addEventListener('abort', cancel, { once: true })
    worker.once('error', completion.reject)
    worker.once('exit', () => completion.reject(new Error('Image worker exited without a result')))
    worker.on('message', (message: { type: string, result?: ResizedImage | null }) => {
      if (message.type === 'lexora:image-resize')
        completion.resolve(message.result ?? null)
    })
    const inputBytes = new Uint8Array(job.inputBytes)
    worker.postMessage({ ...job, inputBytes }, [inputBytes.buffer])
    return await completion.promise
  }
  finally {
    signal?.removeEventListener('abort', cancel)
    await worker.terminate()
  }
}

export function resizeImage(inputBytes: Uint8Array, mimeType: string, options?: ImageResizeOptions, signal?: AbortSignal) {
  return processImage({ inputBytes, mimeType, options }, signal)
}

export async function convertToPng(data: string, mimeType: string) {
  if (mimeType === 'image/png')
    return { data, mimeType }
  const result = await processImage({ inputBytes: Buffer.from(data, 'base64'), mimeType, png: true })
  return result && { data: result.data, mimeType: result.mimeType }
}

export function formatDimensionNote(result: ResizedImage) {
  if (result.wasResized) {
    const { width, height, originalWidth, originalHeight } = result
    return `[Image: original ${originalWidth}x${originalHeight}, displayed at ${width}x${height}. Multiply coordinates by ${(originalWidth / width).toFixed(2)} to map to original image.]`
  }
}

export async function readImageSnapshot(snapshot: Extract<ReadFileSnapshot, { kind: 'image' }>, model?: Model<Api>, signal?: AbortSignal, autoResize = true) {
  const resized = autoResize && await resizeImage(snapshot.bytes, snapshot.mimeType, model?.inputLimits?.images?.resize, signal)
  signal?.throwIfAborted()
  if (resized === null)
    throw new Error('IMAGE_READING_UNSUPPORTED')
  const mimeType = resized ? resized.mimeType : snapshot.mimeType
  const data = resized ? resized.data : snapshot.bytes.toString('base64')
  const note = [`Read image file [${mimeType}]`, resized && formatDimensionNote(resized)].filter(Boolean).join('\n')
  const image = { type: 'image' as const, data, mimeType }
  return {
    content: [{ type: 'text' as const, text: note }, image],
    structuredContent: { ...image, note },
    details: model && !model.input.includes('image') ? { imageUnsupportedByModel: model.id } : undefined,
  }
}
