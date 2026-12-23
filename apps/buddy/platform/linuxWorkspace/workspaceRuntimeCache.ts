import type { CachedRuntimeArchive, WorkspaceRuntimeCache, WorkspaceRuntimeCacheEntry, WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { compareReleaseVersions, releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { verifyReleaseAsset } from '../network/releaseAssets.ts'
import { compatibleReleases, publishedRuntime } from './workspaceRuntimeCatalog.ts'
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
  const published = development ? undefined : publishedRuntime(version, target)
  const asset = published ?? await readCachedAsset(metadata, version, name)
  const bundled = development ?? published?.sha256 ?? await readBundledDigest(checksumDirectory, name)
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

async function previousArchives({ directory, version }: RuntimeCacheLocation, current: WorkspaceRuntimeCacheEntry[]) {
  const archives: CachedRuntimeArchive[] = []
  const seen = new Set(current.map(entry => entry.archiveDigest))
  const filenames = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return []
    throw error
  })
  const files = new Set(filenames)
  for (const target of workspaceRuntimeTargets) {
    for (const release of compatibleReleases(version, target)) {
      const { sha256 } = release
      if (seen.has(sha256) || !files.has(`${sha256}.tar.gz`))
        continue
      const asset = publishedRuntime(release.version, target)!
      const path = join(directory, `${sha256}.tar.gz`)
      const info = await cacheFile(path).catch(() => null)
      if (!info?.isFile())
        continue
      seen.add(sha256)
      const compatible = await verifyReleaseAsset(path, asset).catch(() => false)
      archives.push({ target, version: release.version, archiveDigest: sha256, bytes: info.size, ...compatible && { compatible: true } })
    }
  }
  const candidates = filenames.flatMap((filename) => {
    const match = /^lexora-workspace-runtime-(.+)-(linux-x64|linux-arm64)\.tar\.gz\.json$/.exec(filename)
    const parsed = match && releaseVersionSchema.safeParse(match[1])
    const target = workspaceRuntimeTargets.find(target => target === match?.[2])
    return parsed?.success && target && compareReleaseVersions(parsed.data, version) < 0
      ? [{ target, version: parsed.data, filename }]
      : []
  })
  for (const item of candidates) {
    const { target, filename, version } = item
    const name = workspaceRuntimeArtifactName(version, target)
    const asset = await readCachedAsset(join(directory, filename), version, name).catch(() => null)
    if (!asset || seen.has(asset.sha256))
      continue
    const info = await cacheFile(join(directory, `${asset.sha256}.tar.gz`)).catch(() => null)
    if (!info?.isFile() || info.size !== asset.size)
      continue
    seen.add(asset.sha256)
    archives.push({ target, version, archiveDigest: asset.sha256, bytes: info.size })
  }
  return archives.sort((a, b) => compareReleaseVersions(b.version, a.version))
}

export async function cachedCompatibleRuntime(directory: string, recommended: string, target: WorkspaceRuntimeTarget) {
  await checkRuntimeCacheDirectory(directory)
  const current = publishedRuntime(recommended, target)
  const candidates = compatibleReleases(recommended, target)
  if (current)
    candidates.unshift({ version: recommended, target, sha256: current.sha256 })
  for (const release of candidates) {
    const pin = publishedRuntime(release.version, target)!
    const archive = join(directory, `${pin.sha256}.tar.gz`)
    if (await verifyReleaseAsset(archive, pin))
      return { release, archive, size: pin.size }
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
  return { version, entries, previous: await previousArchives(options, entries) }
}

export async function clearWorkspaceRuntimeArchive(options: RuntimeCacheLocation & { target: WorkspaceRuntimeTarget, archiveDigest: string, archiveVersion?: string }) {
  const { directory, target, archiveDigest } = options
  const current = releaseVersionSchema.parse(options.version)
  const version = releaseVersionSchema.parse(options.archiveVersion ?? current)
  const { entries, previous } = await inspectWorkspaceRuntimeCache(options)
  const selected = version === current
    ? entries.some(item => item.target === target && item.archiveDigest === archiveDigest)
    : previous?.some(item => item.target === target && item.version === version && item.archiveDigest === archiveDigest)
  if (!selected || !/^[a-f0-9]{64}$/.test(archiveDigest))
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  const path = join(directory, `${archiveDigest}.tar.gz`)
  const info = await cacheFile(path)
  if (!info?.isFile())
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  await unlink(path)
}
