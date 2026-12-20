import type { SshHostStore } from '../../../platform/ssh/sshHosts'
import type { SshLogin } from '../../../platform/ssh/sshPassword'
import type { SshHostUpdate, SshImportDecision, SshImportProgress, SshImportResult, SshWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { SshManagementError } from '../../../shared/spaces/sshPassword'
import type { SshPasswords } from './SshPasswords'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { z } from 'zod'
import { RuntimeRemoteError } from '../../../platform/ipc/runtimeRpcPeer'
import { inspectLinuxDirectory, prepareReleasedLinuxRuntime } from '../../../platform/linuxWorkspace/workspaceRuntime'
import { manualCredentialId, sshCredentialId } from '../../../platform/ssh/sshHosts'
import { scanHostKey, sshFingerprint } from '../../../platform/ssh/sshPassword'
import { probeSshWorkspace } from '../../../platform/ssh/sshTransport'
import { openSshAliasSchema } from '../../../shared/spaces/linuxWorkspace'
import { manualSshSchema, sshPasswordSchema, sshProtectionSchema } from '../../../shared/spaces/sshPassword'

const sourceSchema = z.union([openSshAliasSchema, manualSshSchema.extend({ remember: z.boolean() })])
const decisionSchema = z.union([
  z.literal('install'),
  z.object({ action: z.literal('trust'), password: sshPasswordSchema }).strict(),
  z.object({ action: z.literal('protect'), protection: sshProtectionSchema }).strict(),
])

export function sshImportJob(id: string, shutdown: AbortSignal, notify: (state: SshImportProgress) => void) {
  const controller = new AbortController()
  const signal = AbortSignal.any([shutdown, controller.signal])
  let pending: ((decision: Exclude<SshImportDecision, 'cancel'>) => void) | undefined
  let saving = false
  const progress = (state: SshImportProgress) => {
    signal.throwIfAborted()
    notify(state)
  }
  async function ask<T extends 'install' | 'trust' | 'protect'>(action: T, message: SshImportProgress) {
    type Answer = T extends 'install' ? 'install' : Extract<SshImportDecision, { action: T }>
    const result = Promise.withResolvers<Answer>()
    const abort = () => result.reject(signal.reason)
    pending = (decision) => {
      if ((typeof decision === 'string' ? decision : decision.action) !== action)
        throw new Error('SSH_DECISION_INVALID')
      result.resolve(decision as Answer)
    }
    signal.addEventListener('abort', abort, { once: true })
    try {
      progress(message)
      return await result.promise
    }
    finally {
      signal.removeEventListener('abort', abort)
      pending = undefined
    }
  }
  const cancel = () => {
    if (!saving)
      controller.abort()
  }
  function decide(raw: unknown) {
    if (raw === 'cancel')
      return cancel()
    const decision = decisionSchema.safeParse(raw)
    if (!decision.success || !pending)
      throw new Error('SSH_DECISION_INVALID')
    pending(decision.data)
  }
  async function run(input: unknown, hosts: SshHostStore, passwords: SshPasswords, options: (workspace: SshWorkspace, signal: AbortSignal) => Parameters<typeof prepareReleasedLinuxRuntime>[0], publish: (change: SshHostUpdate) => Promise<unknown>): Promise<SshImportResult> {
    const source = sourceSchema.safeParse(input)
    if (!source.success)
      return { status: 'failed', reason: 'invalidInput' }
    let alias: string
    let login: SshLogin | undefined
    let remember = false
    if (typeof source.data === 'string') {
      alias = source.data
      if (!(await hosts.candidates()).some(host => host.alias === alias))
        return { status: 'failed', reason: 'disabled' }
      if ((await hosts.list()).some(entry => entry.name?.toLowerCase() === alias.toLowerCase()))
        return { status: 'failed', reason: 'duplicate' }
    }
    else {
      const { remember: save, ...host } = source.data
      remember = save
      alias = `manual:${randomUUID()}`
      await hosts.checkManual(host)
      const key = await scanHostKey(host, signal)
      const { password } = await ask('trust', { stage: 'trust', type: key.type, fingerprint: sshFingerprint(key) })
      login = { host, key, helper: passwords.helper, read: async () => password }
      progress({ stage: 'connecting' })
    }
    const workspace = await probeSshWorkspace(alias, signal, login)
    progress({ stage: 'checking' })
    const runtime = options(workspace, signal)
    const ready = await prepareReleasedLinuxRuntime({
      ...runtime,
      async confirmInstall(target, size) {
        await ask('install', { stage: 'confirm', user: workspace.user, target, size, version: runtime.version, location: posix.join(workspace.home, '.local/share/lexora/workspace-runtime') })
        if (!login)
          await hosts.requireConfigured(alias)
      },
    })
    progress({ stage: 'verifying' })
    await inspectLinuxDirectory(workspace, '', null, runtime.bootstrap, signal)
    if (!login)
      await hosts.requireConfigured(alias)
    if (remember) {
      const configured = await passwords.configured().catch(() => undefined)
      if (configured === undefined)
        return { status: 'failed', reason: 'unavailable' }
      let failure: SshManagementError | undefined
      do {
        const { protection } = await ask('protect', { stage: 'protect', configured, failure })
        failure = await passwords.authorize(protection, !configured)
      } while (failure)
    }
    progress({ stage: 'saving' })
    saving = true
    const target = ready.release.target
    const credential = login && manualCredentialId(workspace, login.host, login.key)
    if (credential && login) {
      try {
        await passwords.save(credential, await login.read(), remember)
      }
      catch {
        return { status: 'failed', reason: 'unavailable' }
      }
    }
    try {
      await publish(login
        ? { action: 'manual', workspace, target, host: login.host, key: login.key }
        : { action: 'import', workspace, target })
      return { status: 'added', alias }
    }
    catch (error) {
      const current = await hosts.stored(alias).catch(() => null)
      if (current && (!credential || ('host' in current && sshCredentialId(current) === credential))) {
        await hosts.authorize(workspace, false)
        return { status: 'added', alias }
      }
      if (current === null || !(error instanceof RuntimeRemoteError))
        return { status: 'failed', reason: 'unconfirmed' }
      if (credential && !current) {
        if (remember)
          await passwords.remove(credential)
        else
          passwords.forget(credential)
      }
      return { status: 'failed', reason: 'saveFailed' }
    }
  }
  return { id, cancel, decide, signal, run }
}
