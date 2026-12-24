import type { DirectoryGrant } from '../../directories/resolveGrantedPath'
import { Buffer } from 'node:buffer'
import { link, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserActParamsSchema, browserCapabilityActToolInputSchema } from '../../../../shared/browser/actions'
import { prepareBrowserFileTransfer } from '../browserFileTransfer'

const signal = new AbortController().signal
const grant = (root: string): DirectoryGrant => ({ grantId: root, kind: 'workspace', canonicalRoot: root, root })
const upload = (...paths: string[]) => ({ kind: 'upload' as const, ref: 'e1', paths })
const download = { kind: 'download', ref: 'e2' } as const
const directory = () => createTemporaryDirectory('lexora-browser-transfer-', { realpath: true })

afterEach(() => vi.unstubAllEnvs())

describe('browser transfer authorization', () => {
  it('snapshots only granted regular files into the internal binary RPC, without exposing a path-backed chooser', async () => {
    const root = await directory()
    const large = join(root, 'file.txt')
    const empty = join(root, 'empty.txt')
    const original = Buffer.alloc(1_100_000, 32)
    await writeFile(large, original)
    await writeFile(empty, '')
    const action = upload(large, empty)
    const prepared = await prepareBrowserFileTransfer(action, [grant(root)], signal)
    await writeFile(large, 'replacement')
    expect(prepared.transfer).toEqual({ kind: 'upload', files: [{ name: 'file.txt', size: original.length }, { name: 'empty.txt', size: 0 }] })
    expect(Buffer.from(prepared.bytes!).equals(original)).toBe(true)
    const id = '00000000-0000-4000-8000-000000000001'
    const request = { action, pageId: id, sessionId: id, observationId: id, documentRevision: 1, frameId: 'main-frame', controlEpoch: 1, ...prepared }
    expect(browserActParamsSchema.safeParse(request).success).toBe(true)
    expect(browserCapabilityActToolInputSchema.safeParse({ action, ...prepared }).success).toBe(false)
  })

  it('rejects missing grants, relative paths, outside inputs, directories and hard links even inside an allowed directory', async () => {
    const root = await directory()
    const outside = join(await directory(), 'outside')
    await writeFile(outside, 'not granted')
    const alias = join(root, 'alias')
    await link(outside, alias)
    for (const file of ['relative', outside, root, alias])
      await expect(prepareBrowserFileTransfer(upload(file), [grant(root)], signal)).rejects.toMatchObject({ name: 'GrantedPathError' })
    for (const action of [upload(alias), download])
      await expect(prepareBrowserFileTransfer(action, undefined, signal)).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    await expect(prepareBrowserFileTransfer(download, [{ ...grant(root), kind: 'granted' }], signal)).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
  })

  it('rejects protected targets and does not let a directory grant override sensitive roots', async () => {
    const root = await directory()
    const file = join(root, 'payload')
    await writeFile(file, 'protected')
    vi.stubEnv('LEXORA_BUDDY_STORAGE_PROTECTION', JSON.stringify([root]))
    await expect(prepareBrowserFileTransfer(upload(file), [grant(root)], signal)).rejects.toMatchObject({ name: 'GrantedPathError' })
    await expect(prepareBrowserFileTransfer(download, [grant(root)], signal)).rejects.toMatchObject({ name: 'GrantedPathError' })
  })

  it('refuses replaced directory roots and symlinks including aliases to a permitted file', async () => {
    const root = await directory()
    const folder = join(root, 'files')
    await mkdir(folder)
    await writeFile(join(folder, 'payload'), 'content')
    const alias = join(root, 'alias')
    await symlink(folder, alias, 'junction')
    await expect(prepareBrowserFileTransfer(upload(join(alias, 'payload')), [grant(root)], signal)).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
    await rm(alias)
    await rename(folder, alias)
    await symlink(alias, folder, 'junction')
    await expect(prepareBrowserFileTransfer(download, [grant(folder)], signal)).rejects.toMatchObject({ code: 'INVALID_PATH' })
  })

  it('prefers the owned scratch workspace over a project or additional grant and rejects stale invocations', async () => {
    const project = await directory()
    const scratch = await directory()
    const grants = [grant(project), grant(scratch)]
    const request = await prepareBrowserFileTransfer(download, grants, signal)
    expect(request.transfer).toMatchObject({ kind: 'download', directory: scratch })
    await expect(prepareBrowserFileTransfer(download, grants, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  })
})
