import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { nativeHostResources, prepareNativeHost, verifyNativeHostFiles } from '../../../packaging/buddy/release/native-host.mjs'
import { createBuddyReleasePreflightSteps } from '../../../packaging/buddy/release/preflight.mjs'
import { resolveBuildTarget } from '../../../packaging/buddy/release/targets.mjs'
import targets from '../platform/targets.json' with { type: 'json' }

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
vi.mock('../../../packaging/buddy/release/targets.mjs', async importOriginal => ({
  ...await importOriginal(),
  requireNativeBuildTarget: vi.fn(),
}))

it.each(Object.keys(targets))('ships a single session addon for the %s agent and journal', (id) => {
  const target = resolveBuildTarget(id)
  const resources = nativeHostResources(target)
  expect(resources.filter(resource => resource.name === 'codemode')).toEqual([expect.objectContaining({
    to: `native-host/lexora-buddy-codemode${target.platform === 'win32' ? '.exe' : ''}`,
  })])
  expect(resources.map(resource => resource.name)).not.toContain('agent')
  expect(resources.filter(resource => resource.library)).toEqual([expect.objectContaining({
    name: 'session',
    from: `.output/build/native/${target.rustTarget}/release/lexora-buddy-session.node`,
    to: 'native-host/lexora-buddy-session.node',
  })])
})

it('builds native helper binaries from the locked native workspace', () => {
  const target = resolveBuildTarget()
  const helpers = nativeHostResources(target).filter(component => !component.library)
  prepareNativeHost(target, helpers)
  expect(execFileSync).toHaveBeenCalledTimes(helpers.length)
  for (const [command, args] of execFileSync.mock.calls) {
    expect(command).toBe('cargo')
    expect(args).toContain('--locked')
    expect(args[args.indexOf('--target') + 1]).toBe(target.rustTarget)
    expect(args[args.indexOf('--manifest-path') + 1]).toBe('native/Cargo.toml')
    expect(args).toContain('--bin')
  }
})

it.each(Object.keys(targets))('installs the %s session library as a Node addon alongside native helpers', (id) => {
  const target = resolveBuildTarget(id)
  const library = {
    darwin: 'liblexora_buddy_session.dylib',
    linux: 'liblexora_buddy_session.so',
    win32: 'lexora_buddy_session.dll',
  }[target.platform]
  const components = nativeHostResources(target).filter(component => ['fileReader', 'session'].includes(component.name))
  vi.stubEnv('RUSTFLAGS', '-D warnings')
  const targetDirectory = mkdtempSync(join(tmpdir(), 'buddy-addon-'))
  try {
    const release = join(targetDirectory, target.rustTarget, 'release')
    mkdirSync(release, { recursive: true })
    writeFileSync(join(release, library), 'new')
    const addon = join(release, 'lexora-buddy-session.node')
    writeFileSync(addon, 'previous')
    prepareNativeHost(target, components, { targetDirectory })
    const [, args, { env }] = execFileSync.mock.calls.find(([, args]) => args.includes('lexora-buddy-session'))
    expect(args).toEqual([
      'rustc',
      '--locked',
      '--release',
      '--target',
      target.rustTarget,
      '--target-dir',
      targetDirectory,
      '--manifest-path',
      'native/Cargo.toml',
      '--package',
      'lexora-buddy-session',
      '--lib',
    ])
    expect(env.RUSTFLAGS).toBe('-D warnings')
    if (target.platform === 'win32')
      expect(execFileSync.mock.calls.find(([, args]) => args.includes('--bin'))[2].env.RUSTFLAGS).toContain('+crt-static')
    expect(readFileSync(addon, 'utf8')).toBe('new')
    expect(readFileSync(join(release, library), 'utf8')).toBe('new')
  }
  finally {
    rmSync(targetDirectory, { recursive: true, force: true })
  }
})

it('checks the entire native workspace once in the release preflight', () => {
  const checks = createBuddyReleasePreflightSteps().filter(step => step.command === 'cargo')
  expect(checks.map(step => step.args[0])).toEqual(['fmt', 'clippy', 'test'])
  for (const { args } of checks) {
    expect(args).toContain('apps/buddy/native/Cargo.toml')
    expect(args).toEqual(expect.arrayContaining(args[0] === 'fmt' ? ['--all'] : ['--locked', '--workspace']))
  }
})

it('rejects a session addon for the wrong architecture even when the helper binaries match', () => {
  const target = resolveBuildTarget('linux-x64')
  const readResource = (path) => {
    const header = Buffer.alloc(20)
    header.write('7f454c460201', 'hex')
    header.writeUInt16LE(path.endsWith('.node') ? 183 : 62, 18)
    return header
  }
  expect(() => verifyNativeHostFiles(readResource, target)).toThrow('native-host/lexora-buddy-session.node')
})
