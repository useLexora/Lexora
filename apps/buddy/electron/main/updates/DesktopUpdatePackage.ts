import type { ReleaseAsset } from '../../../platform/network/releaseAssets'
import type { DownloadSettings } from '../../../shared/network/downloadSettings'
import type { DesktopDistribution, DesktopPackageFormat } from '../../shared/desktopDistribution'
import type { GithubRelease } from '../desktopUpdateService'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DownloadRouteError } from '../../../platform/network/downloadBytes'
import { downloadReleaseAssetFromRoute, selectReleaseAsset, verifyReleaseAsset } from '../../../platform/network/releaseAssets'
import { downloadRoutes } from '../../../shared/network/downloadMirrors'
import { desktopUpdateArtifactName } from '../../shared/desktopDistribution'
import { desktopVersionSchema } from '../../shared/desktopUpdates'
import { REPOSITORY_URL } from '../../shared/productLinks'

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
  get: (url: string, init: { signal: AbortSignal }) => Promise<Response>
  settings?: DownloadSettings
  signal: AbortSignal
  progress: (percent: number, received: number) => void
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
  const routes = downloadRoutes(update.url, options.settings)
  let failure: unknown
  for (const [index, route] of routes.entries()) {
    signal.throwIfAborted()
    try {
      return await downloadReleaseAssetFromRoute({ destination, temporary, route, update, get, signal, progress, direct: index === routes.length - 1 })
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
