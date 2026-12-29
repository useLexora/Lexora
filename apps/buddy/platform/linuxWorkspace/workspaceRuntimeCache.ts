import type { CachedRuntimeArchive, WorkspaceRuntimeCache, WorkspaceRuntimeCacheEntry, WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { compareReleaseVersions, releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { verifyReleaseAsset } from '../network/releaseAssets.ts'
import { checkRuntimeCacheDirectory, readBundledDigest, readCachedAsset } from './workspaceRuntimeDownload.ts'

interface RuntimeCacheLocation {
  directory: string
  checksumDirectory: string
  developmentDirectory?: string
  version: string
}

async function cacheFile(path: string) {
  try {
    return await lstat(path)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw error
    return null
  }
}

async function inspectArchive({ directory, checksumDirectory, developmentDirectory, version }: RuntimeCacheLocation, target: WorkspaceRuntimeTarget): Promise<WorkspaceRuntimeCacheEntry> {
  const name = workspaceRuntimeArtifactName(version, target)
  const development = developmentDirectory && await readBundledDigest(developmentDirectory, name)
  const metadata = join(directory, `${name}.json`)
  const asset = await readCachedAsset(metadata, version, name)
  const bundled = development ?? await readBundledDigest(checksumDirectory, name)
  const verification = bundled ? 'bundled' : asset ? 'release' : null
  if (!asset)
    return { target, verification, bytes: 0, status: await cacheFile(metadata) ? 'invalid' : 'missing' }

  const path = join(directory, `${asset.sha256}.tar.gz`)
  const info = await cacheFile(path)
  if (!info)
    return { target, verification, bytes: 0, status: 'missing' }
  if (!info.isFile())
    return { target, verification, bytes: 0, status: 'invalid' }
  const valid = (!bundled || asset.sha256 === bundled) && await verifyReleaseAsset(path, asset)
  return { target, verification, bytes: info.size, archiveDigest: asset.sha256, status: valid ? 'verified' : 'invalid' }
}

async function cachedArchives(directory: string, version: string, onlyTarget?: WorkspaceRuntimeTarget) {
  const filenames = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return []
    throw error
  })
  const candidates = filenames.flatMap((filename) => {
    const match = /^lexora-workspace-runtime-(.+)-(linux-x64|linux-arm64)\.tar\.gz\.json$/.exec(filename)
    const parsed = match && releaseVersionSchema.safeParse(match[1])
    const target = workspaceRuntimeTargets.find(target => target === match?.[2])
    return parsed?.success && target && (!onlyTarget || target === onlyTarget) && compareReleaseVersions(parsed.data, version) <= 0
      ? [{ target, version: parsed.data, filename }]
      : []
  })
  const archives = []
  for (const item of candidates.sort((a, b) => compareReleaseVersions(b.version, a.version))) {
    const { target, filename, version } = item
    const name = workspaceRuntimeArtifactName(version, target)
    const asset = await readCachedAsset(join(directory, filename), version, name).catch(() => null)
    if (!asset)
      continue
    const info = await cacheFile(join(directory, `${asset.sha256}.tar.gz`)).catch(() => null)
    if (!info?.isFile() || info.size !== asset.size)
      continue
    archives.push({ target, asset })
  }
  return archives
}

export async function cachedRuntime(directory: string, recommended: string, target: WorkspaceRuntimeTarget) {
  await checkRuntimeCacheDirectory(directory)
  for (const { asset } of await cachedArchives(directory, recommended, target)) {
    const archive = join(directory, `${asset.sha256}.tar.gz`)
    if (await verifyReleaseAsset(archive, asset))
      return { release: { version: asset.version, target, sha256: asset.sha256 }, getArchive: async () => archive, size: asset.size }
  }
}

export async function inspectWorkspaceRuntimeCache(options: RuntimeCacheLocation): Promise<WorkspaceRuntimeCache> {
  const version = releaseVersionSchema.parse(options.version)
  await checkRuntimeCacheDirectory(options.directory)
  const entries = await Promise.all(workspaceRuntimeTargets.map(async (target): Promise<WorkspaceRuntimeCacheEntry> => {
    try {
      return await inspectArchive(options, target)
    }
    catch {
      return { target, status: 'unavailable', verification: null, bytes: 0 }
    }
  }))
  const previous: CachedRuntimeArchive[] = []
  const seen = new Set(entries.map(entry => entry.archiveDigest))
  const ready = new Set(entries.filter(entry => entry.status === 'verified').map(entry => entry.target))
  for (const { target, asset } of await cachedArchives(options.directory, version)) {
    if (asset.version === version || seen.has(asset.sha256))
      continue
    seen.add(asset.sha256)
    const verified = !ready.has(target) && await verifyReleaseAsset(join(options.directory, `${asset.sha256}.tar.gz`), asset)
    if (verified)
      ready.add(target)
    previous.push({ target, version: asset.version, archiveDigest: asset.sha256, bytes: asset.size, verified })
  }
  return { version, entries, previous }
}

export async function clearWorkspaceRuntimeArchive(options: RuntimeCacheLocation & { target: WorkspaceRuntimeTarget, archiveDigest: string, archiveVersion?: string }) {
  const { directory, target, archiveDigest } = options
  const current = releaseVersionSchema.parse(options.version)
  const version = releaseVersionSchema.parse(options.archiveVersion ?? current)
  await checkRuntimeCacheDirectory(directory)
  const name = workspaceRuntimeArtifactName(version, target)
  const asset = await readCachedAsset(join(directory, `${name}.json`), version, name)
  if (!asset || asset.sha256 !== archiveDigest || compareReleaseVersions(version, current) > 0)
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  const path = join(directory, `${archiveDigest}.tar.gz`)
  const info = await cacheFile(path)
  if (!info?.isFile())
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  await unlink(path)
}
