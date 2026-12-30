import { z } from 'zod'

const extensions = z.array(z.string().min(1)).optional()

export type FileEngineExtension = 'search' | 'programs' | 'resourceFiles' | 'directoryVersions'

export const fileEngineReady = z.object({
  event: z.literal('ready'),
  version: z.literal(2),
  extensions,
  search: z.boolean().optional(),
}).transform((frame): ReadonlySet<FileEngineExtension> => {
  const supported = new Set<FileEngineExtension>()
  if (frame.extensions?.includes('search') ?? frame.search)
    supported.add('search')
  if (frame.extensions?.includes('programs'))
    supported.add('programs')
  if (frame.extensions?.includes('resourceFiles'))
    supported.add('resourceFiles')
  if (frame.extensions?.includes('directoryVersions'))
    supported.add('directoryVersions')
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
