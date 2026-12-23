import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { WorkspaceRuntimeCache, WorkspaceRuntimeTarget } from '../../../../shared/releases/workspaceRuntime'
import type { DesktopRuntimeHost } from '../DesktopRuntimeHost'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import buddyVersion from '../../../../buddy.version.json'
import { resolveWorkspaceRuntimeDownload } from '../../../../platform/linuxWorkspace/workspaceRuntimeDownload'
import { RELEASES_API, REPOSITORY_URL } from '../../../../shared/releases/repository'
import { workspaceRuntimeArtifactName, workspaceRuntimeChecksumDirectory } from '../../../../shared/releases/workspaceRuntime'
import { DESKTOP_IPC_CHANNELS as channels } from '../../../shared/desktopApi'
import { SpaceDirectorySelectionLedger } from '../../spaceDirectorySelections'
import { registerWorkspaceRuntimeIpc } from '../registerWorkspaceRuntimeIpc'
import { registerWslWorkspaceIpc } from '../registerWslWorkspaceIpc'

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
const host = vi.hoisted(() => ({ root: '', handlers: new Map<string, Handler>(), open: vi.fn(), list: vi.fn(), prepare: vi.fn() }))
vi.mock('electron', () => ({
  app: { getAppPath: () => host.root, isPackaged: true },
  ipcMain: {
    handle: (channel: string, handler: Handler) => host.handlers.set(channel, handler),
    removeHandler: (channel: string) => host.handlers.delete(channel),
  },
  dialog: { showOpenDialog: host.open },
}))
vi.mock('../../../../platform/linuxWorkspace/workspaceRuntime', () => ({ listWslDistributions: host.list, prepareReleasedWslRuntime: host.prepare }))

vi.mock('../../../../workspace-runtime.json', () => ({ default: [] }))

const { workspaceRuntimeVersion: version } = buddyVersion
const distribution = { id: 'a162a836-d6ac-4fde-b821-10576303020a', name: 'Test Linux' }
const x64 = 'linux-x64'
const arm = 'linux-arm64'

function artifact(target: WorkspaceRuntimeTarget) {
  const name = workspaceRuntimeArtifactName(version, target)
  const bytes = `fixture-${target}`
  const digest = createHash('sha256').update(bytes).digest('hex')
  const url = `${REPOSITORY_URL}/releases/download/v${version}/${name}`
  return { name, bytes, digest, url }
}

async function fixture() {
  const home = await createTemporaryDirectory('lexora-workspace-cache-')
  host.root = home
  const directory = join(home, 'cache', 'workspace-runtime')
  const checksumDirectory = join(home, workspaceRuntimeChecksumDirectory)
  const frame = {}
  const progress: { id: string, percent: number }[] = []
  const sender = {
    mainFrame: frame,
    isDestroyed: () => false,
    send: (channel: string, update: { id: string, percent: number }) => {
      if (channel === channels.workspaceRuntimeProgress)
        progress.push(update)
    },
  }
  const window = { webContents: sender } as unknown as BrowserWindow
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent
  const get = vi.fn(async (url: string) => {
    const artifacts = [artifact(x64), artifact(arm)]
    if (url === `${RELEASES_API}/tags/v${version}`) {
      return Response.json({
        draft: false,
        prerelease: version.includes('-beta.'),
        tag_name: `v${version}`,
        html_url: `${REPOSITORY_URL}/releases/tag/v${version}`,
        assets: artifacts.map(asset => ({ name: asset.name, state: 'uploaded', size: asset.bytes.length, digest: `sha256:${asset.digest}`, browser_download_url: asset.url })),
      })
    }
    const asset = artifacts.find(item => item.url === url)
    if (!asset)
      throw new Error('Unexpected request')
    return new Response(asset.bytes)
  })
  const runtime = { network: { get } } as unknown as DesktopRuntimeHost
  const dispose = registerWorkspaceRuntimeIpc(runtime, home, () => window)
  const disposeWsl = registerWslWorkspaceIpc(runtime, home, () => window, new SpaceDirectorySelectionLedger())
  onTestFinished(() => {
    dispose()
    disposeWsl()
  })
  const inspect = () => host.handlers.get(channels.workspaceRuntimeInspect)!(event) as Promise<WorkspaceRuntimeCache>
  const manage = (input: unknown, id?: string) => host.handlers.get(channels.workspaceRuntimeManage)!(event, input, id)
  const list = () => host.handlers.get(channels.wslListDistributions)!(event)
  const prepare = () => host.handlers.get(channels.wslPrepare)!(event, distribution.id)
  return { event, home, directory, checksumDirectory, inspect, manage, prepare, list, get, progress }
}

describe('shared workspace runtime cache IPC', () => {
  it('inspects without network, target startup or writes and restricts imports and clears to validated requests', async () => {
    const { home, event, inspect, manage, list, get } = await fixture()
    host.list.mockResolvedValueOnce([distribution])
    expect(await list()).toEqual([distribution])
    expect(await inspect()).toMatchObject({ version, entries: [{ target: x64, status: 'missing' }, { target: arm, status: 'missing' }] })
    const handler = host.handlers.get(channels.workspaceRuntimeManage)!
    await expect(handler({ ...event, senderFrame: {} } as IpcMainInvokeEvent, { type: 'download', target: arm })).rejects.toThrow('Untrusted')
    await expect(manage({ type: 'clear', target: arm, archiveDigest: '../source' })).rejects.toThrow()
    await expect(manage({ type: 'import', target: x64, archive: 'file' })).rejects.toThrow()
    await expect(manage({ type: 'download', target: 'linux-unknown' })).rejects.toThrow()
    host.open.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    expect(await manage({ type: 'import', target: arm })).toEqual({ status: 'canceled' })
    expect(await readdir(home)).toEqual([])
    expect(get).not.toHaveBeenCalled()
    expect(host.prepare).not.toHaveBeenCalled()
  })

  it('verifies both architectures, detects same-size corruption and clears only the confirmed local archive', async () => {
    const { home, directory, checksumDirectory, get, inspect, manage, progress } = await fixture()
    const { name, digest, bytes } = artifact(x64)
    const source = join(home, 'offline.tar.gz')
    await mkdir(checksumDirectory, { recursive: true })
    await writeFile(join(checksumDirectory, `${name}.sha256`), `${digest}  ${name}\n`)
    await writeFile(source, bytes)
    host.open.mockResolvedValue({ canceled: false, filePaths: [source] })
    expect(await manage({ type: 'import', target: x64 })).toEqual({ status: 'done' })
    const options = { directory, checksumDirectory, version, target: x64, signal: AbortSignal.timeout(5_000), get } as const
    const cached = await (await resolveWorkspaceRuntimeDownload(options)).getArchive()
    expect(await readFile(cached, 'utf8')).toBe(bytes)
    expect(get).not.toHaveBeenCalled()
    expect(await manage({ type: 'import', target: arm })).toEqual({ status: 'failed', reason: 'localPackage' })
    const id = crypto.randomUUID()
    expect(await manage({ type: 'download', target: arm }, id)).toEqual({ status: 'done' })
    expect(progress).toEqual([{ id, percent: 0 }, { id, percent: 99 }])
    expect((await inspect()).entries).toMatchObject([
      { target: x64, status: 'verified', verification: 'bundled', bytes: bytes.length, archiveDigest: digest },
      { target: arm, status: 'verified', verification: 'release', archiveDigest: artifact(arm).digest },
    ])
    const clear = { type: 'clear', target: x64, archiveDigest: digest }
    expect(await manage({ ...clear, archiveDigest: artifact(arm).digest })).toMatchObject({ status: 'failed' })
    await writeFile(cached, 'x'.repeat(bytes.length))
    expect((await inspect()).entries[0]?.status).toBe('invalid')
    expect(await manage(clear)).toEqual({ status: 'done' })
    expect((await inspect()).entries.map(entry => entry.status)).toEqual(['missing', 'verified'])
    expect(await readFile(source, 'utf8')).toBe(bytes)
    expect(await readdir(directory)).toContain(`${name}.json`)
    expect(await readFile(join(directory, `${artifact(arm).digest}.tar.gz`), 'utf8')).toBe(artifact(arm).bytes)
  })

  it('shows previous archives in version order without counting them as ready or deleting other releases', async () => {
    const { directory, inspect, manage } = await fixture()
    await mkdir(directory, { recursive: true })
    async function seed(version: string, present = true) {
      const name = workspaceRuntimeArtifactName(version, x64)
      const sha256 = createHash('sha256').update(name).digest('hex')
      const url = `${REPOSITORY_URL}/releases/download/v${version}/${name}`
      await writeFile(join(directory, `${name}.json`), JSON.stringify({ version, name, sha256, url, size: name.length }))
      if (present)
        await writeFile(join(directory, `${sha256}.tar.gz`), name)
      return sha256
    }
    await seed('0.1.0-beta.2')
    const old = await seed('0.1.0-beta.10')
    await seed('0.1.0', false)
    const future = await seed('999.0.0')
    const snapshot = await inspect()
    expect(snapshot.entries[0]?.status).toBe('missing')
    expect(snapshot.previous?.map(entry => entry.version)).toEqual(['0.1.0-beta.10', '0.1.0-beta.2'])
    expect(await manage({ type: 'download', target: x64 })).toEqual({ status: 'done' })
    const clear = { type: 'clear', target: x64, version: '0.1.0-beta.10', archiveDigest: old }
    expect(await manage({ ...clear, archiveDigest: artifact(x64).digest })).toMatchObject({ status: 'failed' })
    expect(await manage({ ...clear, version: '999.0.0', archiveDigest: future })).toMatchObject({ status: 'failed' })
    expect(await manage(clear)).toEqual({ status: 'done' })
    const after = await inspect()
    expect(after.entries[0]?.status).toBe('verified')
    expect(after.previous?.map(entry => entry.version)).toEqual(['0.1.0-beta.2'])
  })

  it('rejects a cache directory redirected to another location before deletion', async () => {
    const { home, directory, manage } = await fixture()
    expect(await manage({ type: 'download', target: arm })).toEqual({ status: 'done' })
    const redirected = join(home, 'redirected')
    await rename(directory, redirected)
    await symlink(redirected, directory, 'junction')
    const { digest, bytes } = artifact(arm)
    expect(await manage({ type: 'clear', target: arm, archiveDigest: digest })).toMatchObject({ status: 'failed' })
    expect(await readFile(join(redirected, `${digest}.tar.gz`), 'utf8')).toBe(bytes)
  })
})

it('reports preparation only after target verification and discards it on failure or re-registration', async () => {
  const { list, prepare } = await fixture()
  host.list.mockResolvedValue([distribution])
  const release = { target: x64, version, sha256: artifact(x64).digest }
  host.prepare.mockResolvedValue({ release, distribution, uid: 1000 })
  expect(await prepare()).toMatchObject({ status: 'ready' })
  expect(await list()).toEqual([{ ...distribution, prepared: { target: x64, version } }])
  host.prepare.mockRejectedValueOnce(new Error('WSL_RUNTIME_TIMEOUT'))
  expect(await prepare()).toEqual({ status: 'failed', reason: 'timeout' })
  expect(await list()).toEqual([distribution])
  await prepare()
  host.list.mockResolvedValueOnce([])
  expect(await list()).toEqual([])
  expect(await list()).toEqual([distribution])
})
