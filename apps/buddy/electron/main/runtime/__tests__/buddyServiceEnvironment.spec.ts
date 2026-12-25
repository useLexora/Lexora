import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join, win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, vi } from 'vitest'
import { createSandboxEnvironment } from '../../../../platform/process/sandboxEnvironment'
import {
  createBuddyServiceEnvironment,
  resolveBuddySearchToolsDirectory,
} from '../buddyServiceEnvironment'

const executeFile = promisify(execFile)

describe('buddyServiceEnvironment', () => {
  it.each(['linux', 'darwin', 'win32'] as const)('preserves safe tool locations through the runtime-to-command handoff on %s', (platform) => {
    const home = platform === 'win32' ? 'C:\\Users\\Fixture' : '/fixture/home'
    const locations = {
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_DATA_HOME: `${home}/data`,
      XDG_CACHE_HOME: `${home}/cache`,
      XDG_STATE_HOME: `${home}/state`,
      MISE_DATA_DIR: `${home}/mise`,
      MISE_CONFIG_DIR: `${home}/mise-config`,
      MISE_SHIMS_DIR: `${home}/mise-shims`,
      MISE_ENV: 'development',
      CARGO_HOME: `${home}/cargo`,
      PNPM_HOME: `${home}/pnpm`,
    }
    const source = Object.freeze({
      HOME: home,
      SystemRoot: 'C:\\Windows',
      UserProfile: 'C:\\Users\\Fixture',
      ...Object.fromEntries(Object.entries(locations).map(([name, value]) => [platform === 'win32' ? name.toLowerCase() : name, value])),
      MISE_API_TOKEN: 'synthetic-secret',
      UNKNOWN_SECRET: 'synthetic-secret',
      MISE_INSTALLS_DIR: '() { synthetic; }',
      MISE_CONFIG_FILE: '/fixture/config\0suffix',
      NODE_OPTIONS: '--require=/fixture/inject.js',
      BASH_ENV: '/fixture/startup.sh',
      SHELLOPTS: 'xtrace',
      LD_PRELOAD: '/fixture/inject.so',
      SSH_AUTH_SOCK: '/fixture/ssh.sock',
      DISPLAY: ':1',
      HTTP_PROXY: 'http://host.invalid:8080',
      NO_PROXY: '*',
    })
    const runtime = createBuddyServiceEnvironment(source, `${home}/buddy`, platform)
    const command = createSandboxEnvironment(runtime, platform === 'win32' ? 'D:\\private' : '/fixture/private', platform)

    for (const environment of [runtime, command]) {
      expect(environment).toMatchObject({ HOME: home, ...locations })
      for (const name of ['MISE_API_TOKEN', 'UNKNOWN_SECRET', 'MISE_INSTALLS_DIR', 'MISE_CONFIG_FILE', 'NODE_OPTIONS', 'BASH_ENV', 'SHELLOPTS', 'LD_PRELOAD'])
        expect(environment, name).not.toHaveProperty(name)
    }
    for (const name of ['SSH_AUTH_SOCK', 'DISPLAY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'])
      expect(command, name).not.toHaveProperty(name)
  })

  it.each([
    ['AMD64', undefined],
    ['ARM64', undefined],
    ['x86', 'AMD64'],
    [undefined, undefined],
  ])('preserves the parent Windows architecture (%s, WOW64 %s) through both handoffs', (arch, wow64) => {
    const service = createBuddyServiceEnvironment({
      SystemRoot: 'C:\\Windows',
      UserProfile: 'C:\\Users\\Fixture',
      Processor_Architecture: arch,
      Processor_ArchiteW6432: wow64,
      PROCESSOR_IDENTIFIER: 'not part of the architecture contract',
    }, 'D:\\buddy', 'win32')
    for (const env of [service, createSandboxEnvironment(service, 'D:\\private', 'win32')]) {
      const architecture = Object.fromEntries(Object.entries(env).filter(([name]) => /^processor_/i.test(name)))
      expect(architecture).toEqual({
        ...(arch && { PROCESSOR_ARCHITECTURE: arch }),
        ...(wow64 && { PROCESSOR_ARCHITEW6432: wow64 }),
      })
    }
  })

  it.each(['linux', 'win32'] as const)('passes only the explicit full-recovery diagnostic switch on %s', (platform) => {
    const name = platform === 'win32' ? 'lexora_buddy_event_recovery' : 'LEXORA_BUDDY_EVENT_RECOVERY'
    const source = { [name]: 'full', UNRELATED_SECRET: 'secret' }
    const buddyHome = platform === 'win32' ? 'C:\\fixture\\buddy' : '/fixture/buddy'
    expect(createBuddyServiceEnvironment(source, buddyHome, platform).LEXORA_BUDDY_EVENT_RECOVERY).toBe('full')
    expect(createBuddyServiceEnvironment({ [name]: 'arbitrary' }, buddyHome, platform).LEXORA_BUDDY_EVENT_RECOVERY).toBeUndefined()
    expect(createBuddyServiceEnvironment(source, buddyHome, platform).UNRELATED_SECRET).toBeUndefined()
  })
  it('replaces all inherited proxy and bypass settings with the application gateway', () => {
    const gateway = 'http://lexora:fixture@127.0.0.1:3128'
    const env = createBuddyServiceEnvironment({ http_proxy: 'http://old.invalid:1', HTTPS_PROXY: 'http://old.invalid:2', NO_PROXY: '*' }, '/tmp/buddy', 'linux', gateway)
    expect(new URL(env.http_proxy!).username).toBe('lexora-http')
    expect(env.HTTPS_PROXY).toBe(`${gateway}/`)
    expect(env.NO_PROXY).toBe('')
    expect(env.no_proxy).toBe('')
    expect(env.NODE_USE_ENV_PROXY).toBe('1')
  })
  it.each([
    ['linux', '/repo/apps/buddy', '/opt/buddy/resources', '/opt/buddy/resources/lexora-service/resources/search-tools', '/repo/apps/buddy/.output/build/search-tools/linux-x64'],
    ['win32', 'C:\\源码 空格\\buddy', 'C:\\Apps\\Buddy\\resources', 'C:\\Apps\\Buddy\\resources\\lexora-service\\resources\\search-tools', 'C:\\源码 空格\\buddy\\.output\\build\\search-tools\\win32-x64'],
  ] as const)('resolves bundled and development binaries for %s without using user data', (platform, appPath, resourcesPath, packaged, development) => {
    const options = { platform, appPath, resourcesPath, architecture: 'x64' }
    expect(resolveBuddySearchToolsDirectory({ ...options, isPackaged: true })).toBe(packaged)
    expect(resolveBuddySearchToolsDirectory({ ...options, isPackaged: false })).toBe(development)
    expect(resolveBuddySearchToolsDirectory({ ...options, architecture: 'arm64', isPackaged: true })).toBe(packaged)
    expect(resolveBuddySearchToolsDirectory({ ...options, architecture: 'arm64', isPackaged: false })).toBe(development.replace('-x64', '-arm64'))
    expect(() => resolveBuddySearchToolsDirectory({ ...options, architecture: 'ia32', isPackaged: true }))
      .toThrow('Unsupported Buddy target')
  })

  it('normalizes Windows environment names without leaking credentials', () => {
    const environment = createBuddyServiceEnvironment({
      Home: 'D:\\用户 空格\\Git',
      HomeDrive: 'H:',
      HomePath: '\\Fixture',
      UserName: 'Fixture',
      UserProfile: 'C:\\Users\\Fixture',
      Path: 'C:\\Windows\\System32',
      SYSTEMROOT: 'C:\\Windows',
      comspec: 'C:\\Windows\\System32\\cmd.exe',
      LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local',
      AppData: 'C:\\Users\\Fixture\\AppData\\Roaming',
      XDG_CURRENT_DESKTOP: 'KDE',
      TEMP: 'C:\\Temp',
      openai_api_key: 'fixture-secret',
      Unrelated_Secret: 'fixture-secret',
      pi_tools_dir: 'C:\\untrusted-tools',
      No_Proxy: 'localhost',
    }, 'C:\\Users\\Fixture\\.lexora\\buddy', 'win32')
    expect(environment).toEqual({
      HOME: 'D:\\用户 空格\\Git',
      HOMEDRIVE: 'H:',
      HOMEPATH: '\\Fixture',
      USERNAME: 'Fixture',
      USERPROFILE: 'C:\\Users\\Fixture',
      PATH: 'C:\\Windows\\System32',
      SYSTEMROOT: 'C:\\Windows',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      LOCALAPPDATA: 'C:\\Users\\Fixture\\AppData\\Local',
      APPDATA: 'C:\\Users\\Fixture\\AppData\\Roaming',
      TEMP: 'C:\\Temp',
      NO_PROXY: 'localhost',
      LEXORA_BUDDY_HOME: 'C:\\Users\\Fixture\\.lexora\\buddy',
      LEXORA_BUDDY_STORAGE_AUTHORITY: 'sqlite',
      NODE_USE_ENV_PROXY: '1',
      PI_CODING_AGENT_DIR: 'C:\\Users\\Fixture\\.lexora\\buddy\\agent',
    })
  })
  it('preserves Linux user and desktop session environment and excludes ambient credentials', () => {
    const environment = createBuddyServiceEnvironment({
      HOME: '/home/example',
      USER: 'example',
      LOGNAME: 'example',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_CURRENT_DESKTOP: 'KDE',
      KDE_SESSION_VERSION: '6',
      DESKTOP_SESSION: 'plasma',
      OPENAI_API_KEY: 'sk-host-secret',
      GH_TOKEN: 'fixture-github-secret',
      GITHUB_TOKEN: 'fixture-github-secret',
      PATH: '/usr/bin',
      UNRELATED_SECRET: 'host-secret',
    }, '/data/lexora/buddy', 'linux')

    expect(environment).toEqual({
      HOME: '/home/example',
      USER: 'example',
      LOGNAME: 'example',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      XDG_RUNTIME_DIR: '/run/user/1000',
      XDG_CURRENT_DESKTOP: 'KDE',
      KDE_SESSION_VERSION: '6',
      DESKTOP_SESSION: 'plasma',
      LEXORA_BUDDY_HOME: '/data/lexora/buddy',
      LEXORA_BUDDY_STORAGE_AUTHORITY: 'sqlite',
      NODE_USE_ENV_PROXY: '1',
      PI_CODING_AGENT_DIR: '/data/lexora/buddy/agent',
      PATH: '/usr/bin',
    })
  })

  it.each(['linux', 'darwin'] as const)('uses the main process home when HOME is missing or empty on %s', (platform) => {
    vi.stubEnv('HOME', '')
    try {
      for (const userHome of [undefined, '']) {
        const environment = createBuddyServiceEnvironment({ HOME: userHome }, '/data/lexora/buddy', platform)
        expect(environment.HOME).toBe(userInfo().homedir)
      }
    }
    finally {
      vi.unstubAllEnvs()
    }
  })

  it.skipIf(process.platform !== 'linux')('lets shell commands read the existing Git identity from user HOME', async () => {
    const root = await createTemporaryDirectory('buddy-git-environment-')
    const userHome = join(root, 'user home')
    await mkdir(userHome)
    await writeFile(join(userHome, '.gitconfig'), '[user]\n\tname = Buddy Fixture\n\temail = buddy@example.invalid\n')
    const environment = createBuddyServiceEnvironment({
      HOME: userHome,
      PATH: process.env.PATH,
    }, join(root, 'buddy'), 'linux')

    const { stdout } = await executeFile('bash', ['-c', 'git var GIT_AUTHOR_IDENT'], {
      cwd: root,
      env: environment,
      timeout: 5000,
    })

    expect(stdout).toMatch(/^Buddy Fixture <buddy@example\.invalid> \d+ [+-]\d{4}\n$/)
  })

  describe.skipIf(process.platform !== 'win32')('windows Git user directory', () => {
    it.each(['HOME', 'HOMEDRIVE_HOMEPATH', 'USERPROFILE_FALLBACK'])('preserves Git identity resolution through %s', async (homeSource) => {
      const root = await createTemporaryDirectory('buddy-windows-git-environment-')
      const userHome = join(root, 'Git home')
      const profile = join(root, 'profile')
      await mkdir(userHome)
      await mkdir(profile)
      await writeFile(join(userHome, '.gitconfig'), '[user]\n\tname = Buddy Fixture\n\temail = buddy@example.invalid\n')
      const drive = win32.parse(userHome).root.slice(0, -1)
      const homeShare = homeSource === 'HOMEDRIVE_HOMEPATH' ? userHome : join(root, 'unavailable-home')
      const environment = createBuddyServiceEnvironment({
        ...process.env,
        HOME: homeSource === 'HOME' ? userHome : undefined,
        HOMEDRIVE: drive,
        HOMEPATH: homeShare.slice(drive.length),
        USERPROFILE: homeSource === 'USERPROFILE_FALLBACK' ? userHome : profile,
      }, join(root, 'buddy'), 'win32')

      const { stdout } = await executeFile('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'git var GIT_AUTHOR_IDENT; exit $LASTEXITCODE',
      ], {
        cwd: root,
        env: environment,
        timeout: 10_000,
        windowsHide: true,
      })

      expect(stdout.trim()).toMatch(/^Buddy Fixture <buddy@example\.invalid> \d+ [+-]\d{4}$/)
    }, 15_000)
  })
})

it.each([
  [undefined, undefined, 'sqlite'],
  ['development', 'legacy_jsonl', 'sqlite'],
  ['stable', 'legacy_jsonl', 'sqlite'],
  ['test', undefined, 'sqlite'],
  ['test', 'legacy_jsonl', 'legacy_jsonl'],
] as const)('chooses run event storage for profile %s requesting %s', (profile, requested, expected) => {
  const env = createBuddyServiceEnvironment({
    HOME: '/profile',
    LEXORA_BUDDY_PROFILE: profile,
    LEXORA_BUDDY_STORAGE_AUTHORITY: requested,
  }, '/profile/buddy', 'linux')
  expect(env.LEXORA_BUDDY_STORAGE_AUTHORITY).toBe(expected)
  expect(env.LEXORA_BUDDY_PROFILE).toBe(expected === 'legacy_jsonl' ? 'test' : undefined)
})
