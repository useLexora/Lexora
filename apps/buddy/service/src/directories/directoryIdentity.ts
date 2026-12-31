import type { BigIntStats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface DirectoryIdentity {
  readonly device: string
  readonly inode: string
  readonly birthtimeNs?: string
}

export class DirectoryAccessError extends Error {
  readonly toolCallBlockReason: string

  constructor(reason: 'changed' | 'unverified' | 'overlap' | 'approval' = 'changed') {
    super({
      unverified: 'DIRECTORY_GRANT_UNVERIFIED: Could not verify directory access. Check the directory and its permissions before trying again.',
      overlap: 'DIRECTORY_GRANT_CHANGED: The command did not start. A writable workspace would include an unavailable directory. Check the directory bindings with the user before running a writable command.',
      approval: 'DIRECTORY_GRANT_CHANGED: The command did not start. Directory access changed during approval. Check the current bindings before submitting a new request; do not broaden permissions.',
      changed: 'DIRECTORY_GRANT_CHANGED: A required directory is unavailable, was revoked or changed identity. Check the directory binding with the user; do not recreate it or retry with broader permissions.',
    }[reason])
    this.toolCallBlockReason = this.message
  }
}

export function directoryIdentityFromStats(metadata: BigIntStats): DirectoryIdentity {
  return {
    device: String(metadata.dev),
    inode: String(metadata.ino),
    ...(metadata.birthtimeNs > 0n ? { birthtimeNs: String(metadata.birthtimeNs) } : {}),
  }
}

export function sameDirectoryIdentity(expected: DirectoryIdentity, current: DirectoryIdentity): boolean {
  return expected.device === current.device && expected.inode === current.inode
    && (expected.birthtimeNs === undefined || expected.birthtimeNs === current.birthtimeNs)
}

// Only ENOENT is a candidate for a new directory. Redirects and access failures are not.
export async function readDirectoryIdentity(root: string, canonicalRoot = root): Promise<DirectoryIdentity | null | undefined> {
  try {
    if (await realpath(root) !== canonicalRoot)
      return null
    const metadata = await lstat(canonicalRoot, { bigint: true })
    return metadata.isDirectory() ? directoryIdentityFromStats(metadata) : null
  }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      if (error.code === 'ENOENT')
        return undefined
      if (['ENOTDIR', 'ELOOP', 'ESTALE', 'EACCES', 'EPERM'].includes(String(error.code)))
        return null
    }
    throw new DirectoryAccessError('unverified')
  }
}

export interface ReviewedDirectory {
  readonly root: string
  readonly identity: DirectoryIdentity
}

export async function reviewDirectory(root: string): Promise<ReviewedDirectory> {
  // A create-mode request may name a missing directory. Bind the nearest existing ancestor.
  while (true) {
    const identity = await readDirectoryIdentity(root)
    if (identity)
      return { root, identity }
    const parent = dirname(root)
    if (identity === null || parent === root)
      throw new DirectoryAccessError()
    try {
      await lstat(root)
    }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        root = parent
        continue
      }
      throw new DirectoryAccessError('unverified')
    }
    throw new DirectoryAccessError()
  }
}

export async function assertReviewedDirectory(reviewed: ReviewedDirectory, root = reviewed.root): Promise<void> {
  const current = await reviewDirectory(root)
  if (current.root !== reviewed.root || !sameDirectoryIdentity(reviewed.identity, current.identity))
    throw new DirectoryAccessError()
}
