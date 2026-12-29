import type { BrowserWindow } from 'electron'
import type { SshHostStore } from '../../../platform/ssh/sshHosts'
import type { SshBrowseResult, SshConnectionError, SshHostUpdate, SshImportResult, SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { SshManagementError } from '../../../shared/spaces/sshPassword'
import type { DesktopRuntimeHost } from './DesktopRuntimeHost'
import { join } from 'node:path'
import { app, ipcMain } from 'electron'
import { z } from 'zod'
import buddyVersion from '../../../buddy.version.json'
import bootstrap from '../../../platform/linuxWorkspace/workspace-runtime.sh?raw'
import { isPrivateLinuxPath, resolveLinuxDirectory } from '../../../platform/linuxWorkspace/workspaceDirectories'
import { workspaceFailure } from '../../../platform/linuxWorkspace/workspaceFailure'
import { inspectLinuxDirectory, prepareReleasedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { sshCredentialId } from '../../../platform/ssh/sshHosts'
import { probeSshWorkspace } from '../../../platform/ssh/sshTransport'
import { workspaceRuntimeChecksumDirectory } from '../../../shared/releases/workspaceRuntime'
import { linuxChildPath, linuxWorkspaceKey, sshAliasSchema, sshHostBindingSchema, sshHostChangeSchema, sshWorkspaceSchema, updateSshHostRpc } from '../../../shared/spaces/linuxWorkspace'
import { sshPasswordChangeSchema, sshPasswordSchema, sshProtectionSchema } from '../../../shared/spaces/sshPassword'
import { DESKTOP_IPC_CHANNELS } from '../../shared/desktopApi'
import { assertTrustedSender } from '../ipc'
import { SpaceDirectorySelectionLedger } from '../spaceDirectorySelections'
import { sshImportJob } from './sshImportJob'

const browseInput = z.object({
  alias: sshAliasSchema,
  binding: sshHostBindingSchema.optional(),
  path: z.string().max(4096).optional(),
  offset: z.number().int().nonnegative().optional(),
  expected: sshWorkspaceSchema.optional(),
}).strict()

function failure(error: unknown): SshConnectionError {
  if (error instanceof Error) {
    switch (error.message) {
      case 'SSH_HOST_DISABLED': return 'disabled'
      case 'SSH_TARGET_UNSUPPORTED': return 'unsupported'
      case 'SSH_HOST_KEY_UNAVAILABLE':
      case 'SSH_HOST_KEY_CHANGED': return 'hostKey'
      case 'SSH_AUTHENTICATION_FAILED': return 'authentication'
      case 'SSH_PASSWORD_REQUIRED': return 'passwordRequired'
      case 'SSH_VAULT_UNAVAILABLE': return 'vault'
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
  const passwords = runtime.sshPasswords
  const prepared = new Map<string, { key: string, controller: AbortController, ready: Promise<unknown> }>()
  const busy = new Set<string>()
  const update = (input: SshHostUpdate) => runtime.service.request(updateSshHostRpc.method, input, { signal: shutdown.signal })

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

  async function revoke(alias: string) {
    prepared.get(alias)?.controller.abort()
    prepared.delete(alias)
    visible.revokeSsh(alias)
    selections.revokeSsh(alias)
    await disconnectSsh(alias)
  }

  async function verify(alias: string, password?: string) {
    const login = await hosts.login(alias, false, password)
    const workspace = await probeSshWorkspace(alias, shutdown.signal, login)
    await hosts.authorize(workspace, false)
  }

  ipcMain.handle(channels.sshListHosts, (event) => {
    assertTrustedSender(event, getWindow())
    return hosts.list()
  })
  ipcMain.handle(channels.sshCandidates, (event) => {
    assertTrustedSender(event, getWindow())
    return hosts.candidates()
  })
  ipcMain.handle(channels.sshPasswordConfigured, (event) => {
    assertTrustedSender(event, getWindow())
    return passwords.configured().catch(() => {
      throw new Error('SSH_VAULT_UNAVAILABLE')
    })
  })

  let activeImport: ReturnType<typeof sshImportJob> | undefined
  ipcMain.handle(channels.sshImportDecision, (event, input: unknown, decision: unknown) => {
    assertTrustedSender(event, getWindow())
    if (activeImport?.id === z.uuid().parse(input))
      activeImport.decide(decision)
  })
  ipcMain.handle(channels.sshImportHost, async (event, input: unknown, requestId: unknown): Promise<SshImportResult> => {
    assertTrustedSender(event, getWindow())
    if (activeImport)
      return { status: 'failed', reason: 'saveFailed' }
    const id = z.uuid().parse(requestId)
    const job = sshImportJob(id, shutdown.signal, state => event.sender.send(channels.sshImportProgress, { id, state }))
    activeImport = job
    event.sender.once('destroyed', job.cancel)
    event.sender.once('did-start-loading', job.cancel)
    try {
      return await job.run(input, hosts, passwords, runtimeOptions, update)
    }
    catch (error) {
      if (job.signal.aborted)
        return { status: 'canceled' }
      return { status: 'failed', reason: error instanceof Error && error.message === 'SSH_DUPLICATE_HOST' ? 'duplicate' : failure(error) }
    }
    finally {
      event.sender.off('destroyed', job.cancel)
      event.sender.off('did-start-loading', job.cancel)
      activeImport = undefined
    }
  })

  ipcMain.handle(channels.sshUpdateHost, async (event, input: unknown, auth: unknown): Promise<SshManagementError | null> => {
    assertTrustedSender(event, getWindow())
    const change = sshHostChangeSchema.parse(input)
    const { alias } = change
    if (busy.has(alias))
      return 'saveFailed'
    busy.add(alias)
    try {
      if (change.action === 'enable') {
        await update(change)
        return null
      }
      const record = await hosts.stored(alias)
      if (!record)
        return 'saveFailed'
      const id = 'host' in record ? sshCredentialId(record) : undefined
      const deletingPassword = id && change.action === 'remove' && await passwords.has(id)
      if (deletingPassword) {
        const protection = sshProtectionSchema.safeParse(auth)
        if (!protection.success)
          return 'invalid'
        const error = await passwords.authorize(protection.data, false)
        if (error)
          return error
      }
      const disable = async () => {
        try {
          await update({ alias, action: 'disable' })
        }
        catch (error) {
          if (!(await hosts.stored(alias))?.enabled) {
            if (id)
              passwords.forget(id)
            await revoke(alias)
          }
          throw error
        }
        if (id)
          passwords.forget(id)
        await revoke(alias)
        if (id && deletingPassword)
          await passwords.remove(id)
        if (change.action === 'remove') {
          try {
            await update(change)
          }
          catch (error) {
            if (await hosts.stored(alias))
              throw error
          }
        }
      }
      if (id)
        await passwords.suspend(id, disable)
      else
        await disable()
      return null
    }
    catch {
      return 'saveFailed'
    }
    finally {
      busy.delete(alias)
    }
  })
  ipcMain.handle(channels.sshPasswordChange, async (event, input: unknown): Promise<SshConnectionError | SshManagementError | null> => {
    assertTrustedSender(event, getWindow())
    const parsed = sshPasswordChangeSchema.safeParse(input)
    if (!parsed.success)
      return 'invalidInput'
    const change = parsed.data
    const { alias } = change
    if (busy.has(alias))
      return 'saveFailed'
    busy.add(alias)
    try {
      const host = await hosts.requireImported(alias, false)
      if (!('host' in host))
        return 'disabled'
      if (change.action === 'rename') {
        if ((await hosts.list()).some(item => item.alias !== alias && (item.name ?? item.alias).toLowerCase() === change.name.toLowerCase()))
          return 'duplicate'
        await update(change)
        return null
      }
      const id = sshCredentialId(host)
      const error = await passwords.authorize(change.protection, change.action === 'save' && !await passwords.has(id))
      if (error)
        return error
      if (change.action === 'save') {
        try {
          await verify(alias, change.password)
        }
        catch (error) {
          return failure(error)
        }
      }
      await passwords.suspend(id, async () => {
        await update({ action: 'disconnect', alias })
        await revoke(alias)
        if (change.action === 'save')
          await passwords.save(id, change.password, true)
        else
          await passwords.remove(id)
      })
      return null
    }
    catch {
      return 'saveFailed'
    }
    finally {
      busy.delete(alias)
    }
  })
  ipcMain.handle(channels.sshTest, async (event, input: unknown, secret: unknown): Promise<SshConnectionError | null> => {
    assertTrustedSender(event, getWindow())
    const alias = sshAliasSchema.parse(input)
    if (busy.has(alias))
      return 'connection'
    busy.add(alias)
    try {
      if (secret === undefined) {
        await verify(alias)
      }
      else {
        const password = sshPasswordSchema.safeParse(secret)
        const entry = await hosts.requireImported(alias, false)
        if (!password.success || !('host' in entry) || await passwords.has(sshCredentialId(entry)))
          return 'authentication'
        await verify(alias, password.data)
        if (entry.enabled)
          await passwords.save(sshCredentialId(entry), password.data, false)
      }
      return null
    }
    catch (error) {
      return failure(error)
    }
    finally {
      busy.delete(alias)
    }
  })
  ipcMain.handle(channels.sshCheckBinding, async (event, input: unknown): Promise<SshConnectionError | null> => {
    assertTrustedSender(event, getWindow())
    const { expected, path } = z.object({ expected: sshWorkspaceSchema, path: z.string().min(1).max(4096) }).strict().parse(input)
    try {
      await hosts.authorize(expected)
      await resolveLinuxDirectory(expected, path)
      await hosts.authorize(expected)
      return null
    }
    catch (error) {
      return failure(error)
    }
  })
  ipcMain.handle(channels.sshBrowse, async (event, input: unknown): Promise<SshBrowseResult> => {
    assertTrustedSender(event, getWindow())
    const { alias, binding, path = '', offset = 0, expected } = browseInput.parse(input)
    if (expected && expected.alias !== alias)
      return { status: 'failed', reason: 'identity' }
    try {
      const workspace = expected ?? await probeSshWorkspace(alias, shutdown.signal, await hosts.login(binding ? { alias, binding } : alias))
      await hosts.authorize(workspace, true, binding)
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
    passwords.clear()
    for (const channel of [channels.sshListHosts, channels.sshCandidates, channels.sshImportHost, channels.sshImportDecision, channels.sshPasswordChange, channels.sshPasswordConfigured, channels.sshUpdateHost, channels.sshTest, channels.sshBrowse, channels.sshCheckBinding, channels.sshConfirmFolders])
      ipcMain.removeHandler(channel)
  }
}
