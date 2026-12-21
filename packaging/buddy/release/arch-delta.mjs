import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { rebuildArchPackage } from '../../../apps/buddy/electron/main/updates/archDelta.ts'
import { archDeltaName, MAX_UPDATE_DELTA_RATIO } from '../../../apps/buddy/electron/shared/desktopDistribution.ts'
import { compareLexoraVersions, parseLexoraVersion } from '../../release/version.mjs'
import { writeError, writeOutput } from '../../shared/cli-output.mjs'
import { desktopArtifact, desktopArtifactName } from './artifacts.mjs'
import { downloadGithubReleaseAsset, listGithubReleases } from './github-release-download.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { resolveBuildTarget } from './targets.mjs'

async function sha256(bytes) {
  const hash = createHash('sha256')
  for await (const chunk of bytes)
    hash.update(chunk)
  return hash.digest('hex')
}

export async function buildArchDelta(base, target, directory) {
  const baseHash = await sha256(createReadStream(base))
  const previous = join(directory, 'previous.tar')
  const current = join(directory, 'current.tar')
  const patch = join(directory, 'patch.zst')
  const run = args => execFileSync('/usr/bin/zstd', ['-q', ...args], { env: {} })
  run(['-d', base, '-o', previous])
  run(['-d', target.path, '-o', current])
  run([`--patch-from=${previous}`, '-M1536MB', '-3', '-T1', current, '-o', patch])
  if ((await stat(patch)).size >= (await stat(target.path)).size * MAX_UPDATE_DELTA_RATIO) {
    writeOutput(`Skipping oversized delta for ${target.name}`)
    return
  }
  const rebuilt = rebuildArchPackage(base, patch, directory, AbortSignal.timeout(120_000))
  if (await sha256(rebuilt) !== await sha256(createReadStream(target.path)))
    throw new Error(`Arch delta did not reproduce ${target.name}`)
  const name = archDeltaName(target.name, baseHash)
  await rename(patch, join(dirname(target.path), name))
  writeOutput(`Verified Arch delta: ${name}`)
}

function previousRelease(metadata, releases) {
  const candidates = []
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith('v') || (release.prerelease && !metadata.prerelease))
      continue
    const version = release.tag_name.slice(1)
    try {
      if ((parseLexoraVersion(version).beta !== null) === release.prerelease && compareLexoraVersions(version, metadata.version) < 0)
        candidates.push({ version, assets: release.assets })
    }
    catch {}
  }
  return candidates.sort((a, b) => compareLexoraVersions(b.version, a.version))[0]
}

async function main() {
  const metadata = readBuddyProductMetadata()
  const platform = resolveBuildTarget()
  const target = desktopArtifact(platform, 'pacman')
  const previous = previousRelease(metadata, await listGithubReleases(metadata.releaseRepo))
  if (!previous)
    return
  const release = `https://github.com/${metadata.releaseRepo}/releases/download/v${previous.version}`
  const name = desktopArtifactName(platform, 'pacman', previous.version)
  const asset = previous.assets.find(item => item.name === name)
  if (!asset)
    return
  const bytes = await downloadGithubReleaseAsset(release, name, { timeoutMs: 300_000 })
  if (asset.state !== 'uploaded' || asset.browser_download_url !== `${release}/${name}` || bytes.length !== asset.size || asset.digest !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`)
    throw new Error(`Previous Arch asset did not match its release: ${name}`)
  const directory = await mkdtemp(join(dirname(target.path), '.delta-'))
  try {
    const base = join(directory, name)
    await writeFile(base, bytes)
    await buildArchDelta(base, target, directory)
  }
  finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    writeError(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
