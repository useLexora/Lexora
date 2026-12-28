import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveBuddySearchToolsDirectory } from '../../../../platform/process/serviceEnvironment'
import { DirectorySearchIndex } from '../DirectorySearchIndex'
import { parseDirectorySearch, searchDirectoryEntries } from '../searchDirectoryEntries'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'buddy-directory-search-'))
  roots.push(root)
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const grant = { canonicalRoot: workspace, root: workspace, grantId: 'workspace', kind: 'workspace' as const }
  return { root, workspace, grant, search: (query: string, deep = false) => {
    const parsed = parseDirectorySearch(query, workspace)
    return searchDirectoryEntries(grant, parsed.path, parsed.term, deep)
  } }
}

describe('directory browsing and explicit deep search', () => {
  it('keeps direct children ahead of nested matches and scopes deep search to the browsed directory', async () => {
    const { workspace, search } = await fixture()
    await mkdir(join(workspace, 'apps', 'nested'), { recursive: true })
    await mkdir(join(workspace, '.playwright', 'runs', '2026-app-check'), { recursive: true })
    await writeFile(join(workspace, 'apps', 'nested', 'api.ts'), 'fixture')
    expect((await search('ap')).entries.map(entry => entry.name)).toEqual(['apps'])
    expect((await search('ap', true)).entries.map(entry => entry.name)).toEqual(['apps', 'api.ts', '2026-app-check', 'nested'])
    expect((await search('apps/ap')).entries).toEqual([])
    expect((await search('apps/ap', true)).entries.map(entry => entry.name)).toEqual(['api.ts'])
    expect((await search('apps/')).entries.map(entry => entry.name)).toEqual(['nested'])
  })

  it('finds nested names, including deferred paths, without expanding an empty query', async () => {
    vi.stubEnv('PI_TOOLS_DIR', resolveBuddySearchToolsDirectory({ appPath: join(import.meta.dirname, '../../../..'), resourcesPath: '', isPackaged: false }))
    const { root, workspace, search } = await fixture()
    const name = 'useChatComposerSuggestions.ts'
    for (const dir of ['src', '.cache', 'build', 'node_modules', '.git', '.cache/node_modules']) {
      await mkdir(join(workspace, dir), { recursive: true })
      await writeFile(join(workspace, dir, name), '')
    }
    await writeFile(join(root, name), '')
    await symlink(join(root, name), join(workspace, 'uccs'))
    expect((await search('', true)).entries.every(entry => entry.kind === 'directory')).toBe(true)
    expect((await search('uccs', true)).entries.map(entry => entry.relativePath).sort()).toEqual(['.cache', 'build', 'src'].map(dir => join(dir, name)))
  })

  it('revalidates indexed paths and refreshes a stale miss after nested edits', async () => {
    const { root, workspace, grant } = await fixture()
    const nested = join(workspace, 'nested')
    await mkdir(nested)
    await writeFile(join(nested, 'first.ts'), '')
    const index = new DirectorySearchIndex()
    let authorized = true
    const search = (term: string) => searchDirectoryEntries(grant, workspace, term, true, { index, isCurrent: () => authorized })
    try {
      await expect.poll(async () => (await search('first')).entries.length).toBe(1)
      await rm(join(nested, 'first.ts'))
      await writeFile(join(root, 'outside.ts'), '')
      await symlink(join(root, 'outside.ts'), join(nested, 'first.ts'))
      expect((await search('first')).entries).toEqual([])
      await writeFile(join(nested, 'second.ts'), '')
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + 3_000)
      await expect.poll(async () => (await search('second')).entries.map(entry => entry.name)).toEqual(['second.ts'])
      authorized = false
      await expect(search('second')).rejects.toThrow('Directory is no longer available')
    }
    finally {
      index.dispose()
    }
  })

  it('isolates shallow and recursive snapshots, rechecks file metadata and expires changed directories', async () => {
    const { root, workspace, grant } = await fixture()
    const index = new DirectorySearchIndex()
    const nested = join(workspace, 'nested')
    await mkdir(nested)
    await writeFile(join(nested, 'leaf.txt'), 'nested')
    const file = join(workspace, 'file.txt')
    await writeFile(file, 'a')
    let authorized = true
    const search = (term: string, deep = false) => searchDirectoryEntries(grant, workspace, term, deep, { index, isCurrent: () => authorized })
    try {
      expect((await search('f')).entries[0]).toMatchObject({ name: 'file.txt', sizeBytes: 1 })
      await writeFile(file, 'updated')
      expect((await search('file')).entries[0]).toMatchObject({ name: 'file.txt', sizeBytes: 7 })
      await expect.poll(async () => (await search('leaf', true)).entries.map(entry => entry.name)).toEqual(['leaf.txt'])
      expect((await search('leaf')).entries).toEqual([])
      await writeFile(join(workspace, 'added.txt'), 'new')
      expect((await search('added')).entries.map(entry => entry.name)).toEqual(['added.txt'])
      await rm(file)
      await writeFile(join(root, 'outside'), 'outside')
      await symlink(join(root, 'outside'), file)
      expect((await search('file')).entries).toEqual([])
      authorized = false
      await expect(search('added')).rejects.toThrow('Directory is no longer available')
    }
    finally {
      index.dispose()
    }
  })

  it('ranks before limiting results so early substring matches cannot crowd out a prefix', async () => {
    const { workspace, search } = await fixture()
    await Promise.all(Array.from({ length: 65 }, (_, index) => writeFile(join(workspace, `a-ap-${index}.txt`), 'fixture')))
    await mkdir(join(workspace, 'apps'))
    const result = await search('ap')
    expect(result.entries).toHaveLength(50)
    expect(result.entries[0]!.name).toBe('apps')
    expect(result.hasMore).toBe(true)
  })

  it('skips ignored trees during deep search but permits deliberate browsing without a format filter', async () => {
    const { workspace, search } = await fixture()
    await mkdir(join(workspace, 'node_modules'))
    await writeFile(join(workspace, 'node_modules', 'asset.avif'), 'fixture')
    expect((await search('avif', true)).entries).toEqual([])
    expect((await search('node_modules/')).entries.map(entry => entry.name)).toEqual(['asset.avif'])
  })

  it('rejects traversal and escaping symlinks while exposing ordinary dotfiles', async () => {
    const { root, workspace, search } = await fixture()
    await writeFile(join(root, 'outside.txt'), 'outside')
    await writeFile(join(workspace, '.env'), 'synthetic')
    await writeFile(join(workspace, '.env.example'), 'synthetic')
    await symlink(join(root, 'outside.txt'), join(workspace, 'escape.txt'))
    expect((await search('')).entries.map(entry => entry.name)).toEqual(['.env', '.env.example'])
    await expect(search('../')).rejects.toMatchObject({ code: 'PATH_OUTSIDE_GRANTED_DIRECTORY' })
  })
})
