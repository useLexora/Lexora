import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { macosSigningMode } from './macos.mjs'
import { assertNativeExecutable } from './native-host.mjs'
import { desktopNativeVersions } from './native-version.mjs'
import { requireNativeBuildTarget } from './targets.mjs'

const executable = 'LexoraDockTile'
export const dockTileBundle = `${executable}.docktileplugin`

function pluginPath(app) {
  return join(app, 'Contents', 'PlugIns', dockTileBundle)
}

export function buildDockTile(app, target, appInfo) {
  requireNativeBuildTarget(target)
  const contents = join(pluginPath(app), 'Contents')
  const binaries = join(contents, 'MacOS')
  mkdirSync(binaries, { recursive: true })
  const version = desktopNativeVersions(appInfo.version).macos
  const info = {
    CFBundleIdentifier: `${appInfo.id}.DockTile`,
    CFBundleExecutable: executable,
    CFBundlePackageType: 'BNDL',
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleShortVersionString: version.shortVersion,
    CFBundleVersion: version.bundleVersion,
    NSPrincipalClass: executable,
  }
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', join(contents, 'Info.plist'), '-'], { input: JSON.stringify(info) })
  execFileSync('xcrun', [
    '--sdk',
    'macosx',
    'clang',
    '-bundle',
    '-fobjc-arc',
    '-arch',
    target.architecture,
    `-mmacosx-version-min=${target.minimumSystemVersion}`,
    '-framework',
    'AppKit',
    join(import.meta.dirname, '../../../apps/buddy/native/macos/DockTile.m'),
    '-o',
    join(binaries, executable),
  ], { stdio: 'inherit' })
}

export function signDockTile({ app, identity, keychain }) {
  // electron-builder excludes Contents/PlugIns from its nested signatures.
  const developerId = macosSigningMode() === 'developer-id'
  if (developerId && (!identity || identity === '-'))
    throw new Error('Missing Developer ID for Dock plug-in')
  execFileSync('/usr/bin/codesign', [
    '--force',
    '--sign',
    developerId ? identity : '-',
    ...keychain ? ['--keychain', keychain] : [],
    ...developerId ? ['--timestamp', '--options', 'runtime'] : [],
    pluginPath(app),
  ], { stdio: 'inherit' })
}

export function verifyDockTile(app, target) {
  const plugin = pluginPath(app)
  const readKey = (bundle, key) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(bundle, 'Contents/Info.plist')], { encoding: 'utf8' }).trim()
  if (readKey(app, 'NSDockTilePlugIn') !== dockTileBundle || readKey(plugin, 'NSPrincipalClass') !== executable || readKey(plugin, 'CFBundleExecutable') !== executable)
    throw new Error('Invalid macOS Dock plug-in registration')
  const binary = join(plugin, 'Contents/MacOS', executable)
  assertNativeExecutable(readFileSync(binary), target, binary)
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', plugin], { stdio: 'inherit' })
}
