import type { SandboxDirectoryGrant } from '../../../shared/permissions/shellSandbox'
import type { BuddyExtensionRunContext } from '../agent/extensions/BuddyExtensionRunContext'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import { lstat } from 'node:fs/promises'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { ShellSandboxError } from '../../../shared/permissions/shellSandbox'
import { DirectoryAccessError, readDirectoryIdentity, sameDirectoryIdentity } from '../directories/directoryIdentity'

export interface SandboxDirectoryPermissionChange {
  readonly revision: number
  readonly runId: string
  readonly kind: 'granted' | 'upgraded' | 'replaced' | 'cleared' | 'invalidated'
  readonly access?: 'read' | 'write'
  readonly count: number
}

export interface SandboxDirectoryScope {
  readonly grants: readonly DirectoryGrant[]
  readonly additionalDirectories: readonly SandboxDirectoryGrant[]
}

export async function narrowWritableScope(scope: SandboxDirectoryScope, unavailable: readonly string[]): Promise<SandboxDirectoryScope> {
  if (!unavailable.length)
    return scope
  const excluded = new Set<string>()
  const writable = [...scope.grants.map(grant => grant.canonicalRoot), ...scope.additionalDirectories.filter(grant => grant.access === 'write').map(grant => grant.path)]
  for (const path of unavailable) {
    const parents = writable.filter(root => containsCanonicalPath(filePaths.sensitiveKey(root), path))
    if (!parents.length)
      continue
    try {
      await lstat(path)
    }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code)))
        continue
      throw new DirectoryAccessError('unverified')
    }
    for (const parent of parents) excluded.add(parent)
  }
  if (scope.grants.some(grant => grant.kind === 'workspace' && excluded.has(grant.canonicalRoot)))
    throw new DirectoryAccessError('overlap')
  return {
    grants: scope.grants.filter(grant => !excluded.has(grant.canonicalRoot)),
    additionalDirectories: scope.additionalDirectories.filter(grant => !excluded.has(grant.path)),
  }
}

export class SandboxDirectoryPermissions {
  readonly #runs = new Map<BuddyExtensionRunContext, Map<string, SandboxDirectoryGrant>>()
  readonly #unavailable = new WeakMap<BuddyExtensionRunContext, Set<string>>()

  readonly #changes = new Emitter<SandboxDirectoryPermissionChange>(() => console.error('SANDBOX_PERMISSION_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  #revision = 0
  #disposed = false
  readonly #releases = new Map<BuddyExtensionRunContext, () => void>()

  async grant(run: BuddyExtensionRunContext, grant: SandboxDirectoryGrant, signal: AbortSignal = run.signal): Promise<void> {
    if (this.#disposed)
      throw new Error('SANDBOX_PERMISSIONS_STOPPED')
    run.signal.throwIfAborted()
    grant = copyEventSnapshot({ access: grant.access, path: grant.path, device: grant.device, inode: grant.inode, birthtimeNs: grant.birthtimeNs })
    await validateSandboxDirectory(grant)
    signal.throwIfAborted()
    run.signal.throwIfAborted()
    this.assertAvailable(run, grant.path)
    if (this.#disposed)
      throw new Error('SANDBOX_PERMISSIONS_STOPPED')
    let grants = this.#runs.get(run)
    if (!grants) {
      grants = new Map()
      this.#runs.set(run, grants)
      const release = () => {
        run.signal.removeEventListener('abort', release)
        this.#releases.delete(run)
        const count = this.#runs.get(run)?.size ?? 0
        this.#runs.delete(run)
        this.#unavailable.delete(run)
        this.#changes.fire(Object.freeze({ revision: ++this.#revision, runId: run.runId, kind: 'cleared', count }))
      }
      this.#releases.set(run, release)
      run.signal.addEventListener('abort', release, { once: true })
    }
    const existing = grants.get(grant.path)
    const sameIdentity = existing && sameDirectoryIdentity(existing, grant)
    if (sameIdentity && (existing.access === 'write' || existing.access === grant.access))
      return
    grants.set(grant.path, copyEventSnapshot(grant))
    this.#changes.fire(Object.freeze({ revision: ++this.#revision, runId: run.runId, kind: !existing ? 'granted' : sameIdentity ? 'upgraded' : 'replaced', access: grant.access, count: grants.size }))
  }

  dispose(): void {
    this.#disposed = true
    for (const release of this.#releases.values()) release()
    this.#changes.dispose()
  }

  clear(run: BuddyExtensionRunContext): void {
    this.#releases.get(run)?.()
  }

  get(run: BuddyExtensionRunContext | null): readonly Readonly<SandboxDirectoryGrant>[] {
    return Object.freeze(run && !run.signal.aborted ? [...this.#runs.get(run)?.values() ?? []] : [])
  }

  unavailable(run: BuddyExtensionRunContext): readonly string[] {
    return [...this.#unavailable.get(run) ?? []]
  }

  assertAvailable(run: BuddyExtensionRunContext, path: string): void {
    if (this.unavailable(run).some(root => containsCanonicalPath(root, filePaths.sensitiveKey(path))))
      throw new DirectoryAccessError()
  }

  async refresh(run: BuddyExtensionRunContext, signal: AbortSignal): Promise<void> {
    const grants = this.#runs.get(run)
    if (!grants?.size)
      return
    const snapshot = [...grants.values()]
    const current = await Promise.all(snapshot.map(isSandboxDirectoryCurrent))
    signal.throwIfAborted()
    run.signal.throwIfAborted()
    if (this.#runs.get(run) !== grants)
      return
    const unavailable = this.#unavailable.get(run) ?? new Set<string>()
    const initialSize = grants.size
    for (const [index, grant] of snapshot.entries()) {
      if (!current[index] && grants.get(grant.path) === grant) {
        unavailable.add(filePaths.sensitiveKey(grant.path))
        grants.delete(grant.path)
      }
    }
    if (grants.size !== initialSize) {
      this.#unavailable.set(run, unavailable)
      this.#changes.fire(Object.freeze({ revision: ++this.#revision, runId: run.runId, kind: 'invalidated', count: grants.size }))
    }
  }

  getWriteGrants(run: BuddyExtensionRunContext | null, scope?: SandboxDirectoryScope): DirectoryGrant[] {
    return this.get(run).filter(grant => grant.access === 'write' && (!scope || scope.additionalDirectories.includes(grant))).map(grant => ({
      canonicalRoot: grant.path,
      grantId: `sandbox:${grant.path}`,
      identity: { device: grant.device, inode: grant.inode, birthtimeNs: grant.birthtimeNs },
      kind: 'granted',
      root: grant.path,
    }))
  }
}

async function isSandboxDirectoryCurrent(grant: SandboxDirectoryGrant): Promise<boolean> {
  const identity = await readDirectoryIdentity(grant.path)
  return !!identity && sameDirectoryIdentity(grant, identity)
}

export async function validateSandboxDirectory(grant: SandboxDirectoryGrant): Promise<void> {
  if (!await isSandboxDirectoryCurrent(grant))
    throw new ShellSandboxError('SANDBOX_DIRECTORY_CHANGED')
}
