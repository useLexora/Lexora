import type { DirectoryIdentity } from './directoryIdentity'
import { containsCanonicalPath } from '../../../platform/filesystem/filePaths'
import { FilePathResolutionError, resolveFilePath } from '../../../platform/filesystem/resolveFilePath'
import { readDirectoryIdentity, sameDirectoryIdentity } from './directoryIdentity'

export interface DirectoryGrant {
  canonicalRoot: string
  grantId: string
  identity?: DirectoryIdentity
  kind: 'granted' | 'workspace'
  root: string
}

export interface GrantedPathResolution {
  canonicalPath: string
  grantId: string
  root: string
}

export type GrantedPathMode = 'existing' | 'create'

export class GrantedPathError extends Error {
  readonly code: 'INVALID_PATH' | 'PATH_NOT_FOUND' | 'PATH_OUTSIDE_GRANTED_DIRECTORY'

  constructor(code: GrantedPathError['code'], options?: ErrorOptions) {
    super('Lexora Buddy cannot access the requested path', options)
    this.name = 'GrantedPathError'
    this.code = code
  }
}

export async function resolveGrantedPath(
  grants: readonly DirectoryGrant[],
  requestedPath: string,
  mode: GrantedPathMode,
): Promise<GrantedPathResolution> {
  const { grant, target } = await resolveGrantedEntry(grants, requestedPath, mode)
  return { canonicalPath: target.canonicalPath, grantId: grant.grantId, root: grant.root }
}

export async function resolveGrantedEntry(grants: readonly DirectoryGrant[], requestedPath: string, mode: GrantedPathMode) {
  let target
  try {
    target = await resolveFilePath(requestedPath, mode)
  }
  catch (error) {
    throw new GrantedPathError(error instanceof FilePathResolutionError ? error.code : 'INVALID_PATH', { cause: error })
  }

  const grant = [...grants]
    .sort((left, right) => right.canonicalRoot.length - left.canonicalRoot.length)
    .find(grant => containsCanonicalPath(grant.canonicalRoot, target.canonicalPath))
  if (!grant)
    throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
  if (grant.identity) {
    const current = await readDirectoryIdentity(grant.root, grant.canonicalRoot)
    if (!current || !sameDirectoryIdentity(grant.identity, current))
      throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
  }

  return { grant, target }
}
