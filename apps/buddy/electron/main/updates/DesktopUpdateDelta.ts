import type { ReleaseAsset, ReleaseRoute } from '../../../platform/network/releaseAssets'
import type { DesktopDistribution } from '../../shared/desktopDistribution'
import type { GithubRelease } from '../desktopUpdateService'
import { statfs } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import buddyPackage from '../../../package.json'
import { DownloadRouteError } from '../../../platform/network/downloadBytes'
import { selectReleaseAsset, verifyReleaseAsset } from '../../../platform/network/releaseAssets'
import { archDeltaName, desktopUpdateArtifactName, MAX_UPDATE_DELTA_RATIO } from '../../shared/desktopDistribution'
import { REPOSITORY_URL } from '../../shared/productLinks'
import { rebuildArchPackage } from './archDelta'
import { planWindowsUpdate, rebuildWindowsInstaller } from './windowsBlockmap'

export type DesktopUpdateDelta
  = | { format: 'nsis', base: ReleaseAsset, oldMap: ReleaseAsset, newMap: ReleaseAsset }
    | { format: 'pacman', base: ReleaseAsset, patch: ReleaseAsset }

export function supportsIncrementalUpdates(format: DesktopDistribution['format'] | undefined) {
  return format === 'nsis' || format === 'pacman'
}

export function selectDesktopUpdateDelta({ format, architecture }: DesktopDistribution, previous: GithubRelease, release: GithubRelease, update: ReleaseAsset): DesktopUpdateDelta | undefined {
  if (!supportsIncrementalUpdates(format))
    return
  const version = previous.tag_name.slice(1)
  const base = selectReleaseAsset(previous, version, desktopUpdateArtifactName(format, architecture, version), REPOSITORY_URL)
  if (!base)
    return
  if (format === 'pacman') {
    const patch = selectReleaseAsset(release, update.version, archDeltaName(update.name, base.sha256), REPOSITORY_URL)
    if (patch && patch.size < update.size * MAX_UPDATE_DELTA_RATIO)
      return { format, base, patch }
    return
  }
  const oldMap = selectReleaseAsset(previous, version, `${base.name}.blockmap`, REPOSITORY_URL)
  const newMap = selectReleaseAsset(release, update.version, `${update.name}.blockmap`, REPOSITORY_URL)
  if (oldMap && newMap && Math.max(oldMap.size, newMap.size) <= 4 * 1024 * 1024)
    return { format, base, oldMap, newMap }
}

export async function findDeltaBase(delta: DesktopUpdateDelta, pending: string): Promise<string | undefined> {
  const { base } = delta
  const candidates = [join(pending, base.name)]
  if (delta.format === 'nsis' && process.env.LOCALAPPDATA)
    candidates.push(join(process.env.LOCALAPPDATA, `${buddyPackage.name.replace('/', '').toLowerCase()}-updater`, 'installer.exe'))
  if (delta.format === 'pacman') {
    const arch = base.name.endsWith('-aarch64.pkg.tar.zst') ? 'aarch64' : 'x86_64'
    const version = base.version.replace('-beta.', 'beta')
    candidates.push(join('/var/cache/pacman/pkg', base.name), `/var/cache/pacman/pkg/lexora-buddy-${version}-1-${arch}.pkg.tar.zst`)
  }
  for (const path of candidates) {
    if (await verifyReleaseAsset(path, base).catch(() => false))
      return path
  }
}

interface DeltaDownload {
  directory: string
  base: string
  delta: DesktopUpdateDelta
  update: ReleaseAsset
  get: ReleaseRoute['get']
  signal: AbortSignal
  progress: (percent: number, received: number, total: number) => void
  download: (asset: ReleaseAsset, path: string, progress?: (percent: number, received: number) => void) => Promise<string>
}

export async function* rebuildDesktopUpdate({ directory, base, delta, update, get, signal, progress, download }: DeltaDownload): AsyncGenerator<Uint8Array> {
  try {
    if (delta.format === 'pacman') {
      const disk = await statfs(directory)
      if (disk.bavail * disk.bsize < delta.base.size * 4 + update.size + delta.patch.size || process.availableMemory() < 1536 * 1024 * 1024)
        throw new Error('UPDATE_DELTA_RESOURCES_LOW')
      const patch = join(directory, 'patch.zst')
      await download(delta.patch, patch, (percent, received) => progress(percent, received, delta.patch.size))
      yield* rebuildArchPackage(base, patch, directory, signal)
      return
    }

    const oldMap = join(directory, 'old.blockmap')
    const newMap = join(directory, 'new.blockmap')
    await download(delta.oldMap, oldMap)
    const mapRoute = await download(delta.newMap, newMap)
    const { segments, bytes } = await planWindowsUpdate(oldMap, newMap, delta.base.size, update.size)
    let received = delta.oldMap.size + delta.newMap.size
    const total = received + bytes
    if (total >= update.size * MAX_UPDATE_DELTA_RATIO)
      throw new Error('UPDATE_DELTA_TOO_LARGE')
    const route = mapRoute.slice(0, -'.blockmap'.length)
    let previous = -1
    const advance = (length: number) => {
      received += length
      const percent = Math.min(99, Math.floor(received * 100 / total))
      if (percent !== previous || received === total) {
        progress(percent, received, total)
        previous = percent
      }
    }
    advance(0)
    yield* rebuildWindowsInstaller({ route, direct: route === update.url, update, get, signal }, base, segments, advance)
  }
  catch (cause) {
    signal.throwIfAborted()
    throw new DownloadRouteError('integrity', { cause })
  }
}
