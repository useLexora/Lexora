import { execFileSync } from 'node:child_process'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it } from 'vitest'
import { linuxInstallerEnvironment, linuxManualInstallation, manualRecoveryVersion } from '../linuxInstaller'
import { acknowledgeInstallation, installationResult, readInstallationReceipt } from '../updateInstallation'

function readLinuxInstallation(directory: string, currentVersion: string) {
  return installationResult(readInstallationReceipt(directory), currentVersion)
}

it.skipIf(process.platform !== 'linux')('preserves the launching desktop session and profile, without loader or runtime overrides', () => {
  const session = { DISPLAY: ':99', XAUTHORITY: '/home/test/.Xauthority', WAYLAND_DISPLAY: 'wayland-2', XDG_SESSION_ID: 'c1', XDG_SESSION_TYPE: 'wayland', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', LEXORA_HOME: '/tmp/test profile', LEXORA_BUDDY_PROFILE: 'test' }
  expect(linuxInstallerEnvironment({ ...session, NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1', LD_PRELOAD: 'unsafe', PRIVATE: 'secret' })).toEqual(session)
})

describe('installation results', () => {
  const version = '1.2.3'

  it.each(['sandbox-busy', 'exit-failed', 'package-manager'])('retains a Windows %s failure for retry until the expected release runs', async (reason) => {
    const directory = await createTemporaryDirectory('windows-update-receipt-')
    await writeFile(join(directory, 'installation.json'), JSON.stringify({ version, outcome: 'failed', reason }))
    const receipt = readInstallationReceipt(directory)!
    expect(installationResult(receipt, '1.2.2', true)).toMatchObject({ reason, outcome: 'failed', unread: true })
    const seen = await acknowledgeInstallation(directory, receipt)
    expect(installationResult(seen, '1.2.2', true)).toMatchObject({ reason, unread: false })
    expect(installationResult(seen, version, true)).toBeNull()
  })

  it.each([undefined, 'unknown'])('keeps an unspecified failure (%s) only until the target version runs', async (reason) => {
    const root = await createTemporaryDirectory('linux-update-receipt-')
    await writeFile(join(root, 'installation.json'), JSON.stringify({ version, outcome: 'failed', reason }))
    const failure = readLinuxInstallation(root, '1.2.2')!
    expect(failure).toEqual({ version, outcome: 'failed', reason, unread: true })
    expect(readLinuxInstallation(root, version)).toBeNull()
    await acknowledgeInstallation(root, failure)
    const restored = readLinuxInstallation(root, '1.2.2')
    expect(restored).toEqual({ ...failure, unread: false })
    expect(manualRecoveryVersion(restored)).toBe(version)
    expect(readLinuxInstallation(root, version)).toBeNull()
    expect(readLinuxInstallation(root, '1.2.4')).toBeNull()
  })

  it('does not suggest reinstalling when automatic reopening failed but the new version is running', async () => {
    const root = await createTemporaryDirectory('linux-update-reopen-')
    const path = join(root, 'installation.json')
    await writeFile(path, JSON.stringify({ version, outcome: 'installed', reopenFailed: true }))
    const current = readLinuxInstallation(root, version)
    expect(current).toMatchObject({ version, outcome: 'installed', reopenFailed: true, unread: true })
    expect(manualRecoveryVersion(current)).toBeNull()
    expect(readLinuxInstallation(root, '1.2.3-beta.2')).toMatchObject({ outcome: 'failed', reason: 'version-mismatch' })
    await writeFile(path, JSON.stringify({ version, outcome: 'installed' }))
    expect(readLinuxInstallation(root, version)).toBeNull()
  })

  it('acknowledges a version mismatch without turning the installation into a permanent failure after manual repair', async () => {
    const root = await createTemporaryDirectory('linux-update-version-')
    await writeFile(join(root, 'installation.json'), JSON.stringify({ version, outcome: 'installed' }))
    const receipt = readInstallationReceipt(root)!
    expect(installationResult(receipt, '1.2.2')).toMatchObject({ outcome: 'failed', reason: 'version-mismatch' })
    await acknowledgeInstallation(root, receipt)
    expect(readInstallationReceipt(root)).toEqual({ version, outcome: 'installed', unread: false })
    expect(readLinuxInstallation(root, version)).toBeNull()
  })

  it('preserves a later reopen failure when a delayed acknowledgement reaches the original Host', async () => {
    const root = await createTemporaryDirectory('linux-update-late-')
    const path = join(root, 'installation.json')
    const receipt = { version, outcome: 'failed', unread: true, reason: 'application-running' } as const
    const latest = { ...receipt, reopenFailed: true }
    await writeFile(path, JSON.stringify(latest))
    await expect(acknowledgeInstallation(root, receipt)).resolves.toEqual(latest)
    expect(readLinuxInstallation(root, '1.2.2')).toEqual(latest)
  })

  it.each(['exit-timeout', 'application-running', 'package-manager'])('only falls back to manual recovery for non-retryable failures: %s', async (reason) => {
    const root = await createTemporaryDirectory('linux-update-retry-')
    await writeFile(join(root, 'installation.json'), JSON.stringify({ version, outcome: 'failed', reason, unread: true }))
    const failure = readLinuxInstallation(root, '1.2.2')
    expect(failure?.reason).toBe(reason)
    expect(manualRecoveryVersion(failure)).toBe(reason === 'package-manager' ? version : null)
    expect(readLinuxInstallation(root, version)).toEqual(reason === 'package-manager' ? failure : null)
  })

  it('ignores malformed and unrelated receipts without leaking details into the UI', async () => {
    const root = await createTemporaryDirectory('linux-update-invalid-')
    const path = join(root, 'installation.json')
    await writeFile(path, JSON.stringify({ version, outcome: 'failed', reason: '/private/path' }))
    expect(readLinuxInstallation(root, '1.0.0')).toBeNull()
    if (process.platform !== 'win32') {
      const other = await createTemporaryDirectory('linux-update-alias-')
      await writeFile(path, JSON.stringify({ version, outcome: 'failed' }))
      await symlink(path, join(other, 'installation.json'))
      expect(readLinuxInstallation(other, '1.0.0')).toBeNull()
    }
  })
})

describe.skipIf(process.platform === 'win32')('linux manual installation commands', () => {
  it.each(['pacman', 'deb', 'rpm'] as const)('quotes %s package paths as one literal shell argument', (format) => {
    const installation = linuxManualInstallation({ schemaVersion: 1, format, architecture: 'arm64', signing: 'none' }, '1.2.3', '/tmp/update \'with spaces\' $(echo injected); &')!
    const output = execFileSync('/bin/sh', ['-c', `sudo() { printf '%s\\n' "$@"; }; ${installation.command}`], { encoding: 'utf8' })
    expect(output.trim().split('\n').at(-1)).toBe(installation.packagePath)
    expect(installation.command).not.toContain('--noconfirm')
    expect(installation.command).not.toContain('-Sy')
    expect(installation.packageName).toContain(format === 'deb' ? 'arm64' : 'aarch64')
  })
})
