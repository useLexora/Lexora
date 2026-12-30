import type { BrowserWindow } from 'electron'
import type { PreparedWslRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import type { WslDistribution, WslPreparationResult } from '../../../shared/releases/workspaceRuntime'
import type { WslBrowseResult, WslConnectionError } from '../../../shared/spaces/linuxWorkspace'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { inspectWslDirectory, listWslDistributions, prepareReleasedWslRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { workspaceRuntimeChecksumDirectory } from '../../../shared/releases/workspaceRuntime'
import { checkRegisteredWorkspaceRpc, linuxChildPath, wslWorkspaceSchema } from '../../../shared/spaces/linuxWorkspace'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { selectPaths } from '../local-chat/nativeSelection'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'

const browseInput = z.object({
  distributionId: z.uuid(),
  path: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  expected: wslWorkspaceSchema.optional(),
}).strict()

export function registerWslWorkspaceIpc(runtime: DesktopRuntimeHost, home: string, getWindow: () => BrowserWindow | null, selections: SpaceDirectorySelectionLedger): () => void {
  const shutdown = new AbortController()
  const pending = new Map<string, {
    ready: Promise<PreparedWslRuntime>
    replaceWith: (next: Promise<PreparedWslRuntime>) => void
  }>()
  const prepared = new Map<string, PreparedWslRuntime>()
  const visibleFolders = new SpaceDirectorySelectionLedger()
  const channels = DESKTOP_IPC_CHANNELS
  async function prepare(id: string, archive?: string) {
    const existing = pending.get(id)
    if (existing && !archive)
      return existing.ready
    const controller = new AbortController()
    let replacement: Promise<PreparedWslRuntime> | undefined
    const result = prepareReleasedWslRuntime({
      distributionId: id,
      version: buddyVersion.version,
      bootstrap,
      localPackage: archive ? { archive, checksumDirectory: join(app.getAppPath(), workspaceRuntimeChecksumDirectory) } : undefined,
      developmentDirectory: app.isPackaged ? undefined : join(app.getAppPath(), workspaceRuntimeChecksumDirectory),
      directory: join(home, 'cache', 'workspace-runtime'),
      get: runtime.network.get,
      settings: runtime.config?.downloads,
      signal: AbortSignal.any([shutdown.signal, controller.signal]),
    }).catch((error) => {
      if (replacement)
        return replacement
      prepared.delete(id)
      throw error
    }).then((value) => {
      prepared.set(id, value)
      return value
    }).finally(() => {
      if (pending.get(id)?.ready === result)
        pending.delete(id)
    })
    pending.set(id, { ready: result, replaceWith(next) {
      replacement = next
      controller.abort()
    } })
    existing?.replaceWith(result)
    return result
  }
  ipcMain.handle(channels.wslListDistributions, async (event): Promise<WslDistribution[]> => {
    assertTrustedSender(event, getWindow())
    const registrations = await listWslDistributions(shutdown.signal)
    for (const [id, runtime] of prepared) {
      if (!registrations.some(item => item.id === id && item.name === runtime.distribution.name))
        prepared.delete(id)
    }
    return registrations.map((distribution) => {
      const release = prepared.get(distribution.id)?.release
      return release ? { ...distribution, prepared: { version: release.version, target: release.target } } : distribution
    })
  })
  async function preparationResult(id: string, archive?: string): Promise<WslPreparationResult> {
    try {
      const { release } = await prepare(id, archive)
      return { status: 'ready', version: release.version, target: release.target }
    }
    catch (error) {
      const reason = workspaceFailure(error)
      return { status: 'failed', reason: reason === 'identity' || reason === 'replaced' || reason === 'directory' ? 'distribution' : reason }
    }
  }
  ipcMain.handle(channels.wslPrepare, async (event, input: unknown, source?: unknown) => {
    const window = getWindow()
    assertTrustedSender(event, window)
    const id = z.uuid().parse(input)
    if (source === undefined)
      return preparationResult(id)
    z.literal('file').parse(source)
    const [archive] = await selectPaths(window, { properties: ['openFile'], filters: [{ name: 'Lexora Workspace Runtime', extensions: ['tar.gz'] }] })
    return archive ? preparationResult(id, archive) : { status: 'canceled' }
  })
  ipcMain.handle(channels.wslConfirmFolders, (event, input: unknown) => {
    assertTrustedSender(event, getWindow())
    const { workspace, roots } = z.object({ workspace: wslWorkspaceSchema, roots: z.array(z.string().min(1).max(4096)).max(32) }).strict().parse(input)
    if (!roots.every(root => visibleFolders.includes(root, workspace)))
      return false
    for (const root of roots)
      selections.issue(root, workspace)
    return true
  })
  ipcMain.handle(channels.wslCheckBinding, async (event, input: unknown): Promise<WslConnectionError | null> => {
    assertTrustedSender(event, getWindow())
    const { expected, path } = z.object({ expected: wslWorkspaceSchema, path: z.string().min(1).max(4096) }).strict().parse(input)
    const id = expected.distributionId
    try {
      const checked = await runtime.service.request(checkRegisteredWorkspaceRpc.method, { expected, path }, { signal: shutdown.signal })
      if (checkRegisteredWorkspaceRpc.response.parse(checked))
        return null
      const page = await inspectWslDirectory({ id, name: expected.distributionName }, expected.uid, path, null, bootstrap, shutdown.signal)
      if (page.workspace.user !== expected.user || page.workspace.home !== expected.home)
        return 'identity'
      return page.path === path && !isPrivateLinuxPath(page.workspace, path) ? null : 'directory'
    }
    catch (error) {
      prepared.delete(id)
      const reason = workspaceFailure(error)
      if (reason === 'distribution') {
        const current = await listWslDistributions(shutdown.signal).catch(() => [])
        if (current.some(item => item.name === expected.distributionName && item.id !== id))
          return 'replaced'
      }
      return reason
    }
  })
  ipcMain.handle(channels.wslBrowse, async (event, input: unknown): Promise<WslBrowseResult> => {
    assertTrustedSender(event, getWindow())
    const { distributionId, path = '', offset = 0, expected } = browseInput.parse(input)
    if (expected && expected.distributionId !== distributionId)
      return { status: 'failed', reason: 'identity' }
    try {
      const target = prepared.get(distributionId) ?? await prepare(distributionId)
      if (expected && expected.uid !== target.uid)
        return { status: 'failed', reason: 'identity' }
      const page = await inspectWslDirectory(target.distribution, target.uid, path, offset, bootstrap, shutdown.signal)
      if (isPrivateLinuxPath(page.workspace, page.path))
        return { status: 'failed', reason: 'directory' }
      page.directories = page.directories.filter(name => !isPrivateLinuxPath(page.workspace, linuxChildPath(page.path, name)))
      for (const root of [page.path, ...page.directories.map(name => linuxChildPath(page.path, name))])
        visibleFolders.issue(root, page.workspace)
      return { status: 'ready', page }
    }
    catch (error) {
      const reason = workspaceFailure(error)
      if (reason !== 'directory')
        prepared.delete(distributionId)
      if (expected && reason === 'distribution') {
        const registrations = await listWslDistributions(shutdown.signal).catch(() => [])
        if (registrations.some(item => item.id !== distributionId && item.name === expected.distributionName))
          return { status: 'failed', reason: 'replaced' }
      }
      return { status: 'failed', reason }
    }
  })
  return () => {
    shutdown.abort()
    for (const channel of [channels.wslListDistributions, channels.wslPrepare, channels.wslBrowse, channels.wslCheckBinding, channels.wslConfirmFolders])
      ipcMain.removeHandler(channel)
  }
}
