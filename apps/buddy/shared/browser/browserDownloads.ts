import { z } from 'zod'

export const browserDownloadSchema = z.object({
  id: z.uuid(),
  filename: z.string().max(512),
  status: z.enum(['progressing', 'paused', 'completed', 'cancelled', 'interrupted']),
  bytesPerSecond: z.number().nonnegative().optional(),
  hasLink: z.boolean().optional(),
  sourceOrigin: z.string().max(512).optional(),
  conversationId: z.string().trim().min(1).max(128).optional(),
  sessionClosed: z.boolean().optional(),
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
}).strict()

export const browserDownloadsSchema = z.array(browserDownloadSchema)

export type BrowserDownload = z.infer<typeof browserDownloadSchema>

export const browserDownloadListInputSchema = z.object({
  sessionId: z.uuid().optional(),
}).strict()

export const browserDownloadActionSchema = z.object({
  sessionId: z.uuid().optional(),
  id: z.uuid(),
  action: z.enum(['cancel', 'pause', 'resume', 'retry', 'reveal', 'open', 'copy-link', 'copy-path', 'remove']),
}).strict()

export type BrowserDownloadAction = z.infer<typeof browserDownloadActionSchema>['action']

export const browserDownloadDirectoryActionSchema = z.enum(['default', 'select', 'open'])
export type BrowserDownloadDirectoryAction = z.infer<typeof browserDownloadDirectoryActionSchema>

export const browserDownloadAttachmentInputSchema = z.object({
  id: z.uuid(),
}).strict()

export interface BrowserDownloadAttachment {
  name: string
  mimeType: string
  bytes: Uint8Array
}

export function isUnfinishedDownload(item: BrowserDownload): boolean {
  return item.status === 'progressing' || item.status === 'paused'
}
