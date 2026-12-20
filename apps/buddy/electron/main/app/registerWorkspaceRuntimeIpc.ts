import type { BrowserWindow } from 'electron'
import type { WorkspaceRuntimeCacheResult } from '../../../shared/releases/workspaceRuntime'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { clearWorkspaceRuntimeArchive, inspectWorkspaceRuntimeCache } from '../../../platform/linuxWorkspace/workspaceRuntimeCache'
import { importWorkspaceRuntimeArchive, resolveWorkspaceRuntimeDownload } from '../../../platform/linuxWorkspace/workspaceRuntimeDownload'
import { workspaceRuntimeChecksumDirectory, workspaceRuntimeTargets } from '../../../shared/releases/workspaceRuntime'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { selectPaths } from '../local-chat/nativeSelection'

const target = z.enum(workspaceRuntimeTargets)
const cacheAction = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['download', 'import']), target }).strict(),
  z.object({ type: z.literal('clear'), target, archiveDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
])

export function registerWorkspaceRuntimeIpc(runtime: DesktopRuntimeHost, home: string, getWindow: () => BrowserWindow | null) {
  const { workspaceRuntimeInspect, workspaceRuntimeManage } = DESKTOP_IPC_CHANNELS
  const shutdown = new AbortController()
  const location = {
    version: buddyVersion.version,
    directory: join(home, 'cache', 'workspace-runtime'),
    checksumDirectory: join(app.getAppPath(), workspaceRuntimeChecksumDirectory),
  }
  let busy = false
  ipcMain.handle(workspaceRuntimeInspect, (event) => {
    assertTrustedSender(event, getWindow())
    return inspectWorkspaceRuntimeCache(location).catch(() => {
      throw new Error('WORKSPACE_RUNTIME_CACHE_UNAVAILABLE')
    })
  })
  ipcMain.handle(workspaceRuntimeManage, async (event, input: unknown): Promise<WorkspaceRuntimeCacheResult> => {
    const window = getWindow()
    assertTrustedSender(event, window)
    const action = cacheAction.parse(input)
    if (busy)
      return { status: 'failed', reason: 'cache' }
    busy = true
    try {
      const options = { ...location, target: action.target, signal: shutdown.signal }
      if (action.type === 'clear') {
        await clearWorkspaceRuntimeArchive({ ...options, archiveDigest: action.archiveDigest })
      }
      else if (action.type === 'import') {
        const [archive] = await selectPaths(window, { properties: ['openFile'], filters: [{ name: 'Lexora Workspace Runtime', extensions: ['tar.gz'] }] })
        if (!archive)
          return { status: 'canceled' }
        await importWorkspaceRuntimeArchive({ ...options, archive, getVerification: runtime.network.get })
      }
      else {
        const source = await resolveWorkspaceRuntimeDownload({
          ...options,
          developmentDirectory: app.isPackaged ? undefined : location.checksumDirectory,
          settings: runtime.config?.downloads,
          get: runtime.network.get,
        })
        await source.getArchive()
      }
      return { status: 'done' }
    }
    catch (error) {
      const reason = workspaceFailure(error)
      if (reason === 'download' || reason === 'release' || reason === 'localPackage' || reason === 'verification' || reason === 'hostStorage')
        return { status: 'failed', reason }
      return { status: 'failed', reason: 'cache' }
    }
    finally {
      busy = false
    }
  })
  return () => {
    shutdown.abort()
    ipcMain.removeHandler(workspaceRuntimeInspect)
    ipcMain.removeHandler(workspaceRuntimeManage)
  }
}
