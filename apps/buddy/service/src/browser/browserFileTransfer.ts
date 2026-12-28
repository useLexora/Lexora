import type { BrowserAction } from '../../../shared/browser'
import type { BrowserFileTransfer } from '../../../shared/browser/browserFileTransfer'
import type { DirectoryGrant } from '../directories/resolveGrantedPath'
import { Buffer } from 'node:buffer'
import { lstat, realpath } from 'node:fs/promises'
import { basename } from 'node:path'
import { filePaths } from '../../../platform/filesystem/filePaths'
import { readStrictNativeBoundedFile } from '../../../platform/filesystem/nativeBoundedFile'
import { BROWSER_UPLOAD_MAX_BYTES, browserFileTransferSchema } from '../../../shared/browser/browserFileTransfer'
import { BROWSER_UPLOAD_MAX_FILES } from '../../../shared/browser/primitives'
import { GrantedPathError, resolveGrantedPath } from '../directories/resolveGrantedPath'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'

export async function prepareBrowserFileTransfer(
  action: BrowserAction,
  grants: readonly DirectoryGrant[] | undefined,
  signal: AbortSignal,
): Promise<{ transfer?: BrowserFileTransfer, bytes?: Uint8Array<ArrayBuffer> }> {
  if (action.kind !== 'upload' && action.kind !== 'download')
    return {}
  signal.throwIfAborted()
  if (!grants?.length)
    throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
  try {
    const sensitive = createSensitivePathMatcher()
    const workspaces = grants.filter(grant => grant.kind === 'workspace')
    if (action.kind === 'download') {
      const grant = workspaces.at(-1)
      if (!grant || sensitive.matches(grant.canonicalRoot))
        throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
      const directory = await realpath(grant.root)
      const stat = await lstat(directory, { bigint: true })
      signal.throwIfAborted()
      if (directory !== grant.canonicalRoot || !stat.isDirectory() || !stat.ino)
        throw new GrantedPathError('INVALID_PATH')
      return { transfer: { kind: 'download', directory, device: String(stat.dev), inode: String(stat.ino) } }
    }

    if (!action.paths.length || action.paths.length > BROWSER_UPLOAD_MAX_FILES)
      throw new GrantedPathError('INVALID_PATH')
    const paths = new Set<string>()
    const files = []
    const chunks = []
    let remaining = BROWSER_UPLOAD_MAX_BYTES
    for (const path of action.paths) {
      signal.throwIfAborted()
      const requested = filePaths.resolveInput(path)
      if (sensitive.matches(requested) || paths.has(requested))
        throw new GrantedPathError('INVALID_PATH')
      paths.add(requested)
      const target = await resolveGrantedPath(grants, requested, 'existing')
      const grant = grants.find(candidate => candidate.grantId === target.grantId)
      if (!grant || requested !== target.canonicalPath || await realpath(grant.root) !== grant.canonicalRoot)
        throw new GrantedPathError('PATH_OUTSIDE_GRANTED_DIRECTORY')
      const data = await readStrictNativeBoundedFile(grant.canonicalRoot, requested, remaining, signal)
      remaining -= data.byteLength
      files.push({ name: basename(requested), size: data.byteLength })
      chunks.push(data)
    }
    signal.throwIfAborted()
    return { transfer: browserFileTransferSchema.parse({ kind: 'upload', files }), bytes: Buffer.concat(chunks) }
  }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof GrantedPathError)
      throw error
    throw new GrantedPathError('INVALID_PATH')
  }
}
