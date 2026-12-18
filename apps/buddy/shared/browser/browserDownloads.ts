import { z } from 'zod'

export const browserDownloadsSchema = z.array(z.object({
  id: z.uuid(),
  filename: z.string().max(512),
  status: z.enum(['progressing', 'completed', 'cancelled', 'interrupted']),
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
}).strict())

export type BrowserDownload = z.infer<typeof browserDownloadsSchema>[number]

export const browserDownloadActionSchema = z.object({
  sessionId: z.uuid(),
  id: z.uuid(),
  action: z.enum(['cancel', 'reveal']),
}).strict()
