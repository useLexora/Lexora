import { z } from 'zod'

export const browserDownloadsSchema = z.array(z.object({
  id: z.uuid(),
  filename: z.string().max(512),
  status: z.enum(['progressing', 'paused', 'completed', 'cancelled', 'interrupted']),
  bytesPerSecond: z.number().nonnegative().optional(),
  hasLink: z.boolean().optional(),
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
}).strict())

export type BrowserDownload = z.infer<typeof browserDownloadsSchema>[number]

export const browserDownloadActionSchema = z.object({
  sessionId: z.uuid(),
  id: z.uuid(),
  action: z.enum(['cancel', 'pause', 'resume', 'retry', 'reveal', 'open', 'copy-link', 'copy-path', 'remove']),
}).strict()

export type BrowserDownloadAction = z.infer<typeof browserDownloadActionSchema>['action']

export const browserDownloadDirectoryActionSchema = z.enum(['default', 'select', 'open'])
export type BrowserDownloadDirectoryAction = z.infer<typeof browserDownloadDirectoryActionSchema>

export function isUnfinishedDownload(item: BrowserDownload): boolean {
  return item.status === 'progressing' || item.status === 'paused'
}
