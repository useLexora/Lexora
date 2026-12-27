const { resolve } = require('node:path')
const process = require('node:process')
const { desktopArtifactName } = require('../../packaging/buddy/release/artifacts.mjs')
const { dockTileBundle } = require('../../packaging/buddy/release/macos-dock.mjs')
const { macosSigningMode } = require('../../packaging/buddy/release/macos.mjs')
const { nativeHostResources } = require('../../packaging/buddy/release/native-host.mjs')
const { withDesktopNativeVersion } = require('../../packaging/buddy/release/native-version.mjs')
const { desktopHostResources, excludedDependencyFiles } = require('../../packaging/buddy/release/platform-definition.mjs')
const { resolveSearchTools } = require('../../packaging/buddy/release/search-tools.mjs')
const { resolveBuildTarget } = require('../../packaging/buddy/release/targets.mjs')
const { PACKAGED_SERVICE_RESOURCES } = require('./platform/service/serviceResources.ts')
const { resolveInferenceEnvironment } = require('./shared/extensions/inferencePlatform.ts')
const { OPERATING_SYSTEM } = require('./shared/platform/identifiers.ts')

const { workspaceRuntimeArtifactName, workspaceRuntimeChecksumDirectory, workspaceRuntimeTargets } = require('./shared/releases/workspaceRuntime.ts')

const target = resolveBuildTarget()
const resources = [
  ...desktopHostResources(target),
  { from: `.output/resources/node-runtime/${target.id}`, to: 'lexora-runtime' },
]
const packageFormat = process.env.LEXORA_BUDDY_PACKAGE_FORMAT ?? target.packageFormats[0]
const { version, sourceDateEpoch } = require('./buddy.version.json')
const { desktopName, productName: displayName } = require('./package.json')

process.env.SOURCE_DATE_EPOCH ??= String(sourceDateEpoch)

if (target.platform === OPERATING_SYSTEM.Windows) {
  const helper = nativeHostResources(target).find(resource => resource.name === 'processControl')
  if (!helper)
    throw new Error(`Missing installer process helper: ${target.id}`)
  process.env.LEXORA_INSTALLER_PROCESS_HELPER = resolve(__dirname, helper.from)
}

const macro = name => `$${`{${name}}`}`
const signedMacos = macosSigningMode() === 'developer-id'

module.exports = withDesktopNativeVersion({
  appId: desktopName,
  afterPack: async context => (await import('../../packaging/buddy/release/product-release-set.mjs')).packageDesktopService(context),
  afterSign: async (context) => {
    if (target.platform === OPERATING_SYSTEM.Windows)
      await (await import('../../packaging/buddy/release/product-release-set.mjs')).writePackagedReleaseSet(context)
  },
  extraMetadata: {
    desktopDistribution: { schemaVersion: 1, format: packageFormat === 'macos-zip' ? 'dmg' : packageFormat, architecture: target.architecture, signing: target.platform === OPERATING_SYSTEM.MacOS ? (signedMacos ? 'developer-id' : 'ad-hoc') : 'none' },
  },
  productName: 'lexora-buddy',
  asar: true,
  asarUnpack: ['node_modules/@anthropic-ai/sandbox-runtime/vendor/**', 'resources/icons/tray-icon.ico'],
  electronFuses: {
    enableCookieEncryption: true,
    enableNodeCliInspectArguments: false,
    enableNodeOptionsEnvironmentVariable: false,
    onlyLoadAppFromAsar: true,
    // Native inference launches this executable with ELECTRON_RUN_AS_NODE on every supported target.
    runAsNode: resolveInferenceEnvironment(target.platform, target.architecture).platform !== null,
  },
  npmRebuild: false,
  electronDownload: { checksums: require('electron/checksums.json') },
  forceCodeSigning: target.platform === OPERATING_SYSTEM.MacOS && signedMacos,
  directories: {
    output: '.output/package/desktop',
  },
  files: [
    '.output/build/electron/**/*',
    'package.json',
    'resources/icons/**/*.png',
    ...(target.platform === OPERATING_SYSTEM.Windows
      ? ['resources/icons/tray-icon.ico', ...workspaceRuntimeTargets.map(id => `${workspaceRuntimeChecksumDirectory}/${workspaceRuntimeArtifactName(version, id)}.sha256`)]
      : []),
    '!**/__tests__/**',
    '!node_modules/**/*.map',
    ...excludedDependencyFiles(target),
  ],
  mac: {
    sign: async (options, packager) => (await import('../../packaging/buddy/release/product-release-set.mjs')).signMacosReleaseSet(options, packager),
    extraResources: (target.platform === OPERATING_SYSTEM.MacOS ? resources : []),
    target: [{ target: 'dmg', arch: ['arm64'] }, { target: 'zip', arch: ['arm64'] }],
    artifactName: target.platform === OPERATING_SYSTEM.MacOS ? desktopArtifactName(target, 'dmg', macro('version')).replace(/\.dmg$/, `.${macro('ext')}`) : undefined,
    category: 'public.app-category.productivity',
    extendInfo: {
      NSMicrophoneUsageDescription: 'Lexora uses the microphone when you record voice input or test your microphone.',
      NSDockTilePlugIn: dockTileBundle,
    },
    minimumSystemVersion: target.minimumSystemVersion,
    icon: 'resources/icons/app-icon.png',
    identity: signedMacos ? undefined : '-',
    hardenedRuntime: signedMacos,
    notarize: signedMacos,
    entitlements: '../../packaging/buddy/macos/entitlements.plist',
    entitlementsInherit: '../../packaging/buddy/macos/entitlements.plist',
    binaries: target.platform === OPERATING_SYSTEM.MacOS
      ? [
          ...nativeHostResources(target).map(resource => `Contents/Resources/${PACKAGED_SERVICE_RESOURCES}/${resource.to}`),
          ...resolveSearchTools(target.platform, target.architecture).map(tool => `Contents/Resources/${PACKAGED_SERVICE_RESOURCES}/search-tools/${tool.binary}`),
          'Contents/Resources/lexora-runtime/node',
        ]
      : [],
  },
  dmg: {
    sign: signedMacos,
  },
  win: {
    extraResources: (target.platform === OPERATING_SYSTEM.Windows ? resources : []),
    executableName: displayName,
    // WinPackager completes PE resource editing and emits afterSign even without a certificate.
    signAndEditExecutable: true,
    icon: 'resources/icons/tray-icon.ico',
    target: [{ target: packageFormat === 'windows-zip' ? 'zip' : 'nsis', arch: [target.architecture] }],
  },
  nsis: {
    include: '../../packaging/buddy/windows/installer.nsh',
    oneClick: false,
    allowElevation: false,
    perMachine: false,
    runAfterFinish: true,
    shortcutName: displayName,
    uninstallDisplayName: displayName,
    deleteAppDataOnUninstall: false,
  },
  linux: {
    extraResources: (target.platform === OPERATING_SYSTEM.Linux ? resources : []),
    category: 'Utility',
    desktop: {
      entry: {
        Name: displayName,
      },
    },
    executableName: 'lexora-buddy',
    icon: 'resources/icons/app-icon.png',
    synopsis: 'Lexora Buddy local personal AI companion',
    syncDesktopName: true,
    target: ['deb'],
  },
  deb: {
    appArmorProfile: '../../packaging/buddy/linux/apparmor-profile.tpl',
    packageName: 'lexora-buddy',
    depends: [
      'libcap2',
      'socat',
      'git',
      'libgtk-3-0',
      'libasound2t64 | libasound2',
      'libnotify4',
      'libnss3',
      'libxss1',
      'libxtst6',
      'xdg-utils',
      'libatspi2.0-0',
      'libuuid1',
      'libsecret-1-0',
    ],
  },
  rpm: {
    appArmorProfile: '../../packaging/buddy/linux/apparmor-profile.tpl',
    artifactName: target.platform === OPERATING_SYSTEM.Linux ? desktopArtifactName(target, 'rpm', macro('version')) : undefined,
    packageName: 'lexora-buddy',
    fpm: ['--rpm-rpmbuild-define', '_build_id_links none'],
    depends: [
      'alsa-lib',
      'at-spi2-core',
      'gtk3',
      'libcap',
      'libnotify',
      'libsecret',
      'libuuid',
      'libXScrnSaver',
      'libXtst',
      'mesa-libgbm',
      'nss',
      'git',
      'socat',
      'which',
      'xdg-utils',
    ],
  },
  pacman: {
    appArmorProfile: '../../packaging/buddy/linux/apparmor-profile.tpl',
    artifactName: target.platform === OPERATING_SYSTEM.Linux ? desktopArtifactName(target, 'pacman', macro('version')) : undefined,
    compression: 'zstd',
    packageName: 'lexora-buddy',
    depends: [
      'alsa-lib',
      'at-spi2-core',
      'cairo',
      'dbus',
      'desktop-file-utils',
      'expat',
      'gcc-libs',
      'glib2',
      'glibc',
      'git',
      'gtk3',
      'hicolor-icon-theme',
      'libcups',
      'libcap',
      'libnotify',
      'libsecret',
      'libx11',
      'libxcb',
      'libxcomposite',
      'libxdamage',
      'libxext',
      'libxfixes',
      'libxkbcommon',
      'libxrandr',
      'libxss',
      'libxtst',
      'mesa',
      'nspr',
      'nss',
      'pango',
      'socat',
      'systemd-libs',
      'util-linux-libs',
      'which',
      'xdg-utils',
      'zstd',
    ],
  },
  artifactName: desktopArtifactName(target, packageFormat, macro('version')),
}, version, target)
