import type { DesktopUpdateInstallation } from '../../shared/desktopUpdates'
import { join } from 'node:path'
import { readStorageJsonSync, writeStorageJson } from '../../../platform/storage/storageFiles'
import { compareDesktopVersions, desktopUpdateInstallationSchema } from '../../shared/desktopUpdates'

export const receiptName = 'installation.json'

export function readInstallationReceipt(directory: string): DesktopUpdateInstallation | null {
  try {
    const receipt = desktopUpdateInstallationSchema.safeParse(readStorageJsonSync(join(directory, receiptName)))
    return receipt.success ? receipt.data : null
  }
  catch {
    return null
  }
}

// A manual repair can change the running version. Keep the installer's report
// separate from what we infer from the current build, even after acknowledgement.
export function installationResult(receipt: DesktopUpdateInstallation | null, currentVersion: string, windows = false): DesktopUpdateInstallation | null {
  if (!receipt || compareDesktopVersions(receipt.version, currentVersion) < 0)
    return null
  if (receipt.outcome === 'installed') {
    if (receipt.version !== currentVersion)
      return { ...receipt, outcome: 'failed', reason: 'version-mismatch' }
    return receipt.reopenFailed ? receipt : null
  }
  // A Linux package transaction can fail after replacing the executable.
  // Only an explicit package-manager failure warrants same-version repair.
  if (receipt.version === currentVersion && (windows || receipt.reason !== 'package-manager'))
    return null
  return receipt
}

export async function acknowledgeInstallation(directory: string, expected: DesktopUpdateInstallation): Promise<DesktopUpdateInstallation | null> {
  const receipt = readInstallationReceipt(directory)
  if (!receipt?.unread || receipt.version !== expected.version || receipt.outcome !== expected.outcome || receipt.reason !== expected.reason || receipt.reopenFailed !== expected.reopenFailed)
    return receipt
  const seen = { ...receipt, unread: false }
  await writeStorageJson(join(directory, receiptName), seen)
  return seen
}
