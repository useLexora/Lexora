import type { RuntimeAccessRequest } from '../../../../shared/spaces/workspaceRuntimeAccess'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it, onTestFinished, vi } from 'vitest'
import { version as recommended } from '../../../../buddy.version.json'
import { inspectLinuxInstallation, prepareReleasedLinuxRuntime } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { BuddyServiceError } from '../../rpc/runtimeRequest'
import { LinuxWorkspaceRuntime } from '../LinuxWorkspaceRuntime'
import { accessWorkspaceRuntime } from '../workspaceRuntimeAccess'

vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({
  inspectLinuxInstallation: vi.fn(),
  prepareReleasedLinuxRuntime: vi.fn(),
}))

const workspace = { distributionId: crypto.randomUUID(), distributionName: 'Linux', uid: 1000, user: 'demo', home: '/home/demo' }
const binding = { spaceId: crypto.randomUUID(), directoryId: crypto.randomUUID(), revision: 1 }
const target = 'linux-x64'

async function fixture() {
  const runtime = new LinuxWorkspaceRuntime(join(await createTemporaryDirectory('lexora-runtime-'), 'buddy'), crypto.randomUUID())
  onTestFinished(() => runtime.dispose())
  const state = { installed: false, authorized: true, corrupt: false, writes: 0 }
  const validate = () => {
    if (!state.authorized)
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  }
  const files = { runtimeBinding: async () => ({ workspace, validate, detach: () => {} }) }
  vi.mocked(inspectLinuxInstallation).mockImplementation(async () => ({ target, status: state.installed ? 'present' : 'install', candidates: [] }))
  vi.mocked(prepareReleasedLinuxRuntime).mockImplementation(async ({ confirmInstall, version }) => {
    if (!state.installed || state.corrupt) {
      await confirmInstall?.(target, 100, version)
      state.writes++
      state.installed = true
      state.corrupt = false
    }
    return { distribution: { id: workspace.distributionId, name: workspace.distributionName }, uid: workspace.uid, release: { version, target, sha256: 'a'.repeat(64) } }
  })
  return { state, runtime, check: (install?: 'linux-x64' | 'linux-arm64', feature?: RuntimeAccessRequest['feature']) => accessWorkspaceRuntime(files, runtime, { ...binding, install, feature }) }
}

it('only installs after confirmation for the observed architecture and rechecks previously connected targets', async () => {
  const { state, check } = await fixture()
  expect(await check()).toEqual({ status: 'install', target })
  expect(await check('linux-arm64')).toEqual({ status: 'failed', reason: 'identity' })
  expect(state.writes).toBe(0)
  expect(await check(target)).toEqual({ status: 'ready' })
  state.corrupt = true
  expect(await check()).toEqual({ status: 'repair', target })
  expect(state.writes).toBe(1)
  expect(await check(target)).toEqual({ status: 'ready' })
  expect(state.writes).toBe(2)
  expect(state.corrupt).toBe(false)
})

it('keeps the detected architecture available for offline import without authorizing a repair', async () => {
  const { state, check } = await fixture()
  state.installed = true
  vi.mocked(prepareReleasedLinuxRuntime).mockRejectedValueOnce(new Error('WSL_LOCAL_VERIFICATION_UNAVAILABLE'))
  expect(await check()).toEqual({ status: 'failed', reason: 'verification', target })
  state.corrupt = true
  expect(await check()).toEqual({ status: 'repair', target })
  expect(state.writes).toBe(0)
})

it.each(['search', 'programs'] as const)('only requires an update for the missing %s extension and preserves the old runtime on failure', async (feature) => {
  const { check, state, runtime } = await fixture()
  const updating = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const old = { version: '0.27.0', target, sha256: 'b'.repeat(64) } as const
  vi.mocked(inspectLinuxInstallation).mockResolvedValue({ target, status: 'update', candidates: [old] })
  vi.mocked(prepareReleasedLinuxRuntime).mockImplementation(async ({ version, mode, confirmInstall }) => {
    const requireRecommended = mode === 'recommended'
    if (requireRecommended) {
      await confirmInstall?.(target, 100, version)
      if (state.writes++ === 0) {
        updating.resolve()
        await finish.promise
        throw new Error('WSL_RUNTIME_STORAGE')
      }
    }
    return {
      distribution: { id: workspace.distributionId, name: workspace.distributionName },
      uid: workspace.uid,
      release: requireRecommended ? { target, version, sha256: 'a'.repeat(64) } : old,
      extensions: new Set(requireRecommended ? [feature] : []),
    }
  })
  const ready = { status: 'ready', optionalUpdate: { version: old.version, recommended, target } }
  expect(await check()).toEqual(ready)
  expect(await check(undefined, feature)).toEqual({ status: 'update', target, feature })
  expect(state.writes).toBe(0)
  const failed = check(target, feature)
  await updating.promise
  const existing = runtime.prepare(workspace)
  try {
    expect((await existing).release).toEqual(old)
  }
  finally {
    finish.resolve()
  }
  expect(await failed).toMatchObject({ status: 'failed', reason: 'storage' })
  expect(await check()).toEqual(ready)
  expect(await check(target, feature)).toEqual({ status: 'ready' })
})

it('reports a recommended runtime without programs as unsupported, not as a reason to reinstall', async () => {
  const { check, state } = await fixture()
  state.installed = true
  expect(await check(undefined, 'programs')).toEqual({ status: 'failed', reason: 'unsupported' })
  expect(state.writes).toBe(0)
})

it('requests an update without starting an ineligible installation', async () => {
  const { check } = await fixture()
  vi.mocked(inspectLinuxInstallation).mockResolvedValue({ target, status: 'update', candidates: [] })
  vi.mocked(prepareReleasedLinuxRuntime).mockRejectedValue(new Error('Unexpected execution'))
  expect(await check()).toEqual({ status: 'update', target })
})

it('stops before transfer when the directory grant is revoked during preparation', async () => {
  const { state, check } = await fixture()
  vi.mocked(prepareReleasedLinuxRuntime).mockImplementationOnce(async ({ confirmInstall }) => {
    state.authorized = false
    await confirmInstall?.(target, 100, recommended)
    throw new Error('Unexpected transfer')
  })
  expect(await check(target)).toEqual({ status: 'failed', reason: 'directory' })
})
