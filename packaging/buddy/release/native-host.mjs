import { execFileSync } from 'node:child_process'
import { copyFileSync, renameSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import nativeHost from '../../../apps/buddy/platform/native/nativeHost.json' with { type: 'json' }
import { OPERATING_SYSTEM } from '../../../apps/buddy/shared/platform/identifiers.ts'
import { requireNativeBuildTarget, resolveBuildTarget } from './targets.mjs'

const buddyRoot = fileURLToPath(new URL('../../../apps/buddy/', import.meta.url))

export function nativeHostResources(target) {
  return target.nativeComponents.map((name) => {
    const component = nativeHost.components[name]
    if (!component)
      throw new Error(`Missing native component definition: ${target.id} ${name}`)
    const executable = `${component.binary}${target.platform === OPERATING_SYSTEM.Windows && !component.library ? '.exe' : ''}`
    return { name, ...component, from: `${nativeHost.directory}/${target.rustTarget}/release/${executable}`, to: `${component.directory}/${executable}` }
  })
}

function installNodeAddon(component, target, targetDirectory) {
  const release = resolve(buddyRoot, targetDirectory, target.rustTarget, 'release')
  const library = target.platform === OPERATING_SYSTEM.Windows
    ? `${component.library}.dll`
    : `lib${component.library}.${target.platform === OPERATING_SYSTEM.MacOS ? 'dylib' : 'so'}`
  const destination = resolve(release, component.binary)
  // A running service can still have the previous module mapped during a rebuild.
  const temporary = `${destination}.${process.pid}.tmp`
  try {
    copyFileSync(resolve(release, library), temporary)
    renameSync(temporary, destination)
  }
  finally {
    rmSync(temporary, { force: true })
  }
}

export function prepareNativeHost(target = resolveBuildTarget(), components = nativeHostResources(target), {
  targetDirectory = nativeHost.directory,
  staticRuntime = target.platform === OPERATING_SYSTEM.Windows,
} = {}) {
  requireNativeBuildTarget(target)
  for (const component of components) {
    execFileSync('cargo', [
      'rustc',
      '--locked',
      '--release',
      '--target',
      target.rustTarget,
      '--target-dir',
      targetDirectory,
      '--manifest-path',
      component.manifest ?? nativeHost.manifest,
      '--package',
      component.package,
      ...(component.library ? ['--lib'] : ['--bin', component.binary]),
    ], {
      cwd: buddyRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...(staticRuntime && !component.library ? { RUSTFLAGS: `${process.env.RUSTFLAGS ?? ''} -C target-feature=+crt-static`.trim() } : {}),
        ...(target.minimumSystemVersion ? { MACOSX_DEPLOYMENT_TARGET: target.minimumSystemVersion } : {}),
      },
    })
    if (component.library)
      installNodeAddon(component, target, targetDirectory)
  }
}

export function verifyNativeHostFiles(readResource, target) {
  for (const { to: path } of nativeHostResources(target))
    assertNativeExecutable(readResource(path), target, path)
}

export function assertNativeExecutable(bytes, target, path) {
  const { platform, architecture } = resolveBuildTarget(target.id)
  let valid = false
  if (platform === OPERATING_SYSTEM.Linux) {
    valid = bytes.length >= 20 && bytes.toString('hex', 0, 6) === '7f454c460201'
      && bytes.readUInt16LE(18) === { x64: 62, arm64: 183 }[architecture]
  }
  else if (platform === OPERATING_SYSTEM.Windows) {
    const offset = bytes.length >= 64 ? bytes.readUInt32LE(0x3C) : -1
    valid = bytes.toString('ascii', 0, 2) === 'MZ' && offset >= 0 && offset + 6 <= bytes.length
      && bytes.readUInt32LE(offset) === 0x4550 && bytes.readUInt16LE(offset + 4) === { x64: 0x8664, arm64: 0xAA64 }[architecture]
  }
  else if (platform === OPERATING_SYSTEM.MacOS) {
    valid = bytes.length >= 32 && bytes.readUInt32LE(0) === 0xFEEDFACF
      && bytes.readUInt32LE(4) === { x64: 0x01000007, arm64: 0x0100000C }[architecture]
  }
  if (!valid)
    throw new Error(`Expected a ${target.id} native executable: ${path}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  prepareNativeHost()
