import type { ReleaseAsset, ReleaseRoute } from '../../../../platform/network/releaseAssets'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { gzipSync } from 'node:zlib'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it } from 'vitest'
import { archDeltaName, desktopUpdateArtifactName } from '../../../shared/desktopDistribution'
import { checkForDesktopUpdate } from '../../desktopUpdateService'
import { DesktopUpdateCache } from '../DesktopUpdateCache'
import { DesktopUpdateDelivery } from '../DesktopUpdateDelivery'
import { downloadDesktopUpdatePackage } from '../DesktopUpdatePackage'
import { DesktopUpdatePolicy } from '../DesktopUpdatePolicy'

const repository = 'https://github.com/useLexora/Lexora'
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function release(version: string, files: Record<string, Buffer>) {
  return {
    draft: false,
    prerelease: false,
    tag_name: `v${version}`,
    html_url: `${repository}/releases/tag/v${version}`,
    assets: Object.entries(files).map(([name, data]) => ({
      state: 'uploaded',
      name,
      digest: `sha256:${digest(data)}`,
      size: data.length,
      browser_download_url: `${repository}/releases/download/v${version}/${name}`,
    })),
  }
}

function installer(version: string, contents: string) {
  const name = desktopUpdateArtifactName('nsis', 'x64', version)
  const blocks = Array.from(contents, c => Buffer.alloc(16384, c))
  const bytes = Buffer.concat(blocks)
  const map = gzipSync(JSON.stringify({
    version: '2',
    files: [{ name: 'file', offset: 0, sizes: blocks.map(b => b.length), checksums: blocks.map(b => createHash('sha256').update(b).digest('base64').slice(0, 24)) }],
  }))
  return { name, bytes, map, metadata: release(version, { [name]: bytes, [`${name}.blockmap`]: map }) }
}

const old = installer('1.0.0', 'abcdefgh')
const next = installer('1.0.1', 'axcyefgh')
const policy = new DesktopUpdatePolicy({ schemaVersion: 1, format: 'nsis', architecture: 'x64', signing: 'none' })
const plan = policy.resolve(next.metadata, '1.0.1', old.metadata)
const settings = { enabled: false, proxies: [] }

async function seedBase(directory: string) {
  await mkdir(join(directory, 'pending'))
  await writeFile(join(directory, 'pending', old.name), old.bytes)
}

async function download(directory: string, update: ReleaseAsset, get: ReleaseRoute['get'], signal = new AbortController().signal) {
  await seedBase(directory)
  return downloadDesktopUpdatePackage({ directory, update, delta: plan.delta, get, signal, settings, progress: () => {} })
}

it('only selects verified adjacent releases and ignores incomplete or substituted maps', async () => {
  const skipped = release('1.0.2', {})
  let base
  await checkForDesktopUpdate({
    currentVersion: '1.0.0',
    fetchRelease: async () => new Response(JSON.stringify([old.metadata, skipped, next.metadata])),
    onRelease: (_, __, previous) => { base = previous },
  })
  expect(base).toBeUndefined()
  const replaced = structuredClone(next.metadata)
  replaced.assets[1]!.browser_download_url = 'https://example.invalid/substitute.blockmap'
  const selected = policy.resolve(replaced, '1.0.1', old.metadata)
  expect(selected.delta).toBeUndefined()
  expect(selected.update?.name).toBe(next.name)
})

it.each(['manual', 'automatic'])('uses only the full installer for a %s download when the user opts out after discovery', async (mode) => {
  const directory = await createTemporaryDirectory('desktop-update-')
  await seedBase(directory)
  const requests: string[] = []
  let enabled = true
  const delivery = new DesktopUpdateDelivery({
    directory,
    getDownloadSettings: () => settings,
    isIncrementalEnabled: () => enabled,
    get: async (url, init) => {
      requests.push(init.headers?.Range ?? url)
      return new Response(next.bytes)
    },
    requestInstall: async () => false,
    launchInstaller: async () => {},
    openPackage: async () => {},
    reportFailure: (error) => { throw error },
  })
  delivery.discover(plan)
  enabled = false
  if (mode === 'automatic')
    delivery.reconcile(true, true)
  await delivery.download(mode === 'automatic')
  expect(delivery.state.status).toBe('ready')
  expect(requests).toEqual([plan.update!.url])
  expect(digest(await readFile(join(directory, 'pending', next.name)))).toBe(plan.update!.sha256)
  await delivery.dispose()
})

it('merges short gaps and preserves exact byte ranges through the GitHub redirect', async () => {
  const directory = await createTemporaryDirectory('desktop-update-')
  const ranges: string[] = []
  const file = await download(directory, plan.update!, async (url, init) => {
    if (url.endsWith('.blockmap'))
      return new Response(url.includes(old.name) ? old.map : next.map)
    ranges.push(init.headers?.Range ?? '')
    if (url === plan.update!.url)
      return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/asset' } })
    return new Response(next.bytes.subarray(16384, 65536), { status: 206, headers: { 'Content-Range': `bytes 16384-65535/${next.bytes.length}` } })
  })
  expect(ranges).toEqual(['bytes=16384-65535', 'bytes=16384-65535'])
  expect(digest(await readFile(file))).toBe(digest(next.bytes))
  expect(await readdir(directory)).toEqual(['pending'])
})

it.each(['ignored', 'wrong-offset', 'corrupt', 'truncated', 'map-digest', 'disk-corrupt'])('falls back to a verified full package for %s delta data', async (failure) => {
  const directory = await createTemporaryDirectory('desktop-update-')
  let full = 0
  const file = await download(directory, plan.update!, async (url, init) => {
    if (url.endsWith('.blockmap'))
      return new Response(url.includes(old.name) || failure === 'map-digest' ? old.map : next.map)
    if (!init.headers?.Range) {
      full++
      return new Response(next.bytes)
    }
    if (failure === 'ignored')
      return new Response(next.bytes)
    if (failure === 'disk-corrupt') {
      const partial = await open(join(directory, 'pending', `${next.name}.download`), 'r+')
      try {
        await partial.write(Buffer.from([0]))
      }
      finally {
        await partial.close()
      }
    }
    const block = next.bytes.subarray(16384, failure === 'truncated' ? 65535 : 65536)
    const start = failure === 'wrong-offset' ? 0 : 16384
    return new Response(failure === 'corrupt' ? Buffer.alloc(block.length) : block, { status: 206, headers: { 'Content-Range': `bytes ${start}-65535/${next.bytes.length}` } })
  })
  expect(full).toBe(1)
  expect(digest(await readFile(file))).toBe(digest(next.bytes))
  expect((await readdir(join(directory, 'pending'))).sort()).toEqual([old.name, next.name])
})

it('cancels a range without restarting a full download or committing staging files', async () => {
  const directory = await createTemporaryDirectory('desktop-update-')
  const controller = new AbortController()
  await expect(download(directory, plan.update!, async (url) => {
    if (url.endsWith('.blockmap'))
      return new Response(url.includes(old.name) ? old.map : next.map)
    controller.abort()
    throw controller.signal.reason
  }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(await readdir(join(directory, 'pending'))).toEqual([old.name])
  expect(await readdir(directory)).toEqual(['pending'])
})

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/zstd'))('rebuilds Arch packages and releases only the base when incremental updates are disabled', async () => {
  const directory = await createTemporaryDirectory('arch-update-')
  const pending = join(directory, 'pending')
  await mkdir(pending)
  const base = randomBytes(256 * 1024)
  const target = Buffer.concat([base, Buffer.from('new contents')])
  const compress = (data: Buffer) => execFileSync('/usr/bin/zstd', ['-q', '-3', '-T1', '-c'], { input: data })
  const oldName = desktopUpdateArtifactName('pacman', 'x64', '1.0.0')
  const name = desktopUpdateArtifactName('pacman', 'x64', '1.0.1')
  const original = compress(base)
  const ref = join(directory, 'previous.tar')
  await writeFile(ref, base)
  await writeFile(join(pending, oldName), original)
  const patch = execFileSync('/usr/bin/zstd', [`--patch-from=${ref}`, `--stream-size=${target.length}`, '-q', '-c'], { input: target })
  const deltaName = archDeltaName(name, digest(original))
  const arch = new DesktopUpdatePolicy({ schemaVersion: 1, format: 'pacman', architecture: 'x64', signing: 'none' })
  const cache = new DesktopUpdateCache(directory, arch, '1.0.0')
  const archPlan = arch.resolve(release('1.0.1', { [name]: compress(target), [deltaName]: patch }), '1.0.1', release('1.0.0', { [oldName]: original }))
  const { update, delta } = archPlan
  await cache.cleanup({ update: null, fallback: null, reason: null, mode: 'release' })
  const file = await downloadDesktopUpdatePackage({
    directory,
    update: update!,
    delta,
    signal: new AbortController().signal,
    settings,
    progress: () => {},
    get: async url => url.endsWith(deltaName) ? new Response(patch) : new Response(null, { status: 404 }),
  })
  expect(digest(await readFile(file))).toBe(update!.sha256)
  expect((await cache.summary()).files).toBe(2)
  await cache.cleanup(archPlan, { retainBase: false })
  expect(await readdir(pending)).toEqual([name])
  await cache.clear()
  expect(await readdir(pending)).toEqual([])
})
