import type { DirectoryGrantMutation } from './DirectoryGrantService'
import type { ReviewedDirectory } from './directoryIdentity'
import type { DirectoryGrant } from './resolveGrantedPath'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { assertReviewedDirectory, DirectoryAccessError, readDirectoryIdentity, reviewDirectory, sameDirectoryIdentity } from './directoryIdentity'

export interface SessionDirectoryGrantChange {
  readonly revision: number
  readonly kind: 'applied' | 'cleared' | 'invalidated'
  readonly count: number
  readonly removedCount: number
}

type DirectoryRoot = Pick<DirectoryGrant, 'root' | 'canonicalRoot'>
type RevokedGrants = (grants: readonly DirectoryGrant[]) => readonly DirectoryGrant[]

export class SessionDirectoryGrants {
  readonly #changes = new Emitter<SessionDirectoryGrantChange>(() => console.error('SESSION_GRANT_OBSERVER_FAILED'))
  readonly onDidChange = this.#changes.event
  readonly #unavailable = new Set<string>()
  readonly #getRevoked?: RevokedGrants
  #snapshot: readonly Readonly<DirectoryGrant>[]
  #revision = 0
  #disposed = false

  constructor(grants: readonly DirectoryGrant[], unavailable: readonly DirectoryRoot[] = [], getRevoked?: RevokedGrants) {
    this.#snapshot = copyEventSnapshot(grants)
    this.#getRevoked = getRevoked
    for (const grant of unavailable) this.#exclude(grant)
  }

  get snapshot(): readonly Readonly<DirectoryGrant>[] { return this.#snapshot }
  get isInitialSnapshot(): boolean { return this.#revision === 0 && !this.#disposed }
  get unavailable(): readonly string[] { return [...this.#unavailable] }

  async initialize(signal: AbortSignal): Promise<void> {
    const grants = await Promise.all(this.#snapshot.map(async (grant) => {
      if (grant.identity)
        return grant
      const identity = await readDirectoryIdentity(grant.root, grant.canonicalRoot)
      if (!identity && grant.kind === 'workspace')
        throw new DirectoryAccessError()
      return identity ? { ...grant, identity } : null
    }))
    signal.throwIfAborted()
    this.#invalidate(this.#snapshot.filter((_, index) => !grants[index]))
    this.#snapshot = copyEventSnapshot(grants.filter(grant => grant !== null))
  }

  async refreshForShell(sandbox: boolean, signal: AbortSignal): Promise<void> {
    const grants = sandbox ? this.#snapshot : this.#snapshot.filter(grant => grant.kind === 'workspace')
    await this.#verify(grants, signal)
  }

  async assertPaths(paths: readonly { requestedPath: string, canonicalPath: string }[], signal: AbortSignal): Promise<void> {
    const targets = new Set<DirectoryGrant>()
    for (const { requestedPath, canonicalPath } of paths) {
      for (const path of new Set([requestedPath, canonicalPath])) {
        let length = 0
        let match: DirectoryGrant | undefined
        for (const grant of this.#snapshot) {
          for (const root of [grant.root, grant.canonicalRoot]) {
            if (root.length > length && containsCanonicalPath(root, path)) {
              match = grant
              length = root.length
            }
          }
        }
        // An invalid child must not fall through to its parent or an automatic outside permit.
        for (const root of this.#unavailable) {
          if (root.length >= length && containsCanonicalPath(root, filePaths.sensitiveKey(path)))
            throw new DirectoryAccessError()
        }
        if (match)
          targets.add(match)
      }
    }
    await this.#verify([...targets], signal)
    if ([...targets].some(grant => !this.#snapshot.includes(grant)))
      throw new DirectoryAccessError()
  }

  async refreshApprovedShell(expected: readonly DirectoryGrant[], signal: AbortSignal): Promise<readonly DirectoryGrant[]> {
    if (expected !== this.#snapshot)
      throw new DirectoryAccessError('approval')
    return this.#verify(expected, signal, true)
  }

  async #verify(grants: readonly DirectoryGrant[], signal: AbortSignal, afterApproval = false): Promise<readonly DirectoryGrant[]> {
    signal.throwIfAborted()
    const missing = new Set<DirectoryGrant>()
    const current = await Promise.all(grants.map(async (grant) => {
      const identity = await readDirectoryIdentity(grant.root, grant.canonicalRoot)
      if (afterApproval && identity === undefined && grant.kind === 'granted' && grant.root === grant.canonicalRoot
        && (await reviewDirectory(grant.root)).root !== grant.root) {
        missing.add(grant)
      }
      return identity && grant.identity && sameDirectoryIdentity(grant.identity, identity)
    }))
    signal.throwIfAborted()
    if (this.#disposed)
      throw new DirectoryAccessError()
    if (afterApproval && grants !== this.#snapshot)
      throw new DirectoryAccessError('approval')
    const revoked = this.#revoked(grants)
    const invalid = grants.filter((grant, index) => !current[index] || revoked.has(grant))
    if (invalid.some(grant => grant.kind === 'workspace'))
      throw new DirectoryAccessError(afterApproval ? 'approval' : 'changed')
    this.#invalidate(invalid)
    if (afterApproval && invalid.some(grant => revoked.has(grant) || !missing.has(grant)))
      throw new DirectoryAccessError('approval')
    return this.#snapshot
  }

  #revoked(grants: readonly DirectoryGrant[]): Set<DirectoryGrant> {
    try {
      return new Set(this.#getRevoked?.(grants))
    }
    catch {
      throw new DirectoryAccessError('unverified')
    }
  }

  #exclude(grant: DirectoryRoot): void {
    this.#unavailable.add(filePaths.sensitiveKey(grant.root))
    this.#unavailable.add(filePaths.sensitiveKey(grant.canonicalRoot))
  }

  #invalidate(grants: readonly DirectoryGrant[]): void {
    const removed = grants.filter(grant => this.#snapshot.includes(grant))
    if (!removed.length)
      return
    for (const grant of removed) this.#exclude(grant)
    this.#snapshot = Object.freeze(this.#snapshot.filter(grant => !removed.includes(grant)))
    this.#changes.fire(Object.freeze({ revision: ++this.#revision, kind: 'invalidated', count: this.#snapshot.length, removedCount: removed.length }))
  }

  async apply(mutation: DirectoryGrantMutation, reviewed?: ReviewedDirectory): Promise<void> {
    const { canonicalRoot, id: grantId, root } = mutation.grant
    const identity = await readDirectoryIdentity(root, canonicalRoot)
    if (!identity || this.#unavailable.has(filePaths.sensitiveKey(canonicalRoot)))
      throw new DirectoryAccessError()
    if (reviewed && reviewed.root === canonicalRoot) {
      if (!sameDirectoryIdentity(reviewed.identity, identity))
        throw new DirectoryAccessError()
    }
    else if (reviewed) {
      await assertReviewedDirectory(reviewed)
    }
    if (this.#disposed)
      throw new Error('SESSION_GRANTS_STOPPED')
    const grant: DirectoryGrant = { canonicalRoot, grantId, kind: 'granted', root, identity }
    if (this.#revoked([grant]).size)
      throw new DirectoryAccessError()
    const covered = new Set(mutation.coveredGrantIds)
    const grants = this.#snapshot.filter(grant => !covered.has(grant.grantId))
    if (grants.length === this.#snapshot.length && grants.some(grant => grant.grantId === grantId))
      return
    const removedCount = this.#snapshot.length - grants.length
    if (!grants.some(grant => grant.grantId === grantId))
      grants.push(copyEventSnapshot(grant))
    this.#snapshot = Object.freeze(grants)
    this.#changes.fire(Object.freeze({ revision: ++this.#revision, kind: 'applied', count: grants.length, removedCount }))
  }

  dispose(): void {
    if (this.#disposed)
      return
    this.#disposed = true
    const removedCount = this.#snapshot.length
    this.#snapshot = Object.freeze([])
    this.#unavailable.clear()
    this.#changes.fire(Object.freeze({ revision: ++this.#revision, kind: 'cleared', count: 0, removedCount }))
    this.#changes.dispose()
  }
}
