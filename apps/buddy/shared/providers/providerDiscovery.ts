import { z } from 'zod'
import { providerModelTypeSchema } from './providerModelType.ts'

export const discoveredModelMetadataSchema = z.object({
  type: providerModelTypeSchema.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  input: z.array(z.enum(['text', 'image', 'pdf', 'audio', 'video'])).min(1).optional(),
  output: z.array(z.enum(['text', 'image', 'audio', 'video', 'embedding', 'rerank'])).min(1).optional(),
  toolCall: z.boolean().optional(),
  reasoningOptions: z.array(z.string().min(1).max(32).regex(/^[a-z0-9_-]+$/u)).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
}).strict().refine(value => value.contextWindow === undefined || value.maxTokens === undefined || value.maxTokens <= value.contextWindow)

export type DiscoveredModelMetadata = z.infer<typeof discoveredModelMetadataSchema>

export const serviceModelMetadataSchema = z.object({
  api: z.string().min(1),
  baseUrl: z.url(),
  catalogAlias: z.string().min(1).max(200).optional(),
  metadata: discoveredModelMetadataSchema,
}).strict()
export type ServiceModelMetadata = z.infer<typeof serviceModelMetadataSchema>

export function modelDiscoveryBaseUrl(value: string): string {
  const url = new URL(value)
  url.pathname = url.pathname.replace(/\/+$/u, '')
  return url.href
}
