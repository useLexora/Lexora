import type { DownloadSettings } from '../../shared/network/downloadSettings.ts'
import type { WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import type { ReleaseAsset } from '../network/releaseAssets.ts'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { downloadRoutes } from '../../shared/network/downloadMirrors.ts'
import { RELEASES_API, REPOSITORY_URL } from '../../shared/releases/repository.ts'
import { releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName } from '../../shared/releases/workspaceRuntime.ts'
import { downloadBytes, DownloadRouteError } from '../network/downloadBytes.ts'
import { downloadReleaseAssetFromRoute, releaseAssetSchema, selectReleaseAsset, verifyReleaseAsset } from '../network/releaseAssets.ts'

type Request = (url: string, init: { signal: AbortSignal, headers?: Record<string, string> }) => Promise<Response>

async function readCachedAsset(path: string, version: string, name: string) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 8192)
      return null
    const asset = releaseAssetSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
    if (asset.success && asset.data.version === version && asset.data.name === name && asset.data.url === `${REPOSITORY_URL}/releases/download/v${version}/${name}`)
      return asset.data
    return null
  }
  catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw error
  }
}

async function fetchAsset(version: string, name: string, get: Request, signal: AbortSignal) {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of downloadBytes({
    url: `${RELEASES_API}/tags/v${version}`,
    get,
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    validateUrl: (raw) => {
      const url = new URL(raw)
      if (url.origin !== 'https://api.github.com' || url.username || url.password)
        throw new Error('WSL_RELEASE_URL_INVALID')
    },
  })) {
    size += chunk.byteLength
    if (size > 1024 * 1024)
      throw new Error('WSL_RELEASE_TOO_LARGE')
    chunks.push(chunk)
  }
  const asset = selectReleaseAsset(JSON.parse(Buffer.concat(chunks).toString('utf8')), version, name, REPOSITORY_URL)
  if (!asset)
    throw new Error('WSL_RELEASE_ASSET_UNAVAILABLE')
  return asset
}

function rethrowCacheError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code && ['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM'].includes(code))
    throw new Error('WSL_HOST_CACHE_STORAGE', { cause: error })
  throw error
}

async function resolveCachedAsset(directory: string, version: string, name: string, get: Request, signal: AbortSignal): Promise<ReleaseAsset> {
  const record = join(directory, `${name}.json`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory())
    throw new Error('WSL_RUNTIME_CACHE_INVALID')
  let asset = await readCachedAsset(record, version, name)
  if (!asset) {
    asset = await fetchAsset(version, name, get, signal)
    const temporary = join(directory, `.${randomUUID()}.json`)
    try {
      await writeFile(temporary, JSON.stringify(asset), { flag: 'wx', mode: 0o600 })
      await rename(temporary, record)
    }
    finally {
      await rm(temporary, { force: true })
    }
  }
  return asset
}

export async function resolveWorkspaceRuntimeDownload(options: {
  directory: string
  version: string
  target: WorkspaceRuntimeTarget
  signal: AbortSignal
  settings?: DownloadSettings
  get?: Request
}) {
  const { directory, signal, target } = options
  signal.throwIfAborted()
  const version = releaseVersionSchema.parse(options.version)
  const name = workspaceRuntimeArtifactName(version, target)
  const get: Request = options.get ?? ((url, init) => fetch(url, { ...init, redirect: 'manual' }))
  const resolved = await resolveCachedAsset(directory, version, name, get, signal).catch(rethrowCacheError)
  async function getArchive() {
    signal.throwIfAborted()
    const destination = join(directory, `${resolved.sha256}.tar.gz`)
    if (await verifyReleaseAsset(destination, resolved))
      return destination
    const routes = options.settings ? downloadRoutes(resolved.url, options.settings) : [resolved.url]
    for (const [index, route] of routes.entries()) {
      const direct = index === routes.length - 1
      const temporary = join(directory, `.${randomUUID()}.download`)
      try {
        return await downloadReleaseAssetFromRoute({ get, signal, destination, temporary, update: resolved, route, direct, resumeInterrupted: true, progress: () => {} })
      }
      catch (error) {
        signal.throwIfAborted()
        if (direct || !(error instanceof DownloadRouteError))
          throw error
      }
    }
    throw new Error('WSL_RELEASE_ASSET_UNAVAILABLE')
  }
  return {
    release: { version, target, sha256: resolved.sha256 },
    getArchive: () => getArchive().catch(rethrowCacheError),
  }
}
