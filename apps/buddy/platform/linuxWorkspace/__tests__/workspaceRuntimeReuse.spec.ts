import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, vi } from 'vitest'
import { REPOSITORY_URL } from '../../../shared/releases/repository'
import { workspaceRuntimeArtifactName } from '../../../shared/releases/workspaceRuntime'
import { resolveBuddySearchToolsDirectory } from '../../process/serviceEnvironment'
import bootstrap from '../workspace-runtime.sh?raw'
import { indexLinuxResources, inspectLinuxInstallation, prepareReleasedLinuxRuntime, searchLinuxDirectory, statLinuxResources } from '../workspaceRuntime'
import { cachedRuntime, inspectWorkspaceRuntimeCache } from '../workspaceRuntimeCache'
import { importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from '../workspaceRuntimeDownload'

vi.mock('../../wsl/wslTransport', () => ({
  listWslDistributions: vi.fn(),
  wslCommand: ({ name }: { name: string }, script: string, args: string[]) => ({ binary: '/bin/sh', args: ['-c', script, 'workspace', ...args], env: { HOME: name } }),
}))

const target = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
const version = '2.0.0'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

async function offline(): Promise<never> {
  throw new Error('Unexpected network access')
}

async function runtimeFixture() {
  const home = await realpath(await createTemporaryDirectory('runtime-install-'))
  const workspace = { distributionId: randomUUID(), distributionName: home, uid: userInfo().uid, user: userInfo().username, home }
  const options = { workspace, directory: join(home, 'missing'), bootstrap, version, signal: AbortSignal.timeout(10000), get: offline }
  const versions = join(home, '.local/share/lexora/workspace-runtime/versions')
  async function install(id: string, release: string, protocol: number, arch: string = target) {
    const root = join(versions, id.repeat(64))
    await mkdir(join(root, 'search-tools'), { recursive: true, mode: 0o700 })
    await writeFile(join(root, 'version'), release)
    await writeFile(join(root, 'target'), arch)
    for (const file of ['lexora-buddy-terminal', 'lexora-buddy-process-control', 'search-tools/rg', 'search-tools/fd'])
      await writeFile(join(root, file), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    await writeFile(join(root, 'lexora-buddy-file-reader'), `#!/bin/sh\necho '{"event":"ready","version":${protocol},"search":true}'\necho '{"id":1,"result":null}'\n`, { mode: 0o700 })
    return root
  }
  return { home, workspace, options, versions, install }
}

it.skipIf(process.platform !== 'linux')('filters Linux workspace entries in fd before its search limit', async () => {
  const { home, options, install } = await runtimeFixture()
  const installation = await install('a', version, 2)
  const tools = resolveBuddySearchToolsDirectory({ appPath: join(import.meta.dirname, '../../..'), resourcesPath: '', isPackaged: false })
  await copyFile(join(tools, 'fd'), join(installation, 'search-tools/fd'))
  const runtime = await prepareReleasedLinuxRuntime(options)
  const root = join(home, 'project')
  await mkdir(root)
  await Promise.all(Array.from({ length: 101 }, (_, index) => mkdir(join(root, `match-${index}`))))
  await writeFile(join(root, 'match.txt'), '')
  const search = (term: string, kind?: 'file' | 'directory') => searchLinuxDirectory(runtime, bootstrap, root, root, term, false, options.signal, kind)
  expect(await search('', 'file')).toEqual([{ kind: 'file', relativePath: 'match.txt' }])
  const folders = await search('match', 'directory')
  expect(folders).toHaveLength(100)
  expect(folders.every(entry => entry.kind === 'directory')).toBe(true)
  expect(await search('match.txt', 'directory')).toEqual([])
  expect(await search('match.txt')).toEqual([{ kind: 'file', relativePath: 'match.txt' }])
})

it.skipIf(process.platform !== 'linux')('probes resource versions on a legacy runtime without following links or treating path data as shell code', async () => {
  const { home, workspace, options, install } = await runtimeFixture()
  const installation = await install('a', version, 2)
  const tools = resolveBuddySearchToolsDirectory({ appPath: join(import.meta.dirname, '../../..'), resourcesPath: '', isPackaged: false })
  await copyFile(join(tools, 'fd'), join(installation, 'search-tools/fd'))
  const runtime = await prepareReleasedLinuxRuntime(options)
  const root = join(home, 'project')
  const source = join(root, '.agents/skills')
  const name = 'a \'$(echo test)\n.md'
  await mkdir(root)
  expect((await indexLinuxResources(runtime, bootstrap, root, source)).entries).toEqual([])
  await mkdir(source, { recursive: true })
  await writeFile(join(source, name), 'abc')
  await symlink(name, join(source, 'alias.md'))
  expect((await indexLinuxResources(runtime, bootstrap, root, source)).entries).toEqual([name])
  const paths = [name, 'alias.md', 'absent.md'].map(path => `.agents/skills/${path}`)
  const result = await statLinuxResources(workspace, bootstrap, root, paths)
  expect(result).toEqual([{ size: 3, identity: expect.stringMatching(/^\d+:\d+:/) }, 'unreadable', 'missing'])
  await expect(statLinuxResources(workspace, bootstrap, root, ['../outside'])).rejects.toThrow()
  await expect(statLinuxResources({ ...workspace, user: 'another' }, bootstrap, root, paths)).rejects.toThrow('WSL_WORKSPACE_USER_CHANGED')
})

it.skipIf(process.platform !== 'linux')('discovers only eligible installations and falls back by protocol without a cache or network', async () => {
  const { workspace, options, versions, install } = await runtimeFixture()
  const old = await install('a', '1.9.0', 2)
  await install('b', version, 1)
  await install('c', '2.0.1', 2)
  await install('d', '1.10.0', 2, target === 'linux-x64' ? 'linux-arm64' : 'linux-x64')
  await symlink(old, join(versions, 'e'.repeat(64)))
  const { candidates } = await inspectLinuxInstallation(workspace, version, bootstrap)
  expect(candidates.map(item => item.version)).toEqual([version, '1.9.0'])
  const runtime = await prepareReleasedLinuxRuntime(options)
  expect(runtime.release).toEqual({ target, version: '1.9.0', sha256: 'a'.repeat(64) })
  expect(runtime.extensions?.has('search')).toBe(true)
  await chmod(join(old, 'lexora-buddy-terminal'), 0o600)
  await expect(prepareReleasedLinuxRuntime({ ...options, mode: 'inspect' })).rejects.toThrow('WORKSPACE_RUNTIME_REPAIR_REQUIRED')
})

it.skipIf(process.platform !== 'linux')('never stages a development archive when inspecting an unprepared target', async () => {
  const { home, options } = await runtimeFixture()
  const name = workspaceRuntimeArtifactName(version, target)
  const archive = join(home, name)
  await writeFile(archive, 'development')
  await writeFile(`${archive}.sha256`, `${digest('development')}  ${name}\n`)
  await expect(prepareReleasedLinuxRuntime({ ...options, developmentDirectory: home, mode: 'inspect' })).rejects.toThrow('WORKSPACE_RUNTIME_REPAIR_REQUIRED')
  await expect(readFile(join(options.directory, `${name}.json`))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('selects the newest intact archive for the matching target using the profile index', async () => {
  const directory = await createTemporaryDirectory('runtime-cache-')
  async function cache(version: string, content = version) {
    const name = workspaceRuntimeArtifactName(version, target)
    const sha256 = digest(version)
    const url = `${REPOSITORY_URL}/releases/download/v${version}/${name}`
    await writeFile(join(directory, `${name}.json`), JSON.stringify({ version, name, sha256, size: version.length, url }))
    await writeFile(join(directory, `${sha256}.tar.gz`), content)
  }
  await cache('1.9.0')
  await cache('1.10.0')
  await cache('1.11.0', 'broken')
  await cache('3.0.0')
  const options = { directory, target, version, checksumDirectory: directory }
  expect((await cachedRuntime(directory, version, target))?.release.version).toBe('1.10.0')
  expect(await cachedRuntime(directory, version, target === 'linux-x64' ? 'linux-arm64' : 'linux-x64')).toBeUndefined()
  const snapshot = await inspectWorkspaceRuntimeCache(options)
  expect(snapshot.previous?.filter(entry => entry.verified).map(entry => entry.version)).toEqual(['1.10.0'])
  await cache(version)
  expect((await cachedRuntime(directory, version, target))?.release.version).toBe(version)
})

it('keeps development rebuilds isolated from the packaged checksum and profile', async () => {
  const home = await createTemporaryDirectory('runtime-profiles-')
  const name = workspaceRuntimeArtifactName(version, target)
  const developmentDirectory = join(home, 'artifacts')
  const archive = join(developmentDirectory, name)
  const checksumDirectory = join(home, 'bundled')
  await mkdir(developmentDirectory)
  await mkdir(checksumDirectory)
  await writeFile(join(checksumDirectory, `${name}.sha256`), `${digest('published')}  ${name}\n`)
  const options = { directory: join(home, 'cache'), checksumDirectory, target, version, signal: AbortSignal.timeout(5000), get: offline } as const
  for (const bytes of ['developer', 'rebuilt']) {
    await writeFile(archive, bytes)
    await writeFile(`${archive}.sha256`, `${digest(bytes)}  ${name}\n`)
    const dev = await resolveWorkspaceRuntimeDownload({ ...options, directory: join(home, 'dev-cache'), developmentDirectory })
    expect(await readFile(await dev.getArchive(), 'utf8')).toBe(bytes)
    await expect(importWorkspaceRuntimeArchive({ ...options, archive })).rejects.toThrow('WSL_LOCAL_PACKAGE_INVALID')
  }
})
