import { z } from 'zod'
import { extensionPathSchema } from './extensionPath.ts'

const identity = {
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(128),
}

const remote = z.object({
  ...identity,
  transport: z.literal('streamable-http'),
  url: z.url().max(2048).refine((value) => {
    if (!URL.canParse(value))
      return false
    const url = new URL(value)
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password
  }, 'Expected an HTTPS address without credentials'),
  authentication: z.enum(['none', 'bearer', 'oauth']),
}).strict()

const platform = z.enum(['linux-x64', 'linux-arm64', 'windows-x64', 'windows-arm64', 'macos-x64', 'macos-arm64'])
const bundled = z.object({
  ...identity,
  transport: z.literal('stdio'),
  interactive: z.literal(true).optional(),
  executables: z.partialRecord(platform, extensionPathSchema).refine((files) => {
    const entries = Object.entries(files)
    return entries.length > 0 && entries.every(([key, path]) => path.startsWith(`bin/${key}/`)
      && (key.startsWith('windows-') ? /^[\w-]+\.exe$/i : /^[\w-]+$/).test(path.slice(`bin/${key}/`.length)))
  }, 'Expected a native executable under bin/<platform>/'),
  args: z.array(z.string()).max(0),
}).strict()

export const extensionMcpConnectorContributionSchema = z.discriminatedUnion('transport', [remote, bundled])
export type ExtensionMcpConnectorContribution = z.infer<typeof extensionMcpConnectorContributionSchema>
export type ExtensionMcpStdio = z.infer<typeof bundled>
export type ExtensionMcpRemote = z.infer<typeof remote>

export function extensionMcpExecutable(definition: ExtensionMcpStdio, os: string, arch: string): string | undefined {
  const system = os === 'win32' ? 'windows' : os === 'darwin' ? 'macos' : os === 'linux' ? 'linux' : null
  const key = platform.safeParse(`${system}-${arch}`)
  return key.success ? definition.executables[key.data] : undefined
}
