import type { SshConnectionError, SshHost, SshHostChange, SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { SshManagementError, SshPasswordChange } from '@buddy-shared/spaces/sshPassword'
import type { SshTestResult } from '../model/connectionNodes'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { shallowReactive, shallowRef } from 'vue'
import { z } from 'zod'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { setSshHostNames } from '@/platform/desktop/sshHostNames'

export function sshError(reason: SshConnectionError | SshManagementError): BuddyI18nKey {
  switch (reason) {
    case 'unavailable': return 'connectionSsh.storageUnavailable'
    case 'saveFailed': return 'desktop.ssh.saveFailed'
    case 'unconfirmed':
    case 'invalidInput':
    case 'duplicate': return `connectionSsh.${reason}`
    default: return `desktop.ssh.error.${reason}`
  }
}

const cachedTest = z.object({
  issue: z.enum([
    'release',
    'download',
    'timeout',
    'storage',
    'hostStorage',
    'execution',
    'localPackage',
    'verification',
    'identity',
    'replaced',
    'directory',
    'disabled',
    'connection',
    'unsupported',
    'passwordRequired',
    'hostKey',
    'authentication',
    'vault',
  ] satisfies SshConnectionError[]).nullable(),
  testedAt: z.int().min(0).max(8_640_000_000_000_000),
  configModifiedAt: z.number().optional(),
  enabled: z.boolean(),
})

function restoreTest(host: SshHost): SshTestResult | undefined {
  try {
    const key = `lexora.ssh.lastTest.${host.binding}`
    const data = localStorage.getItem(key)
    if (!data)
      return
    const result = cachedTest.safeParse(JSON.parse(data))
    if (result.success && host.available && (!host.manual || host.passwordSaved)
      && result.data.enabled === host.enabled && result.data.configModifiedAt === host.configModifiedAt) {
      return { issue: result.data.issue, testedAt: result.data.testedAt }
    }
    localStorage.removeItem(key)
  }
  catch {}
}

function cacheTest({ binding, enabled, configModifiedAt }: SshHost, result?: SshTestResult) {
  try {
    const key = `lexora.ssh.lastTest.${binding}`
    if (result)
      localStorage.setItem(key, JSON.stringify({ ...result, enabled, configModifiedAt }))
    else
      localStorage.removeItem(key)
  }
  catch {}
}

function sameConnection(host: SshHost, current: SshHost | undefined) {
  return current?.available && host.available && host.alias === current.alias && host.binding === current.binding
    && host.configModifiedAt === current.configModifiedAt && host.address === current.address && host.fingerprint === current.fingerprint
    && host.target === current.target && host.enabled === current.enabled && host.passwordSaved === current.passwordSaved
}

export function useSshHosts() {
  const api = requireDesktopApi().app.ssh
  const hosts = shallowRef<SshHost[]>([])
  const listing = shallowRef(false)
  const listFailed = shallowRef(false)
  const pending = shallowReactive(new Map<string, 'test' | 'save'>())
  const results = shallowReactive(new Map<string, SshTestResult>())
  let generation = 0
  let restored = false

  function record(host: SshHost, issue: SshConnectionError | null, temporary = false) {
    const result = { issue, testedAt: Date.now() }
    results.set(host.alias, result)
    if (!temporary && (!host.manual || host.passwordSaved))
      cacheTest(host, result)
  }

  function clear(host: SshHost) {
    if (results.delete(host.alias))
      cacheTest(host)
  }

  function setHosts(items: SshHost[]) {
    hosts.value = items
    setSshHostNames(items)
  }

  async function refresh() {
    const token = ++generation
    listing.value = true
    try {
      const items = await api.listHosts()
      if (token !== generation)
        return
      const next = new Map(items.map(host => [host.alias, host]))
      for (const host of hosts.value) {
        if (!sameConnection(host, next.get(host.alias)))
          clear(host)
      }
      if (!restored) {
        for (const host of items) {
          const result = restoreTest(host)
          if (result)
            results.set(host.alias, result)
        }
        restored = true
      }
      setHosts(items)
      listFailed.value = false
      return next
    }
    catch {
      if (token === generation)
        listFailed.value = true
    }
    finally {
      if (token === generation)
        listing.value = false
    }
  }

  async function refreshVerified(candidate: SshHostOption) {
    const host = (await refresh())?.get(candidate.alias)
    if (!host?.available)
      return
    if (!host.manual && (host.address !== candidate.address || host.configModifiedAt !== candidate.configModifiedAt))
      return clear(host)
    record(host, null)
  }

  async function save({ alias, action }: SshHostChange | SshPasswordChange, run: () => Promise<SshManagementError | SshConnectionError | null>) {
    if (pending.has(alias))
      return 'saveFailed' as const
    const previous = hosts.value.find(item => item.alias === alias)
    if (!previous || listing.value || listFailed.value)
      return 'unavailable' as const
    pending.set(alias, 'save')
    try {
      const error = await run()
      if (error) {
        if (error === 'saveFailed')
          await refresh()
        return error
      }
      if (action !== 'rename')
        clear(previous)
      if (action === 'remove')
        setHosts(hosts.value.filter(host => host.alias !== alias || host.binding !== previous.binding))
      if (action === 'save')
        await refreshVerified({ alias })
      else
        await refresh()
      return null
    }
    catch {
      return 'saveFailed' as const
    }
    finally {
      pending.delete(alias)
    }
  }

  async function update(host: SshHost, action: SshHostChange['action']) {
    if (!hosts.value.some(item => item.alias === host.alias && item.binding === host.binding))
      return 'unavailable' as const
    const change = { alias: host.alias, action }
    return save(change, () => api.updateHost(change))
  }

  function change(input: SshPasswordChange) {
    return save(input, () => api.passwordChange(input))
  }

  async function test(host: SshHost, password?: string) {
    const { alias } = host
    if (listing.value || listFailed.value || pending.has(alias) || !sameConnection(host, hosts.value.find(item => item.alias === alias)))
      return 'disabled' as const
    pending.set(alias, 'test')
    let issue: SshConnectionError | null
    try {
      issue = await api.test(alias, password)
    }
    catch {
      issue = 'connection'
    }
    finally {
      pending.delete(alias)
    }
    if (!listFailed.value && sameConnection(host, hosts.value.find(item => item.alias === alias)))
      record(host, issue, password !== undefined)
    return issue
  }

  return { hosts, listing, listFailed, pending, results, refresh, refreshVerified, update, test, change }
}

export type SshHostsState = ReturnType<typeof useSshHosts>
