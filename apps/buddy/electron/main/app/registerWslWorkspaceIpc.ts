import type { BrowserWindow } from 'electron'
import type { PreparedWslRuntime } from '../../../platform/wsl/workspaceRuntime'
import type { WslPreparationResult } from '../../../shared/releases/workspaceRuntime'
import type { WslBrowseResult, WslConnectionError } from '../../../shared/spaces/wslWorkspace'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import { join } from 'node:path'
import { ipcMain } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import { DownloadRouteError } from '../../../platform/network/downloadBytes'
import bootstrap from '../../../platform/wsl/workspace-runtime.sh?raw'
import { isPrivateWslPath } from '../../../platform/wsl/workspaceDirectories'
import { inspectWslDirectory, listWslDistributions, prepareReleasedWslRuntime } from '../../../platform/wsl/workspaceRuntime'
import { wslChildPath, wslWorkspaceSchema } from '../../../shared/spaces/wslWorkspace'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'

const browseInput = z.object({
  distributionId: z.uuid(),
  path: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  expected: wslWorkspaceSchema.optional(),
}).strict()

function failure(error: unknown): WslConnectionError {
  if (error instanceof DownloadRouteError)
    return 'download'
  const reasons: Record<string, WslConnectionError> = {
    WSL_RELEASE_ASSET_UNAVAILABLE: 'release',
    WSL_HOST_CACHE_STORAGE: 'hostStorage',
    WSL_RUNTIME_EXECUTION: 'execution',
    WSL_RUNTIME_STORAGE: 'storage',
    WSL_RUNTIME_TIMEOUT: 'timeout',
    WSL_WORKSPACE_USER_CHANGED: 'identity',
    WSL_WORKSPACE_DIRECTORY_UNAVAILABLE: 'directory',
  }
  return error instanceof Error ? reasons[error.message] ?? 'distribution' : 'distribution'
}

export function registerWslWorkspaceIpc(runtime: DesktopRuntimeHost, home: string, getWindow: () => BrowserWindow | null, selections: SpaceDirectorySelectionLedger): () => void {
  const shutdown = new AbortController()
  const pending = new Map<string, Promise<PreparedWslRuntime>>()
  const prepared = new Map<string, PreparedWslRuntime>()
  const visibleFolders = new SpaceDirectorySelectionLedger()
  const channels = DESKTOP_IPC_CHANNELS
  async function prepare(id: string) {
    const existing = pending.get(id)
    if (existing)
      return existing
    const result = prepareReleasedWslRuntime({
      distributionId: id,
      version: buddyVersion.version,
      bootstrap,
      directory: join(home, 'cache', 'workspace-runtime'),
      get: runtime.network.get,
      settings: runtime.config?.downloads,
      signal: shutdown.signal,
    }).then((value) => {
      prepared.set(id, value)
      return value
    }).finally(() => pending.delete(id))
    pending.set(id, result)
    return result
  }
  ipcMain.handle(channels.wslListDistributions, (event) => {
    assertTrustedSender(event, getWindow())
    return listWslDistributions(shutdown.signal)
  })
  ipcMain.handle(channels.wslPrepare, async (event, input: unknown): Promise<WslPreparationResult> => {
    assertTrustedSender(event, getWindow())
    try {
      const { release } = await prepare(z.uuid().parse(input))
      return { status: 'ready', version: release.version, target: release.target }
    }
    catch (error) {
      const reason = failure(error)
      return { status: 'failed', reason: ['identity', 'replaced', 'directory'].includes(reason) ? 'distribution' : reason as Extract<WslPreparationResult, { status: 'failed' }>['reason'] }
    }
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
      const page = await inspectWslDirectory({ id, name: expected.distributionName }, expected.uid, path, null, bootstrap, shutdown.signal)
      return page.path === path && page.workspace.home === expected.home && !isPrivateWslPath(page.workspace, path) ? null : 'directory'
    }
    catch (error) {
      prepared.delete(id)
      const reason = failure(error)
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
      if (isPrivateWslPath(page.workspace, page.path))
        return { status: 'failed', reason: 'directory' }
      page.directories = page.directories.filter(name => !isPrivateWslPath(page.workspace, wslChildPath(page.path, name)))
      for (const root of [page.path, ...page.directories.map(name => wslChildPath(page.path, name))])
        visibleFolders.issue(root, page.workspace)
      return { status: 'ready', page }
    }
    catch (error) {
      const reason = failure(error)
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
