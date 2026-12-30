import type { ExtensionServicePorts } from '../ExtensionService'
import { existsSync } from 'node:fs'
import { realpath, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import process from 'node:process'
import { deferred } from '@buddy-tests/deferred'
import { expect, it, onTestFinished, vi } from 'vitest'
import { extensionManagementSchema } from '../../../shared/extensions/extensionApi'
import { detectProgramExecutable } from '../extensionProgram'
import { ExtensionService } from '../ExtensionService'
import { createStore, manifest, reviewPackage } from './fixtures'

const id = 'tests.reader'
const git = process.platform === 'win32' ? 'git.exe' : 'git'

async function fixture(pick?: ExtensionServicePorts['selectShellExecutable']) {
  const { root, store } = await createStore()
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const view = `${id}.tools`
  const definition = manifest({
    apiVersion: 5,
    permissions: { programs: ['git', 'other', 'rg'], remotePrograms: ['git'] },
    contributes: {
      views: [{ id: view, entry: 'view.js', resource: 'none', title: 'Tools' }],
      launchers: [{ id: `${id}.show`, view, target: 'files.sidebar', title: 'Show' }],
      settings: {
        modules: [{ id: `${id}.module`, title: 'Reader' }],
        groups: [{ id: `${id}.paths`, module: `${id}.module`, title: 'Paths' }],
        items: ['git', 'other'].map(program => ({ id: `${id}.${program}`, group: `${id}.paths`, key: `${program}Path`, type: 'string', program, title: program, default: '' })),
      },
    },
  })
  await store.install((await reviewPackage(root, store, definition)).token)
  const unexpected = () => {
    throw new Error('No plugin, workspace or network access expected')
  }
  const service = new ExtensionService(store, { createView: unexpected, createHost: unexpected, workbench: unexpected, get: unexpected, readText: unexpected, workspaceProgram: unexpected, selectShellExecutable: pick })
  onTestFinished(() => service.dispose())
  return { root: await realpath(root), service, store }
}

it('accepts only a program name and owner, and requires an active declared executable field', async () => {
  const request = { action: 'detectProgramExecutable', id, program: 'git' }
  expect(extensionManagementSchema.parse(request)).toEqual(request)
  for (const extra of [{ program: '../git' }, { path: '/tmp/git' }, { args: ['--version'] }, { command: 'git' }, { remote: true }])
    expect(extensionManagementSchema.safeParse({ ...request, ...extra }).success).toBe(false)
  const { service } = await fixture()
  for (const name of ['undeclared', 'rg'])
    await expect(service.detectProgramExecutable(id, name)).rejects.toThrow('EXTENSION_PERMISSION_DENIED')
  await service.enable(id, false)
  await expect(service.detectProgramExecutable(id, 'git')).rejects.toThrow('EXTENSION_DEPENDENCY_UNAVAILABLE')
})

it('reports paths without executing arbitrary programs or a fake Git and never falls back from a saved invalid path', async () => {
  let selected = ''
  const { root, service, store } = await fixture(async () => selected)
  const marker = join(root, 'executed')
  const gitPath = join(root, git)
  const other = join(root, process.platform === 'win32' ? 'other.exe' : 'other')
  for (const file of [gitPath, other])
    await writeFile(file, `#!/bin/sh\necho launched > "${marker}"\necho 'git version 8.0'\n`, { mode: 0o755 })
  vi.stubEnv('PATH', ['', '.', '../bin', root].join(delimiter))
  await expect(service.detectProgramExecutable(id, 'git')).resolves.toEqual({ path: gitPath })
  await expect(service.detectProgramExecutable(id, 'other')).resolves.toEqual({ path: other })
  selected = other
  await expect(service.selectProgramExecutable(id, 'git')).rejects.toThrow('EXTENSION_INVALID_ARGUMENT')
  selected = gitPath
  await expect(service.selectProgramExecutable(id, 'git')).resolves.toBe(gitPath)
  await service.configure(id, { gitPath })
  await expect(service.detectProgramExecutable(id, 'git')).resolves.toEqual({ path: gitPath })
  expect(existsSync(marker)).toBe(false)
  for (const missing of [join(root, 'missing', git), other, `./${git}`, `\\\\server\\share\\${git}`]) {
    await service.configure(id, { gitPath: missing })
    await expect(service.detectProgramExecutable(id, 'git')).resolves.toBeNull()
  }
  await store.saveConfiguration(id, { gitPath: false })
  await expect(service.detectProgramExecutable(id, 'git')).rejects.toThrow('EXTENSION_CONFIGURATION_INVALID')
})

it('rejects late selections after a configuration change', async () => {
  const opened = deferred<void>()
  const dialog = deferred<string>()
  const { service } = await fixture(() => {
    opened.resolve()
    return dialog.promise
  })
  const pending = service.selectProgramExecutable(id, 'git')
  await opened.promise
  await service.configure(id, { gitPath: 'replacement' })
  dialog.resolve('/old/git')
  await expect(pending).rejects.toThrow('EXTENSION_CONFIGURATION_UPDATE_STALE')
  expect((await service.configuration(id)).gitPath).toBe('replacement')
})

it.runIf(process.platform === 'linux' && existsSync('/usr/bin/git'))('reads a system Git version only from its local installation', async () => {
  vi.stubEnv('PATH', '/usr/bin')
  const result = await detectProgramExecutable('git', '')
  expect(result).toEqual({ path: '/usr/bin/git', version: expect.stringMatching(/^\d+\.\d+/) })
  vi.stubEnv('PATH', '.')
  await expect(detectProgramExecutable('git', '')).resolves.toBeNull()
  await expect(detectProgramExecutable('git', '/usr/bin/git')).resolves.toEqual(result)
})
