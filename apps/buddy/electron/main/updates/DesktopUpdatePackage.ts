import type { ReleaseAsset, ReleaseRoute } from '../../../platform/network/releaseAssets'
import type { DownloadSettings } from '../../../shared/network/downloadSettings'
import type { DesktopDistribution, DesktopPackageFormat } from '../../shared/desktopDistribution'
import type { GithubRelease } from '../desktopUpdateService'
import type { DesktopUpdateDelta } from './DesktopUpdateDelta'
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DownloadRouteError } from '../../../platform/network/downloadBytes'
import { downloadReleaseAssetFromRoute, selectReleaseAsset, verifyReleaseAsset, writeVerifiedReleaseAsset } from '../../../platform/network/releaseAssets'
import { downloadRoutes } from '../../../shared/network/downloadMirrors'
import { desktopUpdateArtifactName } from '../../shared/desktopDistribution'
import { desktopVersionSchema } from '../../shared/desktopUpdates'
import { REPOSITORY_URL } from '../../shared/productLinks'
import { findDeltaBase, rebuildDesktopUpdate } from './DesktopUpdateDelta'

export { releaseAssetSchema as desktopUpdatePackageSchema, verifyReleaseAsset as verifyDesktopUpdatePackage } from '../../../platform/network/releaseAssets'
export type DesktopUpdatePackage = ReleaseAsset

export function selectDesktopUpdatePackage(release: GithubRelease, version: string, architecture: DesktopDistribution['architecture'], format: DesktopPackageFormat): DesktopUpdatePackage | null {
  desktopVersionSchema.parse(version)
  if (!['x64', 'arm64'].includes(architecture))
    return null
  return selectReleaseAsset(release, version, desktopUpdateArtifactName(format, architecture, version), REPOSITORY_URL)
}

export async function downloadDesktopUpdatePackage(options: {
  directory: string
  update: DesktopUpdatePackage
  get: ReleaseRoute['get']
  delta?: DesktopUpdateDelta
  settings?: DownloadSettings
  signal: AbortSignal
  progress: (percent: number, received: number, total?: number) => void
}): Promise<string> {
  const { directory, update, get, signal, progress } = options
  const pending = join(directory, 'pending')
  await mkdir(pending, { recursive: true })
  if ((await lstat(directory)).isSymbolicLink() || (await lstat(pending)).isSymbolicLink())
    throw new Error('UPDATE_CACHE_INVALID')
  const destination = join(pending, update.name)
  if (await verifyReleaseAsset(destination, update)) {
    signal.throwIfAborted()
    return destination
  }
  const temporary = `${destination}.download`
  await rm(temporary, { force: true })
  const delta = options.delta
  const base = delta && await findDeltaBase(delta, pending)
  signal.throwIfAborted()
  if (delta && base) {
    const scratch = await mkdtemp(join(directory, '.delta-'))
    try {
      const bytes = rebuildDesktopUpdate({
        directory: scratch,
        base,
        delta,
        update,
        get,
        signal,
        progress,
        download: (asset, path, report) => downloadFromRoutes(asset, path, get, signal, options.settings, report),
      })
      return await writeVerifiedReleaseAsset({ destination, temporary, update, signal }, bytes)
    }
    catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof DownloadRouteError) && (error as NodeJS.ErrnoException).code !== 'ENOSPC')
        throw error
    }
    finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
  await downloadFromRoutes(update, destination, get, signal, options.settings, progress)
  return destination
}

async function downloadFromRoutes(update: ReleaseAsset, destination: string, get: ReleaseRoute['get'], signal: AbortSignal, settings?: DownloadSettings, progress?: (percent: number, received: number) => void) {
  const temporary = `${destination}.download`
  const routes = downloadRoutes(update.url, settings)
  let failure: unknown
  for (const [index, route] of routes.entries()) {
    signal.throwIfAborted()
    try {
      await downloadReleaseAssetFromRoute({ destination, temporary, route, update, get, signal, progress, direct: index === routes.length - 1 })
      return route
    }
    catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof DownloadRouteError))
        throw error
      const code = error.kind === 'integrity' ? 'UPDATE_PACKAGE_INVALID' : error.kind === 'url' ? 'UPDATE_DOWNLOAD_URL_INVALID' : 'UPDATE_DOWNLOAD_FAILED'
      failure = error.kind === 'network' ? error.cause : error.kind === 'timeout' ? new DOMException('UPDATE_DOWNLOAD_TIMEOUT', 'TimeoutError') : new Error(code, { cause: error })
    }
  }
  throw failure
}
