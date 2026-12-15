import type { BrowserWindow } from 'electron'
import type { SshHostStore } from '../../../platform/ssh/sshHosts'
import type { SshBrowseResult, SshConnectionError, SshImportProgress, SshImportResult, SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import { join, posix } from 'node:path'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath, resolveLinuxDirectory } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { inspectLinuxDirectory, prepareReleasedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { probeSshWorkspace } from '../../../platform/ssh/sshTransport'
import { workspaceRuntimeChecksumDirectory } from '../../../shared/releases/workspaceRuntime'
import { linuxChildPath, linuxWorkspaceKey, sshAliasSchema, sshHostChangeSchema, sshWorkspaceSchema, updateSshHostRpc } from '../../../shared/spaces/linuxWorkspace'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'

const browseInput = z.object({
  alias: sshAliasSchema,
  path: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  expected: sshWorkspaceSchema.optional(),
}).strict()

function failure(error: unknown): SshConnectionError {
  if (error instanceof Error) {
    switch (error.message) {
      case 'SSH_HOST_DISABLED': return 'disabled'
      case 'SSH_TARGET_UNSUPPORTED': return 'unsupported'
      case 'SSH_IDENTITY_INVALID':
      case 'SSH_IDENTITY_CHANGED': return 'identity'
      case 'SSH_INSTALL_FAILED': return 'execution'
    }
  }
  const reason = workspaceFailure(error)
  return reason === 'distribution' ? 'connection' : reason
}

export function registerSshWorkspaceIpc(runtime: DesktopRuntimeHost, buddyHome: string, getWindow: () => BrowserWindow | null, selections: SpaceDirectorySelectionLedger, hosts: SshHostStore, disconnectSsh: (alias: string) => Promise<void>) {
  const shutdown = new AbortController()
  const visible = new SpaceDirectorySelectionLedger()
  const channels = DESKTOP_IPC_CHANNELS
  const prepared = new Map<string, { key: string, controller: AbortController, ready: Promise<unknown> }>()

  function runtimeOptions(workspace: SshWorkspace, signal: AbortSignal) {
    return {
      workspace,
      bootstrap,
      version: buddyVersion.version,
      directory: join(buddyHome, '..', 'cache', 'workspace-runtime'),
      developmentDirectory: app.isPackaged ? undefined : join(app.getAppPath(), workspaceRuntimeChecksumDirectory),
      get: runtime.network.get,
      settings: runtime.config?.downloads,
      signal,
    }
  }

  function prepare(workspace: SshWorkspace) {
    const key = linuxWorkspaceKey(workspace)
    const current = prepared.get(workspace.alias)
    if (current?.key === key)
      return current.ready
    current?.controller.abort()
    const controller = new AbortController()
    const ready = prepareReleasedLinuxRuntime(runtimeOptions(workspace, AbortSignal.any([shutdown.signal, controller.signal]))).catch((error: unknown) => {
      if (prepared.get(workspace.alias)?.controller === controller)
        prepared.delete(workspace.alias)
      throw error
    })
    prepared.set(workspace.alias, { key, controller, ready })
    return ready
  }

  ipcMain.handle(channels.sshListHosts, (event) => {
    assertTrustedSender(event, getWindow())
    return hosts.list()
  })
  ipcMain.handle(channels.sshCandidates, (event) => {
    assertTrustedSender(event, getWindow())
    return hosts.candidates()
  })

  let activeImport: { id: string, cancel: () => void, install?: () => void } | undefined
  ipcMain.handle(channels.sshImportDecision, (event, input: unknown, decision: unknown) => {
    assertTrustedSender(event, getWindow())
    if (!activeImport || activeImport.id !== z.uuid().parse(input))
      return
    if (decision === 'cancel')
      activeImport.cancel()
    else if (decision === 'install')
      activeImport.install?.()
  })
  ipcMain.handle(channels.sshImportHost, async (event, input: unknown, requestId: unknown): Promise<SshImportResult> => {
    assertTrustedSender(event, getWindow())
    const alias = sshAliasSchema.parse(input)
    const id = z.uuid().parse(requestId)
    const controller = new AbortController()
    const signal = AbortSignal.any([shutdown.signal, controller.signal])
    const cancel = () => controller.abort()
    const progress = (state: SshImportProgress) => {
      signal.throwIfAborted()
      event.sender.send(channels.sshImportProgress, { id, state })
    }
    activeImport?.cancel()
    const job: NonNullable<typeof activeImport> = { id, cancel }
    activeImport = job
    event.sender.once('destroyed', cancel)
    event.sender.once('did-start-loading', cancel)
    try {
      if (!(await hosts.candidates()).some(host => host.alias === alias))
        return { status: 'failed', reason: 'disabled' }
      const workspace = await probeSshWorkspace(alias, signal)
      progress({ stage: 'checking' })
      const ready = await prepareReleasedLinuxRuntime({
        ...runtimeOptions(workspace, signal),
        async confirmInstall(target, size) {
          const consent = Promise.withResolvers<void>()
          job.install = consent.resolve
          progress({ stage: 'confirm', user: workspace.user, target, size, version: buddyVersion.version, location: posix.join(workspace.home, '.local/share/lexora/workspace-runtime') })
          signal.addEventListener('abort', () => consent.reject(signal.reason), { once: true })
          await consent.promise
          await hosts.requireConfigured(alias)
        },
      })
      progress({ stage: 'verifying' })
      await inspectLinuxDirectory(workspace, '', null, bootstrap, signal)
      await hosts.requireConfigured(alias)
      progress({ stage: 'saving' })
      try {
        await runtime.service.request(updateSshHostRpc.method, { action: 'import', workspace }, { signal: shutdown.signal })
      }
      catch {
        return { status: 'failed', reason: 'saveFailed' }
      }
      prepared.set(alias, { key: linuxWorkspaceKey(workspace), controller, ready: Promise.resolve(ready) })
      return { status: 'added' }
    }
    catch (error) {
      return signal.aborted ? { status: 'canceled' } : { status: 'failed', reason: failure(error) }
    }
    finally {
      event.sender.off('destroyed', cancel)
      event.sender.off('did-start-loading', cancel)
      if (activeImport === job)
        activeImport = undefined
    }
  })
  ipcMain.handle(channels.sshUpdateHost, async (event, input: unknown) => {
    assertTrustedSender(event, getWindow())
    const change = sshHostChangeSchema.parse(input)
    await runtime.service.request(updateSshHostRpc.method, change, { signal: shutdown.signal })
    if (change.action !== 'enable') {
      const { alias } = change
      prepared.get(alias)?.controller.abort()
      prepared.delete(alias)
      visible.revokeSsh(alias)
      selections.revokeSsh(alias)
      await disconnectSsh(alias)
    }
  })
  ipcMain.handle(channels.sshTest, async (event, input: unknown): Promise<SshConnectionError | null> => {
    assertTrustedSender(event, getWindow())
    const alias = sshAliasSchema.parse(input)
    try {
      await hosts.requireImported(alias, false)
      const workspace = await probeSshWorkspace(alias, shutdown.signal)
      await hosts.authorize(workspace, false)
      return null
    }
    catch (error) {
      return failure(error)
    }
  })
  ipcMain.handle(channels.sshCheckBinding, async (event, input: unknown): Promise<SshConnectionError | null> => {
    assertTrustedSender(event, getWindow())
    const { expected, path } = z.object({ expected: sshWorkspaceSchema, path: z.string().min(1).max(4096) }).strict().parse(input)
    try {
      await hosts.authorize(expected)
      await resolveLinuxDirectory(expected, path)
      return null
    }
    catch (error) {
      return failure(error)
    }
  })
  ipcMain.handle(channels.sshBrowse, async (event, input: unknown): Promise<SshBrowseResult> => {
    assertTrustedSender(event, getWindow())
    const { alias, path = '', offset = 0, expected } = browseInput.parse(input)
    if (expected && expected.alias !== alias)
      return { status: 'failed', reason: 'identity' }
    try {
      if (!expected)
        await hosts.requireImported(alias)
      const workspace = expected ?? await probeSshWorkspace(alias, shutdown.signal)
      await hosts.authorize(workspace)
      await prepare(workspace)
      await hosts.authorize(workspace)
      const page = await inspectLinuxDirectory(workspace, path, offset, bootstrap, shutdown.signal)
      await hosts.authorize(workspace)
      if (isPrivateLinuxPath(workspace, page.path))
        return { status: 'failed', reason: 'directory' }
      page.directories = page.directories.filter(name => !isPrivateLinuxPath(workspace, linuxChildPath(page.path, name)))
      for (const root of [page.path, ...page.directories.map(name => linuxChildPath(page.path, name))])
        visible.issue(root, workspace)
      return { status: 'ready', page }
    }
    catch (error) {
      return { status: 'failed', reason: failure(error) }
    }
  })
  ipcMain.handle(channels.sshConfirmFolders, async (event, input: unknown) => {
    assertTrustedSender(event, getWindow())
    const { workspace, roots } = z.object({ workspace: sshWorkspaceSchema, roots: z.array(z.string().min(1).max(4096)).max(32) }).strict().parse(input)
    await hosts.authorize(workspace)
    if (!roots.every(root => visible.includes(root, workspace)))
      return false
    for (const root of roots)
      selections.issue(root, workspace)
    return true
  })
  return () => {
    shutdown.abort()
    for (const channel of [channels.sshListHosts, channels.sshCandidates, channels.sshImportHost, channels.sshImportDecision, channels.sshUpdateHost, channels.sshTest, channels.sshBrowse, channels.sshCheckBinding, channels.sshConfirmFolders])
      ipcMain.removeHandler(channel)
  }
}
