import { appendFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { archDeltaName, desktopUpdateArtifactName } from '../../../apps/buddy/electron/shared/desktopDistribution.ts'
import { CPU_ARCHITECTURE } from '../../../apps/buddy/shared/platform/identifiers.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../../apps/buddy/shared/releases/workspaceRuntime.ts'
import { androidArtifact } from '../../mobile/release/apk.mjs'
import { resolveBuddyOutputPaths } from './output-paths.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { requirePackageFormat, resolveBuildTarget } from './targets.mjs'

const formats = {
  'deb': { directory: 'desktop', artifact: 'lexora-buddy-ubuntu' },
  'rpm': { directory: 'rpm', artifact: 'lexora-buddy-fedora' },
  'pacman': { directory: 'arch', artifact: 'lexora-buddy-arch' },
  'nsis': { directory: 'windows', artifact: 'lexora-buddy-windows' },
  'windows-zip': { directory: 'windows', artifact: 'lexora-buddy-windows' },
  'macos-zip': { directory: 'macos', artifact: 'lexora-buddy-macos' },
  'dmg': { directory: 'macos', artifact: 'lexora-buddy-macos' },
}

export const releasePackages = [
  { targetId: 'linux-x64', format: 'deb' },
  { targetId: 'linux-arm64', format: 'deb' },
  { targetId: 'linux-x64', format: 'rpm' },
  { targetId: 'linux-arm64', format: 'rpm' },
  { targetId: 'linux-x64', format: 'pacman' },
  { targetId: 'linux-arm64', format: 'pacman' },
  { targetId: 'win32-x64', format: 'nsis' },
  { targetId: 'win32-arm64', format: 'nsis' },
  { targetId: 'win32-x64', format: 'windows-zip' },
  { targetId: 'win32-arm64', format: 'windows-zip' },
  { targetId: 'darwin-arm64', format: 'dmg' },
  { targetId: 'darwin-arm64', format: 'macos-zip' },
]

export function desktopArtifactName(target, format, version) {
  requirePackageFormat(target, format)
  return desktopUpdateArtifactName(format, target.architecture, version)
}

export function desktopArtifact(target, format, { cwd, metadata = readBuddyProductMetadata(cwd) } = {}) {
  const { version } = metadata
  const definition = formats[format]
  const name = desktopArtifactName(target, format, version)
  const arm = target.architecture === CPU_ARCHITECTURE.ARM64 ? '-arm64' : ''
  return {
    targetId: target.id,
    target: format,
    platform: target.platform,
    directory: definition.directory,
    artifact: `${definition.artifact}${arm}`,
    name,
    path: join(resolveBuddyOutputPaths(cwd).artifacts[definition.directory], name),
  }
}

export function workspaceRuntimeArtifact(targetId, { cwd, metadata = readBuddyProductMetadata(cwd) } = {}) {
  if (!workspaceRuntimeTargets.includes(targetId))
    throw new Error(`Unsupported workspace runtime target: ${targetId}`)
  const { version, workspaceRuntimeVersion } = metadata
  const name = workspaceRuntimeArtifactName(workspaceRuntimeVersion, targetId)
  const { artifacts } = resolveBuddyOutputPaths(cwd)
  return {
    targetId,
    name,
    publish: workspaceRuntimeVersion === version,
    artifact: `lexora-workspace-runtime-${targetId}`,
    path: join(artifacts.workspaceRuntime, name),
  }
}

export function readBuddyReleaseMetadata(cwd) {
  const metadata = readBuddyProductMetadata(cwd)
  const artifacts = releasePackages.map(({ targetId, format }) => desktopArtifact(resolveBuildTarget(targetId), format, { cwd, metadata }))
  return { ...metadata, artifacts }
}

export function readLexoraReleaseMetadata(cwd, assetNames = []) {
  const desktop = readBuddyReleaseMetadata(cwd)
  const workspaces = workspaceRuntimeTargets.map(id => workspaceRuntimeArtifact(id, { cwd, metadata: desktop })).filter(artifact => artifact.publish)
  const updates = []
  for (const { target, name, path } of desktop.artifacts) {
    if (target === 'nsis')
      updates.push({ name: `${name}.blockmap`, path: `${path}.blockmap` })
    if (target === 'pacman') {
      const matches = assetNames.filter((asset) => {
        const hash = /\.from-([a-f\d]{64})\.delta\.zst$/.exec(asset)?.[1]
        return hash && asset === archDeltaName(name, hash)
      })
      if (matches.length > 1)
        throw new Error(`Multiple deltas for ${name}`)
      if (matches.length)
        updates.push({ name: matches[0], path: join(resolveBuddyOutputPaths(cwd).artifacts.arch, matches[0]) })
    }
  }
  const artifacts = [...desktop.artifacts, ...workspaces, androidArtifact(cwd), ...updates]
  return {
    ...desktop,
    artifacts,
    checksums: artifacts.map(({ name, path }) => ({ name: `${name}.sha256`, path: `${path}.sha256` })),
    checksum: { name: 'SHA256SUMS.txt', path: join(resolveBuddyOutputPaths(cwd).outputRoot, 'artifacts/SHA256SUMS.txt') },
  }
}

export function releaseAssets(metadata) {
  return [...metadata.artifacts, ...metadata.checksums, metadata.checksum]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'format': { type: 'string' }, 'github-output': { type: 'string' } } })
  if (!values.format || !values['github-output'])
    throw new Error('Usage: artifacts.mjs --format <format> --github-output <path>')
  const target = resolveBuildTarget()
  const artifact = values.format === 'workspace-runtime' ? workspaceRuntimeArtifact(target.id) : desktopArtifact(target, values.format)
  appendFileSync(values['github-output'], `name=${artifact.name}\npath=${artifact.path}\nartifact=${artifact.artifact}\n`)
  if (values.format === 'workspace-runtime')
    appendFileSync(values['github-output'], `publish=${artifact.publish}\n`)
}
