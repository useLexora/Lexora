import type { DownloadSettings } from '../../shared/network/downloadSettings.ts'
import type { WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import type { ReleaseAsset } from '../network/releaseAssets.ts'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { downloadRoutes } from '../../shared/network/downloadMirrors.ts'
import { RELEASES_API, REPOSITORY_URL } from '../../shared/releases/repository.ts'
import { releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName } from '../../shared/releases/workspaceRuntime.ts'
import { downloadBytes, DownloadRouteError } from '../network/downloadBytes.ts'
import { downloadReleaseAssetFromRoute, releaseAssetSchema, selectReleaseAsset, verifyReleaseAsset, writeVerifiedReleaseAsset } from '../network/releaseAssets.ts'

export type RuntimeDownloadSettings = DownloadSettings | (() => Promise<DownloadSettings>)

type Request = (url: string, init: { signal: AbortSignal, headers?: Record<string, string> }) => Promise<Response>

export async function readCachedAsset(path: string, version: string, name: string) {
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

export async function checkRuntimeCacheDirectory(directory: string) {
  for (const path of [dirname(directory), directory]) {
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT')
        throw error
    })
    if (entry && !entry.isDirectory())
      throw new Error('WSL_RUNTIME_CACHE_INVALID')
  }
}

async function prepareCacheDirectory(directory: string) {
  await checkRuntimeCacheDirectory(directory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory())
    throw new Error('WSL_RUNTIME_CACHE_INVALID')
}

async function cacheAsset(directory: string, asset: ReleaseAsset) {
  const temporary = join(directory, `.${randomUUID()}.json`)
  try {
    await writeFile(temporary, JSON.stringify(asset), { flag: 'wx', mode: 0o600 })
    await rename(temporary, join(directory, `${asset.name}.json`))
  }
  finally {
    await rm(temporary, { force: true })
  }
}

async function resolveCachedAsset(directory: string, version: string, name: string, get: Request, signal: AbortSignal, expectedDigest?: string | null) {
  await prepareCacheDirectory(directory)
  const cached = await readCachedAsset(join(directory, `${name}.json`), version, name)
  if (cached && (!expectedDigest || cached.sha256 === expectedDigest))
    return cached
  const asset = await fetchAsset(version, name, get, signal)
  if (expectedDigest && asset.sha256 !== expectedDigest)
    throw new Error('WSL_LOCAL_VERIFICATION_UNAVAILABLE')
  await cacheAsset(directory, asset)
  return asset
}

export async function readBundledDigest(directory: string, name: string) {
  const path = join(directory, `${name}.sha256`)
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return null
    throw error
  })
  if (!info)
    return null
  if (info.isFile() && info.size <= 512) {
    const content = (await readFile(path, 'utf8')).trimEnd()
    const digest = content.slice(0, 64)
    if (/^[0-9a-f]{64}$/.test(digest) && content === `${digest}  ${name}`)
      return digest
  }
  throw new Error('WSL_LOCAL_VERIFICATION_UNAVAILABLE')
}

async function* localArchiveBytes(archive: string, signal: AbortSignal) {
  try {
    yield* createReadStream(archive, { signal })
  }
  catch (cause) {
    signal.throwIfAborted()
    throw new Error('WSL_LOCAL_PACKAGE_INVALID', { cause })
  }
}

export async function importWorkspaceRuntimeArchive(options: {
  directory: string
  checksumDirectory: string
  getVerification?: Request
  archive: string
  progress?: (percent: number) => void
  version: string
  target: WorkspaceRuntimeTarget
  signal: AbortSignal
}) {
  const { directory, archive, signal, target } = options
  signal.throwIfAborted()
  const version = releaseVersionSchema.parse(options.version)
  const name = workspaceRuntimeArtifactName(version, target)
  const info = await lstat(archive).catch((cause) => {
    throw new Error('WSL_LOCAL_PACKAGE_INVALID', { cause })
  })
  if (!info.isFile())
    throw new Error('WSL_LOCAL_PACKAGE_INVALID')
  await checkRuntimeCacheDirectory(directory)
  const sha256 = await readBundledDigest(options.checksumDirectory, name)
    ?? (await readCachedAsset(join(directory, `${name}.json`), version, name))?.sha256
    ?? (options.getVerification && (await fetchAsset(version, name, options.getVerification, signal)).sha256)
  if (!sha256)
    throw new Error('WSL_LOCAL_VERIFICATION_UNAVAILABLE')
  const asset = releaseAssetSchema.safeParse({ version, name, size: info.size, sha256, url: `${REPOSITORY_URL}/releases/download/v${version}/${name}` })
  if (!asset.success)
    throw new Error('WSL_LOCAL_PACKAGE_INVALID')

  await prepareCacheDirectory(directory).catch(rethrowCacheError)
  const destination = join(directory, `${sha256}.tar.gz`)
  try {
    await writeVerifiedReleaseAsset({
      destination,
      temporary: join(directory, `.${randomUUID()}.import`),
      update: asset.data,
      progress: options.progress,
      signal,
    }, localArchiveBytes(archive, signal))
    await cacheAsset(directory, asset.data)
  }
  catch (error) {
    if (error instanceof DownloadRouteError && error.kind === 'integrity')
      throw new Error('WSL_LOCAL_PACKAGE_INVALID', { cause: error })
    rethrowCacheError(error)
  }
  return { release: { version, target, sha256 }, size: info.size, getArchive: async () => destination }
}

interface RuntimeDownloadOptions {
  developmentDirectory?: string
  checksumDirectory?: string
  directory: string
  version: string
  target: WorkspaceRuntimeTarget
  signal: AbortSignal
  settings?: RuntimeDownloadSettings
  progress?: (percent: number) => void
  get?: Request
}

export async function developmentRuntime(options: RuntimeDownloadOptions) {
  const { developmentDirectory, version, target } = options
  if (!developmentDirectory)
    return
  const name = workspaceRuntimeArtifactName(releaseVersionSchema.parse(version), target)
  const archive = join(developmentDirectory, name)
  const local = await lstat(archive).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT')
      throw error
  })
  if (!local)
    return
  const sha256 = await readBundledDigest(developmentDirectory, name)
  if (!sha256 || !local.isFile())
    throw new Error('WSL_LOCAL_PACKAGE_INVALID')
  return {
    release: { version, target, sha256 },
    size: local.size,
    async getArchive() {
      const cached = await importWorkspaceRuntimeArchive({ ...options, archive, checksumDirectory: developmentDirectory })
      return cached.getArchive()
    },
  }
}

export async function resolveWorkspaceRuntimeDownload(options: RuntimeDownloadOptions) {
  const { directory, signal, target } = options
  signal.throwIfAborted()
  const version = releaseVersionSchema.parse(options.version)
  const name = workspaceRuntimeArtifactName(version, target)
  const development = await developmentRuntime(options)
  if (development)
    return development
  const get: Request = options.get ?? ((url, init) => fetch(url, { ...init, redirect: 'manual' }))
  const expectedDigest = options.checksumDirectory && await readBundledDigest(options.checksumDirectory, name)
  const resolved = await resolveCachedAsset(directory, version, name, get, signal, expectedDigest).catch(rethrowCacheError)
  async function getArchive() {
    signal.throwIfAborted()
    const destination = join(directory, `${resolved.sha256}.tar.gz`)
    if (await verifyReleaseAsset(destination, resolved))
      return destination
    const settings = typeof options.settings === 'function' ? await options.settings() : options.settings
    const routes = settings ? downloadRoutes(resolved.url, settings) : [resolved.url]
    for (const [index, route] of routes.entries()) {
      const direct = index === routes.length - 1
      const temporary = join(directory, `.${randomUUID()}.download`)
      try {
        return await downloadReleaseAssetFromRoute({ get, signal, destination, temporary, update: resolved, route, direct, resumeInterrupted: true, progress: options.progress })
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
    size: resolved.size,
    getArchive: () => getArchive().catch(rethrowCacheError),
  }
}
