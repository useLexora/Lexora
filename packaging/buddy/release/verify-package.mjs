import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, normalize, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { PACKAGED_SERVICE_RESOURCES } from '../../../apps/buddy/platform/service/serviceResources.ts'
import { CPU_ARCHITECTURE, OPERATING_SYSTEM } from '../../../apps/buddy/shared/platform/identifiers.ts'
import { workspaceRuntimeArtifactName, workspaceRuntimeChecksumDirectory, workspaceRuntimeTargets } from '../../../apps/buddy/shared/releases/workspaceRuntime.ts'
import { writeOutput } from '../../shared/cli-output.mjs'
import { readBuddyReleaseMetadata } from './artifacts.mjs'
import { assertNativeExecutable, nativeHostResources, verifyNativeHostFiles } from './native-host.mjs'
import { desktopNativeVersions } from './native-version.mjs'
import { verifyNodeRuntime } from './node-runtime.mjs'
import { builtinSkills } from './platform-definition.mjs'
import { readBuddyProductMetadata } from './release-metadata.mjs'
import { verifySearchToolFiles } from './search-tools.mjs'
import { checkServiceFileModes } from './service-file-modes.mjs'
import { verifyShellSandboxFiles } from './shell-sandbox.mjs'
import { resolveBuildTarget } from './targets.mjs'

const repoRoot = resolve(import.meta.dirname, '../../..')

export function verifyDesktopResources(directory, targetId, cwd = repoRoot, verifyRelease = verifyInstalledRelease) {
  const platform = resolveBuildTarget(targetId)
  const platformId = platform.platform
  const executablePath = join(directory, platformId === OPERATING_SYSTEM.MacOS ? 'Contents/MacOS/lexora-buddy' : platformId === OPERATING_SYSTEM.Windows ? 'Lexora Buddy.exe' : 'lexora-buddy')
  assertNativeExecutable(readFileSync(executablePath), platform, executablePath)
  const resources = join(directory, platformId === OPERATING_SYSTEM.MacOS ? 'Contents/Resources' : 'resources')
  const serviceResources = join(resources, PACKAGED_SERVICE_RESOURCES)
  for (const path of ['native-host', 'native-image', 'native-pet', 'search-tools', 'service/resources/skills']) {
    if (existsSync(join(resources, path)))
      throw new Error(`Unexpected Desktop resource: ${path}`)
  }
  verifyNativeHostFiles(entry => readFileSync(join(serviceResources, entry)), platform)
  verifySearchToolFiles(entry => readFileSync(join(serviceResources, 'search-tools', entry)), platformId, platform.architecture, { signed: platformId === OPERATING_SYSTEM.MacOS })
  const skills = builtinSkills
  for (const name of skills) {
    if (!existsSync(join(serviceResources, 'skills', name, 'SKILL.md')))
      throw new Error(`Desktop is missing the built-in Skill: ${name}`)
  }
  for (const name of readdirSync(join(serviceResources, 'skills'))) {
    if (!skills.includes(name))
      throw new Error(`Unexpected built-in Skill on ${platformId}: ${name}`)
  }
  if (platformId === OPERATING_SYSTEM.Linux)
    verifyShellSandboxFiles(entry => readFileSync(join(resources, 'shell-sandbox', entry)), platform)
  else if (existsSync(join(resources, 'shell-sandbox')))
    throw new Error(`${platformId} Desktop must not contain the Linux shell sandbox`)
  if (platformId === OPERATING_SYSTEM.Linux)
    checkServiceFileModes(join(resources, 'lexora-service'))
  const { version, prerelease } = readBuddyProductMetadata(cwd)
  if (!existsSync(join(resources, 'lexora-service/utility.mjs')))
    throw new Error('Missing packaged Core utility adapter')
  const node = join(resources, 'lexora-runtime', platformId === OPERATING_SYSTEM.Windows ? 'node.exe' : 'node')
  const core = join(resources, 'lexora-service')
  verifyRelease({ manifest: join(resources, 'release-set.json'), targetId: platform.id, version, node, core })
  verifyNodeRuntime(node)
  const session = nativeHostResources(platform).find(component => component.name === 'session')
  if (!session)
    throw new Error(`Missing native session addon for ${platform.id}`)
  execFileSync(node, ['--no-global-search-paths', '-', resolve(serviceResources, session.to)], {
    cwd: core,
    input: readFileSync(new URL('check-session.mjs', import.meta.url)),
    timeout: 5_000,
    windowsHide: true,
  })
  execFileSync(node, [join(core, 'service.mjs'), '--check-runtime'], { cwd: resources, stdio: 'pipe', timeout: 30_000 })
  // Resolve from the shipped service, not the checkout running this verifier.
  for (const check of ['check-codemode.mjs', 'check-image-resize.mjs'])
    execFileSync(node, ['--no-global-search-paths', '-'], { cwd: core, input: readFileSync(new URL(check, import.meta.url)), timeout: 30_000 })
  if (prerelease)
    verifyDesktopNativeVersion(directory, executablePath, platformId, version)
  return { executablePath, resources, serviceResources }
}

function verifyInstalledRelease({ manifest, targetId, version, node, core }) {
  const release = JSON.parse(readFileSync(manifest, 'utf8'))
  if (release.target !== targetId || release.productVersion !== version)
    throw new Error('Release set target/version mismatch')
  const buildId = execFileSync(node, [join(core, 'service.mjs'), '--verify-install=full'], { cwd: core, encoding: 'utf8', timeout: 120_000 }).trim()
  if (!/^[a-f0-9]{64}$/.test(buildId) || buildId !== release.buildId)
    throw new Error('Installed release verification returned the wrong build ID')
}

function verifyPackagedRelease({ manifest, targetId, version }) {
  execFileSync(process.execPath, [join(repoRoot, 'packaging/buddy/release/product-release-set.mjs'), '--verify', manifest, targetId, version], { stdio: 'pipe', timeout: 120_000 })
}

function verifyDesktopNativeVersion(directory, executablePath, platform, version) {
  const native = desktopNativeVersions(version)
  if (platform === OPERATING_SYSTEM.MacOS) {
    for (const [key, value] of Object.entries({ CFBundleShortVersionString: native.macos.shortVersion, CFBundleVersion: native.macos.bundleVersion })) {
      const actual = execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(directory, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()
      if (actual !== value)
        throw new Error(`macOS ${key} must be ${value}`)
    }
  }
  else if (platform === OPERATING_SYSTEM.Windows) {
    const actual = JSON.parse(execFileSync('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$ErrorActionPreference = "Stop"; [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:LEXORA_VERIFY_EXECUTABLE) | Select-Object FileVersion, ProductVersion | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', env: { ...process.env, LEXORA_VERIFY_EXECUTABLE: executablePath }, timeout: 30_000 }))
    if (actual.FileVersion !== native.windows || actual.ProductVersion !== version)
      throw new Error('Windows file/product versions do not match Buddy metadata')
  }
}

export function verifyDesktopDirectory(directory, targetId, cwd = repoRoot) {
  const platform = resolveBuildTarget(targetId)
  const { executablePath, resources } = verifyDesktopResources(directory, targetId, cwd, verifyPackagedRelease)
  const require = createRequire(join(cwd, 'apps/buddy/package.json'))
  const builder = createRequire(require.resolve('electron-builder'))
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar')
  const archive = join(resources, 'app.asar')
  const entries = asar.listPackage(archive).map(entry => entry.replaceAll('\\', '/').replace(/^\//, ''))
  for (const entry of ['main/index.js', 'preload/index.cjs', 'renderer/index.html']) {
    if (!entries.includes(`.output/build/electron/${entry}`))
      throw new Error(`Desktop archive is missing ${entry}`)
  }
  for (const name of readdirSync(join(cwd, 'apps/buddy/resources/icons'), { recursive: true }).filter(name => name.endsWith('.png'))) {
    const entry = `resources/icons/${name.replaceAll('\\', '/')}`
    if (!entries.includes(entry))
      throw new Error(`Desktop archive is missing ${entry}`)
    if (!asar.extractFile(archive, normalize(entry)).equals(readFileSync(join(cwd, 'apps/buddy', entry))))
      throw new Error(`Desktop archive ${entry} does not match the source icon`)
  }
  if (entries.some(entry => entry.split('/').includes('__tests__')))
    throw new Error('Desktop archive contains test files')
  for (const entry of entries.filter(entry => entry.endsWith('.node')))
    assertNativeExecutable(asar.extractFile(archive, normalize(entry)), platform, entry)
  if (platform.platform === OPERATING_SYSTEM.Linux) {
    const seccomp = join(resources, `app.asar.unpacked/node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/${platform.architecture}/apply-seccomp`)
    assertNativeExecutable(readFileSync(seccomp), platform, 'shell seccomp helper')
  }
  const packaged = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'))
  const { version } = readBuddyReleaseMetadata(cwd)
  if (platform.platform === OPERATING_SYSTEM.Windows) {
    for (const target of workspaceRuntimeTargets) {
      const entry = join(workspaceRuntimeChecksumDirectory, `${workspaceRuntimeArtifactName(version, target)}.sha256`)
      const source = join(cwd, 'apps/buddy', entry)
      if (existsSync(source) && !asar.extractFile(archive, entry).equals(readFileSync(source)))
        throw new Error(`Packaged WSL checksum differs from the build for ${target}`)
    }
  }
  if (packaged.version !== version)
    throw new Error('Desktop version does not match Buddy metadata')
  return { executablePath, version }
}

export function verifyLinuxPackage(target, artifact, cwd = repoRoot, targetId = resolveBuildTarget().id) {
  if (!['deb', 'rpm', 'pacman'].includes(target))
    throw new Error(`Unsupported Linux package target: ${target}`)
  const directory = mkdtempSync(join(tmpdir(), 'lexora-package-'))
  try {
    execFileSync('bsdtar', ['-xf', resolve(artifact), '-C', directory])
    let metadata
    if (target === 'deb') {
      const members = readdirSync(directory)
      const control = members.find(name => /^control\.tar\./.test(name))
      const data = members.find(name => /^data\.tar\./.test(name))
      if (!control || !data)
        throw new Error('Deb control or data archive is missing')
      metadata = execFileSync('bsdtar', ['-xOf', join(directory, control), './control'], { encoding: 'utf8' })
      execFileSync('bsdtar', ['-xf', join(directory, data), '-C', directory])
    }
    else if (target === 'rpm') {
      metadata = execFileSync('rpm', ['-qp', '--queryformat', 'Package: %{NAME}\nVersion: %{VERSION}\nRelease: %{RELEASE}\nArchitecture: %{ARCH}\n[Depends: %{REQUIRENAME}\n]', resolve(artifact)], { encoding: 'utf8' })
    }
    else {
      metadata = readFileSync(join(directory, '.PKGINFO'), 'utf8')
    }
    const { version } = readBuddyReleaseMetadata(cwd)
    verifyLinuxMetadata(target, metadata, version, resolveBuildTarget(targetId))
    const result = verifyDesktopDirectory(join(directory, 'opt/lexora-buddy'), targetId, cwd)
    const { desktopName, productName } = JSON.parse(readFileSync(join(cwd, 'apps/buddy/package.json'), 'utf8'))
    const desktop = readFileSync(join(directory, `usr/share/applications/${desktopName}.desktop`), 'utf8')
    for (const entry of [`Name=${productName}`, 'Exec=/opt/lexora-buddy/lexora-buddy %U', 'Icon=lexora-buddy', `StartupWMClass=${desktopName}`]) {
      if (!desktop.split(/\r?\n/).includes(entry))
        throw new Error(`Desktop entry is missing ${entry}`)
    }
    if (!existsSync(join(directory, 'usr/share/icons/hicolor/512x512/apps/lexora-buddy.png')))
      throw new Error('Desktop package icon is missing')
    return result
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export function verifyLinuxMetadata(target, content, version, buildTarget) {
  const deb = target === 'deb'
  const rpm = target === 'rpm'
  const fields = new Map()
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(deb || rpm ? /^([^:]+):(.*)$/ : /^([^ ]+) = (.*)$/)
    if (match)
      fields.set(match[1], [...fields.get(match[1]) ?? [], match[2].trim()])
  }
  const native = desktopNativeVersions(version)
  const expected = deb
    ? { Package: 'lexora-buddy', Version: native.deb, Architecture: buildTarget.architecture === CPU_ARCHITECTURE.X64 ? 'amd64' : 'arm64' }
    : rpm
      ? { Package: 'lexora-buddy', Version: native.rpm.version, Release: native.rpm.release, Architecture: buildTarget.architecture === CPU_ARCHITECTURE.X64 ? 'x86_64' : 'aarch64' }
      : { pkgname: 'lexora-buddy', pkgver: `${native.pacman}-1`, arch: buildTarget.architecture === CPU_ARCHITECTURE.X64 ? 'x86_64' : 'aarch64' }
  for (const [key, value] of Object.entries(expected)) {
    if (fields.get(key)?.[0] !== value)
      throw new Error(`${target} ${key} must be ${value}`)
  }
  const dependencies = deb || rpm
    ? (fields.get('Depends') ?? []).flatMap(value => value.split(',').map(item => item.trim().split(/[ (]/)[0]))
    : fields.get('depend') ?? []
  const required = deb
    ? ['git', 'libcap2', 'socat', 'libgtk-3-0']
    : ['git', 'libcap', 'socat', 'which', 'gtk3']
  if (target === 'pacman')
    required.push('zstd')
  for (const dependency of required) {
    if (!dependencies.includes(dependency))
      throw new Error(`${target} dependency is missing: ${dependency}`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== '--target' || !['deb', 'rpm', 'pacman'].includes(args[1]))
    throw new Error('Usage: verify-package.mjs --target deb|rpm|pacman')
  const artifact = readBuddyReleaseMetadata().artifacts.find(entry => entry.target === args[1] && entry.targetId === resolveBuildTarget().id)
  verifyLinuxPackage(artifact.target, artifact.path)
  writeOutput(`Desktop package verified: ${artifact.name}`)
}
