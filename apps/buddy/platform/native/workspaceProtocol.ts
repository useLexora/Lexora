import { z } from 'zod'

const extensions = z.array(z.string().min(1)).optional()

export type FileEngineExtension = 'repository' | 'search'

export const fileEngineReady = z.object({
  event: z.literal('ready'),
  version: z.literal(2),
  extensions,
  search: z.boolean().optional(),
  repository: z.boolean().optional(),
}).transform((frame): ReadonlySet<string> => {
  if (frame.extensions)
    return new Set(frame.extensions)
  const supported = new Set<string>()
  if (frame.search)
    supported.add('search')
  if (frame.repository)
    supported.add('repository')
  return supported
})

export const terminalReady = z.object({ type: z.literal('ready'), extensions })

const probeShutdown = z.object({ id: z.literal(1), result: z.null() }).strict()

export function verifyFileEngineProbe(hello: string, shutdown: string) {
  try {
    const supported = fileEngineReady.parse(JSON.parse(hello))
    probeShutdown.parse(JSON.parse(shutdown))
    return supported
  }
  catch (cause) {
    throw new Error('WORKSPACE_PROTOCOL_INVALID', { cause })
  }
}
