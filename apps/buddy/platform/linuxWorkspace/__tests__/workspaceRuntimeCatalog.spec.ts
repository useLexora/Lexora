import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, vi } from 'vitest'
import { REPOSITORY_URL } from '../../../shared/releases/repository'
import { workspaceRuntimeArtifactName, workspaceRuntimeTargets } from '../../../shared/releases/workspaceRuntime'
import { workspaceRuntimeBuild } from '../../../workspaceRuntimeBuild'
import { cachedCompatibleRuntime, clearWorkspaceRuntimeArchive, inspectWorkspaceRuntimeCache } from '../workspaceRuntimeCache'
import { importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from '../workspaceRuntimeDownload'

const { version, pin } = vi.hoisted(() => ({
  version: '2.0.0',
  pin: { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', size: 3, manifestSha256: 'b'.repeat(64) },
}))
vi.mock('../../../buddy.version.json', () => ({ default: { workspaceRuntimeVersion: version } }))
vi.mock('../../../workspace-runtime.json', () => ({ default: [{ version: '1.0.0', assets: { 'linux-x64': pin, 'linux-arm64': { ...pin, sha256: 'a'.repeat(64) } } }] }))

const target = 'linux-x64'
const name = workspaceRuntimeArtifactName(version, target)
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

it('embeds both first-release targets and fails closed on missing, duplicated or mismatched build inputs', () => {
  const inputs = workspaceRuntimeTargets.map(target => ({ ...pin, target, version }))
  const build = (records: unknown[]) => workspaceRuntimeBuild(JSON.stringify(records)).__LEXORA_WORKSPACE_RUNTIME__
  expect(JSON.parse(build(inputs))).toEqual({ version, assets: { 'linux-x64': pin, 'linux-arm64': pin } })
  expect(() => build([inputs[0]])).toThrow()
  expect(() => build([inputs[0], inputs[0]])).toThrow()
  expect(() => build([inputs[0], { ...inputs[1], version: '3.0.0' }])).toThrow()
  expect(() => build([inputs[0], { ...inputs[1], manifestSha256: 'invalid' }])).toThrow()
})

it('finds and clears a pinned historic archive even without the mutable cache index', async () => {
  const directory = await createTemporaryDirectory('trusted-runtime-')
  const options = { directory, version, checksumDirectory: directory, target } as const
  const archive = join(directory, `${pin.sha256}.tar.gz`)
  await writeFile(archive, 'abc')
  expect((await inspectWorkspaceRuntimeCache(options)).previous).toMatchObject([{ compatible: true, version: '1.0.0' }])
  expect((await cachedCompatibleRuntime(directory, version, target))?.archive).toBe(archive)
  expect(await cachedCompatibleRuntime(directory, version, 'linux-arm64')).toBeUndefined()
  await writeFile(archive, 'def')
  expect(await cachedCompatibleRuntime(directory, version, target)).toBeUndefined()
  await clearWorkspaceRuntimeArchive({ ...options, archiveVersion: '1.0.0', archiveDigest: pin.sha256 })
  expect((await inspectWorkspaceRuntimeCache(options)).previous).toEqual([])
})

it('uses local builds only for development and rejects them against the published digest in the installed app', async () => {
  const home = await createTemporaryDirectory('runtime-profiles-')
  const version = '1.0.0'
  const name = workspaceRuntimeArtifactName(version, target)
  const directory = join(home, '.lexora', 'cache', 'workspace-runtime')
  const devCache = join(home, '.lexora-dev', 'cache', 'workspace-runtime')
  const developmentDirectory = join(home, 'artifacts')
  const archive = join(developmentDirectory, name)
  await mkdir(developmentDirectory)
  await writeFile(archive, 'developer')
  await writeFile(`${archive}.sha256`, `${digest('developer')}  ${name}\n`)
  const options = { directory, target, version, signal: AbortSignal.timeout(5000), checksumDirectory: join(home, 'bundled') } as const
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${pin.sha256}.tar.gz`), 'abc')
  const dev = await resolveWorkspaceRuntimeDownload({ ...options, directory: devCache, developmentDirectory })
  expect(await readFile(await dev.getArchive(), 'utf8')).toBe('developer')
  await expect(importWorkspaceRuntimeArchive({ ...options, archive })).rejects.toThrow('WSL_LOCAL_PACKAGE_INVALID')
  await expect(importWorkspaceRuntimeArchive({ ...options, archive, checksumDirectory: developmentDirectory })).rejects.toThrow('WSL_LOCAL_VERIFICATION_UNAVAILABLE')
  const installed = await resolveWorkspaceRuntimeDownload(options)
  expect(await readFile(await installed.getArchive(), 'utf8')).toBe('abc')
  expect(JSON.parse(await readFile(join(devCache, `${name}.json`), 'utf8')).sha256).toBe(digest('developer'))
  expect(JSON.parse(await readFile(join(directory, `${name}.json`), 'utf8')).sha256).toBe(pin.sha256)
})

it('replaces the profile index on a same-version rebuild without treating that index as a trusted digest', async () => {
  const directory = await createTemporaryDirectory('isolated-runtime-')
  const developmentDirectory = join(directory, 'development')
  const archive = join(developmentDirectory, name)
  const sha256 = digest('forged')
  const index = JSON.stringify({ name, version, sha256, size: 6, url: `${REPOSITORY_URL}/releases/download/v${version}/${name}` })
  const metadata = join(directory, `${name}.json`)
  await writeFile(metadata, index)
  await writeFile(join(directory, `${sha256}.tar.gz`), 'forged')
  await mkdir(developmentDirectory)
  await writeFile(archive, 'developer')
  await writeFile(`${archive}.sha256`, `${digest('developer')}  ${name}\n`)
  const options = { directory, target, version, signal: AbortSignal.timeout(5000), get: async () => Response.json({}) } as const
  await expect(resolveWorkspaceRuntimeDownload(options)).rejects.toThrow('WSL_RELEASE_ASSET_UNAVAILABLE')
  await expect(importWorkspaceRuntimeArchive({ ...options, checksumDirectory: directory, archive: join(directory, `${sha256}.tar.gz`) })).rejects.toThrow('WSL_LOCAL_VERIFICATION_UNAVAILABLE')
  const dev = await resolveWorkspaceRuntimeDownload({ ...options, developmentDirectory })
  expect(await readFile(await dev.getArchive(), 'utf8')).toBe('developer')
  expect(JSON.parse(await readFile(metadata, 'utf8'))).toMatchObject({ name, version, sha256: digest('developer') })
  await writeFile(archive, 'rebuilt')
  await writeFile(`${archive}.sha256`, `${digest('rebuilt')}  ${name}\n`)
  const rebuilt = await resolveWorkspaceRuntimeDownload({ ...options, developmentDirectory })
  expect(await readFile(await rebuilt.getArchive(), 'utf8')).toBe('rebuilt')
  expect(JSON.parse(await readFile(metadata, 'utf8'))).toMatchObject({ name, version, sha256: digest('rebuilt') })
  await expect(resolveWorkspaceRuntimeDownload(options)).rejects.toThrow('WSL_RELEASE_ASSET_UNAVAILABLE')
})
