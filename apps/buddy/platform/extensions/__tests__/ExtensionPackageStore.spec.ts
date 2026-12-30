import type { InstalledExtension } from '../ExtensionPackageStore'
import { cp, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { extensionJsonSchema } from '../../../shared/extensions/extensionApi'
import { extensionCompatibilityIssue } from '../../../shared/extensions/extensionCompatibility'
import { addedExtensionPermissions, extensionCompatible, extensionManifestSchema } from '../../../shared/extensions/extensionManifest'
import { compileExtensionSource } from '../compileExtensionSource'
import { readExtensionDirectory, unpackExtension } from '../extensionFiles'
import { extensionActivationOrder, ExtensionPackageStore } from '../ExtensionPackageStore'
import { createStore, manifest, reviewPackage } from './fixtures'

const roots: string[] = []
async function fixture() {
  const result = await createStore()
  roots.push(result.root)
  return result
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('extension package contract', () => {
  it('reviews each new program and preserves a deliberate return to automatic discovery', async () => {
    const { root, store } = await fixture()
    const view = 'tests.reader.local'
    const item = { id: 'tests.reader.executable', key: 'executable', group: 'tests.reader.paths', title: 'Executable', type: 'string' as const, program: 'git', default: '' }
    const value = manifest({
      apiVersion: 5,
      permissions: { programs: ['git'] },
      contributes: {
        views: [{ id: view, entry: 'view.js', resource: 'none', title: 'Local' }],
        launchers: [{ id: 'tests.reader.show', view, target: 'files.sidebar', title: 'Show' }],
        settings: {
          modules: [{ id: 'tests.reader.settings', title: 'Reader' }],
          groups: [{ id: item.group, module: 'tests.reader.settings', title: 'Paths' }],
          items: [item],
        },
      },
    })
    const first = await reviewPackage(root, store, value)
    expect(first.addedPermissions).toEqual(['programs:git'])
    await store.install(first.token)
    const update = { ...value, version: '1.1.0', permissions: { ...value.permissions, programs: ['git', 'rg'], remotePrograms: ['git'] } }
    expect((await reviewPackage(root, store, update)).addedPermissions).toEqual(['programs:rg', 'remotePrograms:git'])
    for (const invalid of [
      { apiVersion: 4 },
      { executionScope: 'service' },
      { permissions: { programs: ['git', 'git'] } },
      { permissions: { programs: ['git'], remotePrograms: ['git', 'git'] } },
      { permissions: { programs: ['git'], remotePrograms: ['rg'] } },
      { permissions: { programs: ['rg'] } },
      { contributes: { ...value.contributes, launchers: [] } },
      { contributes: { ...value.contributes, settings: { ...value.contributes.settings, items: [{ ...item, default: '/bin/git' }] } } },
    ])
      expect(extensionManifestSchema.safeParse({ ...value, ...invalid }).success).toBe(false)
    const loaded = new ExtensionPackageStore(store.root, store.appVersion, undefined, async () => '/custom/git')
    await loaded.load()
    expect(await loaded.configuration(value.id)).toEqual({ executable: '' })
    await loaded.saveConfiguration(value.id, { executable: '/other/git' })
    await loaded.saveConfiguration(value.id, { executable: '' })
    expect(await loaded.configuration(value.id)).toEqual({ executable: '' })
  })

  it.each([undefined, ''])('retains old repository packages without activating them and migrates only an unset path (%s)', async (existing) => {
    const { root, store } = await fixture()
    const other = manifest({ apiVersion: 5 })
    await store.install((await reviewPackage(root, store, other)).token)
    const id = 'lexora.git'
    const path = join(store.root, 'installed.json')
    const index = JSON.parse(await readFile(path, 'utf8'))
    const reader = index.installed[other.id]
    reader.current.manifest.permissions.repositoryWrite = false
    const old = structuredClone(reader)
    old.current.manifest = { ...manifest({ id, apiVersion: 4 }), permissions: { repositoryWrite: true, data: ['repository.changes', 'repository.history'] } }
    old.pending = structuredClone(old.current)
    old.pending.manifest.version = '1.0.1'
    old.enabled = false
    index.installed[id] = old
    await writeFile(path, JSON.stringify(index))
    if (existing !== undefined)
      await store.saveConfiguration(id, { executable: existing })
    await store.saveData(id, { retained: true }, 1)
    const loaded = new ExtensionPackageStore(store.root, store.appVersion, undefined, async () => '/custom/git')
    await loaded.load()
    const legacy = loaded.installed[id]!.current.manifest
    expect(extensionCompatible(legacy, store.appVersion)).toBe(false)
    expect(extensionCompatibilityIssue(legacy, store.appVersion)?.reason).toBe('capability-retired')
    expect(loaded.unavailable).toEqual([])
    expect(loaded.installed[other.id]!.current.manifest).toEqual(other)
    await expect(loaded.promote(id)).rejects.toThrow('EXTENSION_INCOMPATIBLE')
    await loaded.enable(other.id, false)
    expect(JSON.parse(await readFile(path, 'utf8')).installed[id]).toEqual(old)
    const view = `${id}.status`
    const next = manifest({
      id,
      version: '1.1.0',
      apiVersion: 5,
      permissions: { programs: ['git'], remotePrograms: ['git'], clipboardWrite: true },
      contributes: {
        views: [{ id: view, entry: 'view.js', title: 'Changes', resource: 'none' }],
        launchers: [{ id: `${id}.show`, view, target: 'files.sidebar', title: 'Show' }],
        settings: {
          modules: [{ id: `${id}.settings`, title: 'Settings' }],
          groups: [{ id: `${id}.paths`, module: `${id}.settings`, title: 'Paths' }],
          items: [{ id: `${id}.exe`, group: `${id}.paths`, type: 'string', title: 'Git', key: 'executable', program: 'git', default: '' }],
        },
      },
    })
    const review = await reviewPackage(root, loaded, next)
    expect(review.addedPermissions).toEqual(['programs:git', 'remotePrograms:git', 'clipboardWrite'])
    await loaded.install(review.token)
    const reopened = new ExtensionPackageStore(store.root, store.appVersion, undefined, async () => '/custom/git')
    await reopened.load()
    await reopened.promote(id)
    expect(reopened.installed[id]).toMatchObject({ enabled: false, pending: null, current: { manifest: next } })
    expect(await reopened.configuration(id)).toEqual({ executable: existing ?? '/custom/git' })
    expect(await reopened.data(id)).toEqual({ version: 1, value: { retained: true } })
  })

  it('installs and reloads known contributions while ignoring unsupported declarations without granting them', async () => {
    const { root, store } = await fixture()
    const value = manifest()
    const input = { ...value, futureMetadata: { enabled: true }, permissions: { ...value.permissions, futureExecution: true, futureAccess: 'read', futureMetadata: { enabled: true } }, contributes: { ...value.contributes, futureProvider: { entry: 'future.js' } } }
    const review = await reviewPackage(root, store, input)
    expect(review.manifest).toEqual(value)
    expect(review.addedPermissions).toEqual(['selectedResource:read'])
    await store.install(review.token)
    const pkg = store.installed[value.id]!.current
    expect(JSON.parse(await readFile(join(store.packageRoot(pkg), 'extension.json'), 'utf8')).permissions).toEqual(input.permissions)
    const reloaded = new ExtensionPackageStore(store.root, '0.7.3')
    await reloaded.load()
    expect(reloaded.installed[value.id]!.current.manifest.permissions).toEqual(value.permissions)
    expect(new TextDecoder().decode(await reloaded.asset(reloaded.installed[value.id]!.current, 'extension.js'))).toBe('export function activate() {}')
  })
  it('rejects missing native inference entries before installation and preserves reviewed native bytes', async () => {
    const { root, store } = await fixture()
    const value = manifest({ apiVersion: 4, permissions: { inference: true }, contributes: { inference: { runtimes: [{ id: 'chat', entry: 'native/chat.mjs', platforms: ['linux-x64'] }], capabilities: [{ id: 'chat', title: 'Chat', kind: 'chat.completion', runtime: 'chat' }] } } })
    await expect(reviewPackage(root, store, value)).rejects.toThrow('EXTENSION_ENTRY_MISSING')
    const source = 'import process from "node:process"; export const version = process.version'
    value.contributes.inference!.preparation = { entry: 'native/prepare.mjs', platforms: ['linux-x64'] }
    await expect(reviewPackage(root, store, value, { 'native/chat.mjs': source })).rejects.toThrow('EXTENSION_ENTRY_MISSING')
    const review = await reviewPackage(root, store, value, { 'native/chat.mjs': source, 'native/prepare.mjs': source })
    expect(review.addedPermissions).toContain('inference')
    await store.install(review.token)
    expect(new TextDecoder().decode(await store.asset(store.installed[value.id]!.current, 'native/chat.mjs'))).toBe(source)
  })
  it.each(['runtime', 'preparation'] as const)('requires reviewing each added supervised platform through %s', async (source) => {
    const { root, store } = await fixture()
    const value = manifest({ apiVersion: 4, permissions: { inference: true }, contributes: { inference: { runtimes: [{ id: 'chat', entry: 'native/chat.mjs', platforms: ['linux-x64'] }], capabilities: [{ id: 'chat', title: 'Chat', kind: 'chat.completion', runtime: 'chat' }] } } })
    const files = { 'native/chat.mjs': 'export const initialize = () => ({})', 'native/prepare.mjs': 'export const initialize = () => ({})' }
    await store.install((await reviewPackage(root, store, value, files)).token)
    value.version = '1.1.0'
    value.contributes.inference!.runtimes[0]!.platforms.push('windows-x64')
    const review = await reviewPackage(root, store, value, files)
    expect(review.addedPermissions).toEqual(['inference'])
    await store.install(review.token)
    await store.promote(value.id)
    value.version = '1.2.0'
    expect((await reviewPackage(root, store, value, files)).addedPermissions).toEqual([])
    if (source === 'runtime')
      value.contributes.inference!.runtimes[0]!.platforms.push('macos-arm64')
    else
      value.contributes.inference!.preparation = { entry: 'native/prepare.mjs', platforms: ['macos-arm64'] }
    const macReview = await reviewPackage(root, store, value, files)
    expect(macReview.addedPermissions).toEqual(['inference'])
    await store.install(macReview.token)
    await store.promote(value.id)
    value.version = '1.3.0'
    expect((await reviewPackage(root, store, value, files)).addedPermissions).toEqual([])
  })
  it('bounds state by UTF-8 bytes and requires permission for declared file views', () => {
    expect(extensionJsonSchema.safeParse('文'.repeat(90000)).success).toBe(false)
    expect(extensionManifestSchema.safeParse({ ...manifest(), permissions: { selectedResource: 'none', network: [] } }).success).toBe(false)
  })
  it.each(['../entry.js', '/entry.js', 'file:entry.js', 'a\\entry.js', 'a/../entry.js', 'con.js', '__host.js'])('rejects unsafe executable path %s', (entry) => {
    expect(extensionManifestSchema.safeParse({ ...manifest(), entry }).success).toBe(false)
  })
  it('rejects foreign contribution ownership, duplicate IDs, and unsupported API versions', () => {
    const value = manifest()
    expect(extensionManifestSchema.safeParse({ ...value, apiVersion: 6 }).success).toBe(false)
    expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, commands: [{ id: 'another.reader.open', title: 'Open' }] } }).success).toBe(false)
    expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, commands: [value.contributes.commands[0], value.contributes.commands[0]] } }).success).toBe(false)
  })
  it.each(['../escaped.js', 'C:/escaped.js', '__view.html'])('rejects archive traversal and reserved assets: %s', (name) => {
    expect(() => unpackExtension(zipSync({ [name]: strToU8('content') }))).toThrow(/EXTENSION_/)
  })
  it('rejects case collisions and malformed archives', () => {
    expect(() => unpackExtension(zipSync({ 'a.js': strToU8('a'), 'A.js': strToU8('b') }))).toThrow(/EXTENSION_/)
    expect(() => unpackExtension(new Uint8Array([1, 2, 3]))).toThrow(/EXTENSION_/)
  })
  it('pins reviewed bytes and stages updates without changing the running package', async () => {
    const { root, store } = await fixture()
    const first = await reviewPackage(root, store)
    await store.install(first.token)
    const before = store.installed['tests.reader']!.current
    const update = await reviewPackage(root, store, manifest({ version: '1.1.0', permissions: { selectedResource: 'read', network: ['https://example.com'] } }))
    expect(update.addedPermissions).toEqual(['network:https://example.com'])
    await store.install(update.token)
    expect(store.installed['tests.reader']!.current).toEqual(before)
    expect(store.installed['tests.reader']!.pending?.manifest.version).toBe('1.1.0')
    await store.promote('tests.reader')
    const reloaded = new ExtensionPackageStore(store.root, '0.7.3')
    await reloaded.load()
    expect(reloaded.installed['tests.reader']!.current.manifest.version).toBe('1.1.0')
    expect(reloaded.installed['tests.reader']!.pending).toBeNull()
    await expect(store.install(update.token)).rejects.toThrow('EXTENSION_REVIEW_EXPIRED')
  })
  it('reuses only a complete matching immutable revision', async () => {
    const { root, store } = await fixture()
    await store.install((await reviewPackage(root, store)).token)
    const pkg = store.installed['tests.reader']!.current
    await store.uninstall('tests.reader')
    await store.install((await reviewPackage(root, store)).token)
    expect(store.installed['tests.reader']!.current.revision).toBe(pkg.revision)
    await store.uninstall('tests.reader')
    await writeFile(join(store.packageRoot(pkg), 'unexpected.js'), 'unexpected')
    await expect(store.install((await reviewPackage(root, store)).token)).rejects.toThrow('EXTENSION_PACKAGE_CHANGED')
  })
  it('keeps the installed version after compilation failure or cancellation and validates compiled permissions', async () => {
    const { root, store } = await fixture()
    await store.install((await reviewPackage(root, store)).token)
    const installed = structuredClone(store.installed)
    const source = manifest({ version: '1.1.0', format: 'source', entry: 'extension.ts' })
    const failed = await reviewPackage(root, store, source, { 'extension.ts': 'export const value: = 2' })
    const fail = async () => {
      throw new Error('EXTENSION_SOURCE_COMPILE_FAILED')
    }
    await expect(store.prepare(failed.token, fail, new AbortController().signal, () => {})).rejects.toThrow('EXTENSION_SOURCE_COMPILE_FAILED')
    const valid = await reviewPackage(root, store, source, { 'extension.ts': 'export function activate() {}' })
    const controller = new AbortController()
    controller.abort(new Error('EXTENSION_INSTALL_CANCELLED'))
    await expect(store.prepare(valid.token, async files => files, controller.signal, () => {})).rejects.toThrow('EXTENSION_INSTALL_CANCELLED')
    const malicious = await reviewPackage(root, store, source, { 'extension.ts': 'export function activate() {}' })
    await expect(store.prepare(malicious.token, async (files, input) => {
      files.delete('extension.js')
      const compiled = await compileExtensionSource(files, input, () => {})
      const changed = JSON.parse(new TextDecoder().decode(compiled.get('extension.json')))
      changed.permissions.notifications = true
      compiled.set('extension.json', strToU8(JSON.stringify(changed)))
      return compiled
    }, new AbortController().signal, () => {})).rejects.toThrow('EXTENSION_COMPILE_OUTPUT_INVALID')
    expect(store.installed).toEqual(installed)
  })
  it('rejects development symlinks', async () => {
    const { root, store } = await fixture()
    await store.install((await reviewPackage(root, store)).token)
    const pkg = store.installed['tests.reader']!.current
    await symlink(join(store.packageRoot(pkg), 'extension.js'), join(store.packageRoot(pkg), 'linked.js'))
    await expect(readExtensionDirectory(store.packageRoot(pkg))).rejects.toThrow('EXTENSION_UNSAFE_PATH')
  })
  it('rejects missing, oversized and external icon assets without staging an update', async () => {
    const { root, store } = await fixture()
    const value = manifest({ icon: 'icon.svg' })
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'
    const review = await reviewPackage(root, store, value, { 'icon.svg': svg })
    await store.install(review.token)
    const next = { ...value, version: '1.1.0' }
    await expect(reviewPackage(root, store, next)).rejects.toThrow('EXTENSION_ICON_INVALID')
    await expect(reviewPackage(root, store, next, { 'icon.svg': 'x'.repeat(65537) })).rejects.toThrow('EXTENSION_ICON_INVALID')
    expect(extensionManifestSchema.safeParse({ ...value, icon: 'https://example.com/icon.svg' }).success).toBe(false)
    expect(store.installed[value.id]!.pending).toBeNull()
  })
  it('preserves corrupt indexes instead of silently resetting installed extensions', async () => {
    const { store } = await fixture()
    const path = join(store.root, 'installed.json')
    await writeFile(path, '{broken')
    await expect(new ExtensionPackageStore(store.root, '0.7.3').load()).rejects.toThrow('EXTENSION_REGISTRY_UNREADABLE')
    expect(await readFile(path, 'utf8')).toBe('{broken')
  })
  it('retains future plugin records and private data when other plugins change', async () => {
    const { root, store } = await fixture()
    const review = await reviewPackage(root, store)
    await store.install(review.token)
    await store.saveData('tests.future', { retained: 'private-value' }, 1)
    const path = join(store.root, 'installed.json')
    const index = JSON.parse(await readFile(path, 'utf8'))
    const future = structuredClone(index.installed[review.manifest.id])
    future.current.manifest = { ...future.current.manifest, id: 'tests.future', apiVersion: 6, engines: { lexora: '*' }, contributes: { futureCapability: {} } }
    index.installed['tests.future'] = future
    await writeFile(path, JSON.stringify(index))
    const candidate = new ExtensionPackageStore(store.root, store.appVersion)
    await candidate.load()
    expect(Object.keys(candidate.installed)).toEqual([review.manifest.id])
    expect(candidate.unavailable).toMatchObject([{ manifest: { id: 'tests.future' }, pending: false, incompatibility: { reason: 'api-unsupported' } }])
    await candidate.enable(review.manifest.id, false)
    expect(JSON.parse(await readFile(path, 'utf8')).installed['tests.future']).toEqual(future)
    expect(await candidate.data('tests.future')).toEqual({ version: 1, value: { retained: 'private-value' } })
  })
  it('keeps the current plugin usable and preserves unsupported pending updates', async () => {
    const { root, store } = await fixture()
    const review = await reviewPackage(root, store)
    await store.install(review.token)
    const path = join(store.root, 'installed.json')
    const index = JSON.parse(await readFile(path, 'utf8'))
    const record = index.installed[review.manifest.id]
    const pending = { ...structuredClone(record.current), manifest: { ...record.current.manifest, apiVersion: 6, version: '2.0.0', engines: { lexora: '*' }, contributes: { futureCapability: {} } } }
    record.pending = pending
    await writeFile(path, JSON.stringify(index))
    const candidate = new ExtensionPackageStore(store.root, store.appVersion)
    await candidate.load()
    expect(candidate.installed[review.manifest.id]).toMatchObject({ current: { manifest: { version: '1.0.0' } }, pending: null })
    expect(candidate.unavailable).toMatchObject([{ pending: true, incompatibility: { reason: 'api-unsupported' } }])
    await expect(candidate.promote(review.manifest.id)).rejects.toThrow('EXTENSION_INCOMPATIBLE')
    await candidate.enable(review.manifest.id, false)
    expect(JSON.parse(await readFile(path, 'utf8')).installed[review.manifest.id].pending).toEqual(pending)
    await candidate.uninstall(review.manifest.id)
    expect(candidate.unavailable).toEqual([])
  })
  it('reports app requirements before parsing future fields without installing', async () => {
    const { root, store } = await fixture()
    const value = { ...manifest(), engines: { lexora: '>=9.0.0' }, futureField: true }
    await expect(reviewPackage(root, store, value)).rejects.toMatchObject({ review: { manifest: { name: value.name }, incompatibility: { reason: 'app-too-old', currentVersion: store.appVersion, requiredVersion: '>=9.0.0' } } })
    expect(store.installed).toEqual({})
  })
  it('preserves private data and its previous snapshot; cancelled writes cannot advance the version', async () => {
    const { store } = await fixture()
    await store.saveData('tests.reader', { count: 1 }, 1)
    await store.saveData('tests.reader', { count: 2 }, 2)
    expect(JSON.parse(await readFile(join(store.root, 'data/tests.reader/state.previous.json'), 'utf8'))).toEqual({ version: 1, value: { count: 1 } })
    await expect(store.saveData('tests.reader', { count: 3 }, 3, () => {
      throw new Error('EXTENSION_HOST_STOPPED')
    })).rejects.toThrow('EXTENSION_HOST_STOPPED')
    await store.uninstall('tests.reader')
    expect(await store.data('tests.reader')).toEqual({ version: 2, value: { count: 2 } })
  })
  it('removes verified superseded revisions but keeps current, pending and unproven directories', async () => {
    const { root, store } = await fixture()
    const id = 'tests.reader'
    const parent = join(store.root, 'packages', id)
    await store.install((await reviewPackage(root, store)).token)
    const first = store.installed[id]!.current
    await store.install((await reviewPackage(root, store, manifest({ version: '2.0.0' }))).token)
    const superseded = store.installed[id]!.pending!
    await store.install((await reviewPackage(root, store, manifest({ version: '3.0.0' }))).token)
    const pending = store.installed[id]!.pending!
    const unknown = 'c'.repeat(64)
    await cp(store.packageRoot(first), join(parent, unknown), { recursive: true })
    const foreign = 'tests.other'
    await store.install((await reviewPackage(root, store, manifest({ id: foreign }))).token)
    const other = store.installed[foreign]!.current
    await cp(store.packageRoot(other), join(parent, other.revision), { recursive: true })

    expect(await store.pruneUnusedPackages()).toEqual([`${id}/${superseded.revision}`])
    expect((await readdir(parent)).sort()).toEqual([first.revision, pending.revision, unknown, other.revision].sort())
  })
  it.each(['extensions', 'packages', 'plugin', 'revision', 'inside'] as const)('preserves external package trees behind a %s link or junction', async (layer) => {
    const { root, store } = await fixture()
    const id = 'tests.reader'
    await store.install((await reviewPackage(root, store)).token)
    const original = store.packageRoot(store.installed[id]!.current)
    await store.install((await reviewPackage(root, store, manifest({ version: '2.0.0' }))).token)
    await store.promote(id)
    const external = join(root, 'outside')
    const link = { extensions: store.root, packages: join(store.root, 'packages'), plugin: join(store.root, 'packages', id), revision: original, inside: join(original, 'nested') }[layer]
    if (layer === 'inside') {
      await mkdir(external)
      await writeFile(join(external, 'keep.txt'), 'external')
    }
    else {
      await rename(link, external)
    }
    await symlink(external, link, 'junction')
    expect(await store.pruneUnusedPackages()).toEqual([])
    expect(JSON.parse(await readFile(join(original, 'extension.json'), 'utf8')).id).toBe(id)
    if (layer === 'inside')
      expect(await readFile(join(external, 'keep.txt'), 'utf8')).toBe('external')
  })
  it('sorts dependencies and rejects cycles, disabled dependencies, and mismatched ranges', () => {
    const a = manifest({ id: 'tests.alpha', dependencies: { 'tests.beta': '^1' } })
    const b = manifest({ id: 'tests.beta' })
    const record = (value: typeof a): InstalledExtension => ({ current: { manifest: value, revision: 'a'.repeat(64), hashes: {}, source: null }, enabled: true, pending: null, pendingFileOpeners: [], development: false })
    const installed = { 'tests.alpha': record(a), 'tests.beta': record(b) }
    expect(extensionActivationOrder(installed, a.id)).toEqual(['tests.beta', 'tests.alpha'])
    installed['tests.beta'].enabled = false
    expect(() => extensionActivationOrder(installed, a.id)).toThrow('EXTENSION_DEPENDENCY_UNAVAILABLE')
    installed['tests.beta'].enabled = true
    b.dependencies = { 'tests.alpha': '*' }
    expect(() => extensionActivationOrder(installed, a.id)).toThrow('EXTENSION_DEPENDENCY_CYCLE')
    b.dependencies = {}
    b.version = '2.0.0'
    expect(() => extensionActivationOrder(installed, a.id)).toThrow('EXTENSION_DEPENDENCY_VERSION')
  })
})

it('keeps API 1 window overlays subject to their permission', () => {
  const input = manifest({ apiVersion: 1, permissions: { windowEffects: true }, contributes: {
    views: [{ id: 'tests.reader.effect', title: 'Effect', entry: 'view.js', resource: 'none', location: 'window-overlay' }],
  } })
  expect(extensionManifestSchema.parse(input).contributes.views[0]?.location).toBe('window-overlay')
  expect(extensionManifestSchema.safeParse({ ...input, permissions: {} }).success).toBe(false)
})

it('keeps API 1 compatible and validates UI placements and permission upgrades in API 2', async () => {
  const { root, store } = await fixture()
  const old = manifest()
  await store.install((await reviewPackage(root, store, old)).token)
  const value = manifest({
    apiVersion: 2,
    version: '1.1.0',
    permissions: { windowEffects: true, controls: ['model.reasoning'] },
    contributes: {
      views: [{ id: 'tests.reader.ui', title: 'UI', entry: 'view.js', resource: 'none' }],
      navigation: { view: 'tests.reader.ui', title: 'Reader' },
      placements: [
        { id: 'tests.reader.top', view: 'tests.reader.ui', kind: 'view', location: 'workbench.top' },
        { id: 'tests.reader.effect', view: 'tests.reader.ui', kind: 'decoration', anchor: 'composer.input' },
        { id: 'tests.reader.reasoning', view: 'tests.reader.ui', kind: 'control', target: 'model.reasoning' },
        { id: 'tests.reader.scope', view: 'tests.reader.ui', kind: 'decoration', anchor: 'workbench.pane' },
      ],
    },
  })
  const review = await reviewPackage(root, store, value)
  expect(review.addedPermissions).toEqual(['windowEffects', 'controls:model.reasoning'])
  expect(review.manifest.contributes.placements[3]).toEqual({ id: 'tests.reader.scope', view: 'tests.reader.ui', kind: 'decoration', anchor: 'workbench.pane' })
  expect(extensionManifestSchema.safeParse({ ...value, apiVersion: 1 }).success).toBe(false)
  expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, placements: [], views: [{ ...value.contributes.views[0], location: 'window-overlay' }] } }).success).toBe(false)
  expect(extensionManifestSchema.safeParse({ ...value, permissions: { windowEffects: true } }).success).toBe(false)
  for (const placement of [value.contributes.placements[1], value.contributes.placements[3]])
    expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, placements: [placement] }, permissions: { controls: ['model.reasoning'] } }).success).toBe(false)
  for (const placement of [
    { ...value.contributes.placements[0], view: 'tests.reader.missing' },
    { ...value.contributes.placements[0], id: 'other.plugin.top' },
    { ...value.contributes.placements[0], location: 'arbitrary.selector' },
    { ...value.contributes.placements[0], height: 9000 },
    { ...value.contributes.placements[1], anchor: 'document.body' },
    { ...value.contributes.placements[2], target: 'permissions.approval' },
  ]) {
    expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, placements: [placement] } }).success).toBe(false)
  }
  expect(extensionManifestSchema.safeParse({ ...value, contributes: { ...value.contributes, views: [{ ...value.contributes.views[0], resource: 'selected-file' }] }, permissions: { ...value.permissions, selectedResource: 'read' } }).success).toBe(false)
})

it('validates each content target size and menu command ownership with API compatibility', () => {
  const content = (target: string, height: number) => ({ id: 'tests.reader.content', kind: 'slot', target, height, view: 'tests.reader.view' })
  const base = { schemaVersion: 1, id: 'tests.reader', name: 'Regions', version: '1.0.0', apiVersion: 3, engines: { lexora: '*' }, entry: 'extension.js', contributes: { commands: [{ id: 'tests.reader.run', title: 'Run' }], views: [{ id: 'tests.reader.view', title: 'View', entry: 'view.js', resource: 'none' }] } }
  const parse = (placement: unknown) => extensionManifestSchema.safeParse({ ...base, contributes: { ...base.contributes, placements: [placement] } })
  const slot = { id: 'tests.reader.content', kind: 'slot', target: 'composer.footer', view: 'tests.reader.view' }
  expect(parse(slot).success).toBe(true)
  expect(extensionManifestSchema.safeParse({ ...base, apiVersion: 2, contributes: { ...base.contributes, placements: [slot] } }).success).toBe(false)
  expect(parse({ ...slot, presentation: { position: 'absolute' } }).success).toBe(false)
  expect(parse(content('composer.footer', 64)).success).toBe(false)
  expect(parse(content('composer.accessory', 64)).success).toBe(true)
  expect(parse(content('task.welcome', 400)).success).toBe(true)
  expect(parse(content('workbench.pane.empty', 641)).success).toBe(false)
  expect(parse(content('arbitrary.selector', 64)).success).toBe(false)
  const withMenu = { ...base, contributes: { ...base.contributes, menus: [{ id: 'tests.reader.menu', command: 'tests.reader.run', target: 'message.actions' }] } }
  expect(extensionManifestSchema.safeParse(withMenu).success).toBe(true)
  expect(extensionManifestSchema.safeParse({ ...withMenu, apiVersion: 2 }).success).toBe(false)
  expect(extensionManifestSchema.safeParse({ ...withMenu, contributes: { ...withMenu.contributes, commands: [] } }).success).toBe(false)
  expect(extensionManifestSchema.safeParse({ ...base, apiVersion: 2, permissions: { selectedContent: true } }).success).toBe(false)
  const previous = manifest()
  const next = manifest({ apiVersion: 3, permissions: { selectedResource: 'read', selectedContent: true } })
  expect(addedExtensionPermissions(previous.permissions, next.permissions)).toEqual(['selectedContent'])
})
