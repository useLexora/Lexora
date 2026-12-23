import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { CPU_ARCHITECTURE, OPERATING_SYSTEM } from '../../../apps/buddy/shared/platform/identifiers.ts'
import { workspaceRuntimeTargets } from '../../../apps/buddy/shared/releases/workspaceRuntime.ts'
import { writeError, writeOutput } from '../../shared/cli-output.mjs'
import { desktopArtifact, workspaceRuntimeArtifact } from './artifacts.mjs'
import { prepareElectronDownload } from './electron-download.mjs'
import { notarizeMacosArtifact, requireMacosSigningEnvironment } from './macos.mjs'
import { resolveBuddyOutputPaths } from './output-paths.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { requireNativeBuildTarget, requirePackageFormat, resolveBuildTarget } from './targets.mjs'
import { verifyElectronBundle } from './verify-electron-bundle.mjs'
import { verifyDesktopDirectory, verifyLinuxPackage } from './verify-package.mjs'

async function main() {
  const repoRoot = resolve(import.meta.dirname, '../../..')
  const { values } = parseArgs({ options: { target: { type: 'string' }, format: { type: 'string' } } })
  const target = values.format
  if (!target)
    throw new Error('Usage: package-desktop.mjs --format deb|rpm|pacman|nsis|windows-zip|dmg|macos-zip [--target <os-architecture>]')
  const platform = resolveBuildTarget(values.target)
  requireNativeBuildTarget(platform)
  requirePackageFormat(platform, target)
  if (['dmg', 'macos-zip'].includes(target))
    requireMacosSigningEnvironment()

  const errors = verifyElectronBundle()
  if (errors.length)
    throw new Error(errors.join('\n'))
  const paths = resolveBuddyOutputPaths(repoRoot)
  const metadata = readBuddyProductMetadata(repoRoot)
  const artifact = desktopArtifact(platform, target, { cwd: repoRoot, metadata })
  if (platform.platform === OPERATING_SYSTEM.Windows && metadata.workspaceRuntimeAssets) {
    mkdirSync(paths.artifacts.workspaceRuntime, { recursive: true })
    for (const id of workspaceRuntimeTargets) {
      const { name, path } = workspaceRuntimeArtifact(id, { metadata })
      writeFileSync(`${path}.sha256`, `${metadata.workspaceRuntimeAssets[id].sha256}  ${name}\n`)
    }
  }
  const artifactDirectory = paths.artifacts[artifact.directory]
  await prepareElectronDownload()
  rmSync(paths.package.desktop, { force: true, recursive: true })
  rmSync(artifact.path, { force: true })
  mkdirSync(artifactDirectory, { recursive: true })

  const require = createRequire(join(paths.buddyRoot, 'package.json'))
  const result = spawnSync(process.execPath, [
    require.resolve('electron-builder/cli.js'),
    '--config',
    'electron-builder.config.cjs',
    `--${platform.builderPlatform}`,
    ['windows-zip', 'macos-zip'].includes(target) ? 'zip' : target,
    ...(target === 'dmg' ? ['zip'] : []),
    `--${platform.architecture}`,
    '--publish',
    'never',
  ], { cwd: paths.buddyRoot, env: { ...process.env, LEXORA_BUDDY_PACKAGE_FORMAT: target }, stdio: 'inherit' })
  if (result.error)
    throw result.error
  if (result.status !== 0)
    throw new Error(`electron-builder failed: ${result.status ?? result.signal}`)

  const packagePath = join(paths.package.desktop, artifact.name)
  if (target === 'dmg')
    notarizeMacosArtifact(packagePath)
  if (['nsis', 'windows-zip'].includes(target))
    verifyDesktopDirectory(join(paths.package.desktop, platform.architecture === CPU_ARCHITECTURE.X64 ? 'win-unpacked' : `win-${platform.architecture}-unpacked`), platform.id)
  else if (['dmg', 'macos-zip'].includes(target))
    verifyDesktopDirectory(join(paths.package.desktop, `mac-${platform.architecture}/lexora-buddy.app`), platform.id)
  else
    verifyLinuxPackage(target, packagePath, repoRoot, platform.id)
  renameSync(packagePath, artifact.path)
  if (target === 'nsis')
    renameSync(`${packagePath}.blockmap`, `${artifact.path}.blockmap`)
  if (target === 'dmg') {
    const zip = desktopArtifact(platform, 'macos-zip', { cwd: repoRoot })
    renameSync(join(paths.package.desktop, zip.name), zip.path)
  }
  writeOutput(artifact.path)
}

main().catch((error) => {
  writeError(error instanceof Error ? error.stack : String(error))
  process.exitCode = 1
})
