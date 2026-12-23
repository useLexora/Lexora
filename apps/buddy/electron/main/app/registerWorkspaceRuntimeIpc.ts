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
import { releaseVersionSchema } from '../../../shared/releases/version'
import { workspaceRuntimeChecksumDirectory, workspaceRuntimeTargets } from '../../../shared/releases/workspaceRuntime'
import { workspaceRuntimeAccess } from '../../../shared/spaces/workspaceRuntimeAccess'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { selectPaths } from '../local-chat/nativeSelection'

const target = z.enum(workspaceRuntimeTargets)
const cacheAction = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['download', 'import']), target }).strict(),
  z.object({ type: z.literal('clear'), target, version: releaseVersionSchema.optional(), archiveDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
])

export function registerWorkspaceRuntimeIpc(runtime: DesktopRuntimeHost, home: string, getWindow: () => BrowserWindow | null) {
  const { workspaceRuntimeInspect, workspaceRuntimeManage } = DESKTOP_IPC_CHANNELS
  const shutdown = new AbortController()
  const checksumDirectory = join(app.getAppPath(), workspaceRuntimeChecksumDirectory)
  const location = {
    version: buddyVersion.workspaceRuntimeVersion,
    directory: join(home, 'cache', 'workspace-runtime'),
    checksumDirectory,
    developmentDirectory: app.isPackaged ? undefined : checksumDirectory,
  }
  let busy = false
  ipcMain.handle(DESKTOP_IPC_CHANNELS.workspaceRuntimeAccess, async (event, raw: unknown) => {
    assertTrustedSender(event, getWindow())
    const input = workspaceRuntimeAccess.input.parse(raw)
    const result = await runtime.service.request(workspaceRuntimeAccess.method, input, { signal: shutdown.signal, timeoutMs: 300_000 })
    return workspaceRuntimeAccess.response.parse(result)
  })
  ipcMain.handle(workspaceRuntimeInspect, (event) => {
    assertTrustedSender(event, getWindow())
    return inspectWorkspaceRuntimeCache(location).catch(() => {
      throw new Error('WORKSPACE_RUNTIME_CACHE_UNAVAILABLE')
    })
  })
  ipcMain.handle(workspaceRuntimeManage, async (event, input: unknown, progressId?: unknown): Promise<WorkspaceRuntimeCacheResult> => {
    const window = getWindow()
    assertTrustedSender(event, window)
    const action = cacheAction.parse(input)
    const id = z.uuid().optional().parse(progressId)
    if (busy)
      return { status: 'failed', reason: 'cache' }
    busy = true
    try {
      const progress = (percent: number) => {
        if (id && !event.sender.isDestroyed())
          event.sender.send(DESKTOP_IPC_CHANNELS.workspaceRuntimeProgress, { id, percent })
      }
      const options = { ...location, target: action.target, signal: shutdown.signal, progress }
      if (action.type === 'clear') {
        await clearWorkspaceRuntimeArchive({ ...options, archiveDigest: action.archiveDigest, archiveVersion: action.version })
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
    ipcMain.removeHandler(DESKTOP_IPC_CHANNELS.workspaceRuntimeAccess)
    ipcMain.removeHandler(workspaceRuntimeInspect)
    ipcMain.removeHandler(workspaceRuntimeManage)
  }
}
