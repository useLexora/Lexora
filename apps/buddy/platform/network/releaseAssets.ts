import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { z } from 'zod'
import { releaseVersionSchema } from '../../shared/releases/version.ts'
import { downloadBytes, DownloadRouteError } from './downloadBytes.ts'

const assetSchema = z.object({
  name: z.string(),
  browser_download_url: z.url(),
  digest: z.string().regex(/^sha256:[a-f\d]{64}$/),
  size: z.number().int().positive().max(1_000_000_000),
  state: z.literal('uploaded'),
})

export const releaseAssetSchema = z.object({
  version: releaseVersionSchema,
  name: z.string().max(255),
  url: z.url().max(2048),
  sha256: z.string().regex(/^[a-f\d]{64}$/),
  size: z.number().int().positive().max(1_000_000_000),
}).strict()

export type ReleaseAsset = z.infer<typeof releaseAssetSchema>

export function selectReleaseAsset(input: unknown, version: string, name: string, repositoryUrl: string): ReleaseAsset | null {
  const release = z.object({
    draft: z.literal(false),
    html_url: z.literal(`${repositoryUrl}/releases/tag/v${version}`),
    tag_name: z.literal(`v${version}`),
    prerelease: z.literal(version.includes('-beta.')),
    assets: z.array(z.unknown()),
  }).safeParse(input)
  if (!release.success)
    return null
  const matches = release.data.assets.filter(asset => asset && typeof asset === 'object' && 'name' in asset && asset.name === name)
  if (matches.length !== 1)
    return null
  const parsed = assetSchema.safeParse(matches[0])
  if (!parsed.success)
    return null
  const asset = parsed.data
  const url = `${repositoryUrl}/releases/download/v${version}/${name}`
  if (asset.browser_download_url !== url)
    return null
  return { version, name, url, size: asset.size, sha256: asset.digest.slice(7) }
}

export async function verifyReleaseAsset(path: string, update: ReleaseAsset): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size !== update.size)
      return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path))
      hash.update(chunk)
    return hash.digest('hex') === update.sha256
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return false
    throw error
  }
}

interface ReleaseAssetOutput {
  destination: string
  temporary: string
  update: ReleaseAsset
  signal: AbortSignal
  progress?: (percent: number, received: number) => void
}

export interface ReleaseRoute {
  route: string
  direct: boolean
  get: (url: string, init: { signal: AbortSignal, headers?: Record<string, string> }) => Promise<Response>
  signal: AbortSignal
  update: ReleaseAsset
}

interface ReleaseDownload extends ReleaseAssetOutput, ReleaseRoute {
  resumeInterrupted?: boolean
}

function releaseRequest({ route, direct, signal }: ReleaseRoute) {
  const allowedOrigins = new Set(['https://github.com', 'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com', new URL(route).origin])
  return {
    url: route,
    signal,
    timeoutMs: direct ? 30_000 : 15_000,
    validateUrl: (raw: string) => {
      const target = new URL(raw)
      if (target.protocol !== 'https:' || target.username || target.password || !allowedOrigins.has(target.origin))
        throw new Error('UPDATE_DOWNLOAD_URL_INVALID')
    },
  }
}

export async function* downloadReleaseRange(options: ReleaseRoute, start: number, end: number) {
  const { get, update } = options
  let received = 0
  for await (const chunk of downloadBytes({
    ...releaseRequest(options),
    get: (url, init) => get(url, { ...init, headers: { 'Accept-Encoding': 'identity', 'Range': `bytes=${start}-${end - 1}` } }),
    validateResponse(response) {
      if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${start}-${end - 1}/${update.size}`
        || (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity') {
        throw new DownloadRouteError('integrity')
      }
    },
  })) {
    received += chunk.byteLength
    if (received > end - start)
      throw new DownloadRouteError('integrity')
    yield chunk
  }
  if (received !== end - start)
    throw new DownloadRouteError('integrity')
}

async function* releaseBytes(options: ReleaseDownload) {
  const { update, get, signal, resumeInterrupted } = options
  const request = releaseRequest(options)
  let received = 0
  for (let attempt = 0; ; attempt++) {
    const start = received
    let skip = 0
    let end = update.size
    try {
      for await (let chunk of downloadBytes({
        ...request,
        get: (url, init) => get(url, resumeInterrupted
          ? { ...init, headers: { 'Accept-Encoding': 'identity', ...(start ? { Range: `bytes=${start}-` } : {}) } }
          : init),
        validateResponse: (response) => {
          if (!resumeInterrupted)
            return
          if (response.status === 200) {
            skip = start
            return
          }
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
          if (!start || response.status !== 206 || (response.headers.get('content-encoding') ?? 'identity').toLowerCase() !== 'identity'
            || !range || Number(range[1]) !== start || Number(range[3]) !== update.size
            || Number(range[2]) < start || Number(range[2]) >= update.size) {
            throw new DownloadRouteError('integrity')
          }
          end = Number(range[2]) + 1
        },
      })) {
        if (skip) {
          const skipped = Math.min(skip, chunk.byteLength)
          chunk = chunk.subarray(skipped)
          skip -= skipped
        }
        received += chunk.byteLength
        if (received > end)
          throw new DownloadRouteError('integrity')
        if (chunk.byteLength)
          yield chunk
      }
      if (received === update.size)
        return
      if (!resumeInterrupted || received === start || attempt >= 8)
        throw new DownloadRouteError('integrity')
    }
    catch (error) {
      signal.throwIfAborted()
      if (!resumeInterrupted || attempt >= 8 || received === start || received === update.size
        || !(error instanceof DownloadRouteError) || (error.kind !== 'network' && error.kind !== 'timeout')) {
        throw error
      }
    }
  }
}

export function downloadReleaseAssetFromRoute(options: ReleaseDownload): Promise<string> {
  return writeVerifiedReleaseAsset(options, releaseBytes(options))
}

export async function writeVerifiedReleaseAsset(
  options: ReleaseAssetOutput,
  bytes: AsyncIterable<Uint8Array>,
): Promise<string> {
  const { destination, temporary, update, signal, progress } = options
  const file = await open(temporary, 'wx', 0o600)
  try {
    let received = 0
    let previousPercent = 0
    progress?.(0, 0)
    for await (const value of bytes) {
      signal.throwIfAborted()
      received += value.byteLength
      if (received > update.size)
        throw new DownloadRouteError('integrity')
      await file.writeFile(value)
      const percent = Math.min(99, Math.floor(received * 100 / update.size))
      if (percent !== previousPercent) {
        previousPercent = percent
        progress?.(percent, received)
      }
    }
    if (received !== update.size)
      throw new DownloadRouteError('integrity')
    signal.throwIfAborted()
    await file.sync()
    await file.close()
    if (!await verifyReleaseAsset(temporary, update))
      throw new DownloadRouteError('integrity')
    signal.throwIfAborted()
    await rename(temporary, destination)
    return destination
  }
  finally {
    await file.close()
    await rm(temporary, { force: true })
  }
}
