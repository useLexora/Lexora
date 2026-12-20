import type { WorkspaceRuntimeCache, WorkspaceRuntimeCacheEntry, WorkspaceRuntimeTarget } from '../../shared/releases/workspaceRuntime.ts'
import { lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { releaseVersionSchema } from '../../shared/releases/version.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../shared/releases/workspaceRuntime.ts'
import { verifyReleaseAsset } from '../network/releaseAssets.ts'
import { checkRuntimeCacheDirectory, readBundledDigest, readCachedAsset } from './workspaceRuntimeDownload.ts'

interface RuntimeCacheLocation {
  directory: string
  checksumDirectory: string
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

async function inspectArchive({ directory, checksumDirectory, version }: RuntimeCacheLocation, target: WorkspaceRuntimeTarget): Promise<WorkspaceRuntimeCacheEntry> {
  const name = workspaceRuntimeArtifactName(version, target)
  const metadata = join(directory, `${name}.json`)
  const asset = await readCachedAsset(metadata, version, name)
  const bundled = await readBundledDigest(checksumDirectory, name)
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
  return { version, entries }
}

export async function clearWorkspaceRuntimeArchive(options: RuntimeCacheLocation & { target: WorkspaceRuntimeTarget, archiveDigest: string }) {
  const { directory, target, archiveDigest } = options
  const version = releaseVersionSchema.parse(options.version)
  await checkRuntimeCacheDirectory(directory)
  const name = workspaceRuntimeArtifactName(version, target)
  const asset = await readCachedAsset(join(directory, `${name}.json`), version, name)
  if (!asset || asset.sha256 !== archiveDigest)
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  const path = join(directory, `${asset.sha256}.tar.gz`)
  const info = await cacheFile(path)
  if (!info?.isFile())
    throw new Error('WSL_RUNTIME_CACHE_CHANGED')
  await unlink(path)
}
