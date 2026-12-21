import type { SshConnectionError, SshHost, SshHostChange } from '@buddy-shared/spaces/linuxWorkspace'
import type { SshManagementError, SshPasswordChange, SshProtection } from '@buddy-shared/spaces/sshPassword'
import type { SshTestResult } from '../model/connectionNodes'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { shallowReactive, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { setSshHostNames } from '@/platform/desktop/sshHostNames'
import { passwordError } from '@/shared/ui/browser/passwordActions'

export function sshError(reason: SshConnectionError | SshManagementError): BuddyI18nKey {
  switch (reason) {
    case 'invalid':
    case 'locked': return passwordError(reason)
    case 'unavailable': return 'desktop.browser.pwUnavailable'
    case 'saveFailed': return 'desktop.ssh.saveFailed'
    case 'unconfirmed':
    case 'invalidInput':
    case 'duplicate': return `connectionSsh.${reason}`
    default: return `desktop.ssh.error.${reason}`
  }
}

function sameConnection(host: SshHost, current: SshHost | undefined) {
  return current?.available && host.available && host.alias === current.alias
    && host.address === current.address && host.fingerprint === current.fingerprint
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

  async function refresh() {
    const token = ++generation
    listing.value = true
    listFailed.value = false
    try {
      const items = await api.listHosts()
      if (token !== generation)
        return
      const next = new Map(items.map(host => [host.alias, host]))
      for (const host of hosts.value) {
        if (!sameConnection(host, next.get(host.alias)))
          results.delete(host.alias)
      }
      hosts.value = items
      setSshHostNames(items)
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

  async function refreshVerified(alias: string) {
    const current = await refresh()
    if (current?.get(alias)?.available)
      results.set(alias, { issue: null, testedAt: Date.now() })
  }

  async function save({ alias, action }: SshHostChange | SshPasswordChange, run: () => Promise<SshManagementError | SshConnectionError | null>) {
    if (pending.has(alias))
      return 'saveFailed' as const
    pending.set(alias, 'save')
    try {
      const error = await run()
      if (error) {
        if (error === 'saveFailed')
          await refresh()
        return error
      }
      if (action !== 'rename')
        results.delete(alias)
      if (action === 'save')
        await refreshVerified(alias)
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

  function update(host: SshHost, action: SshHostChange['action'], protection?: SshProtection) {
    const change = { alias: host.alias, action }
    return save(change, () => api.updateHost(change, protection))
  }

  function change(input: SshPasswordChange) {
    return save(input, () => api.passwordChange(input))
  }

  async function test(host: SshHost, password?: string) {
    const { alias } = host
    if (!host.available || pending.has(alias))
      return 'disabled' as const
    pending.set(alias, 'test')
    results.delete(alias)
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
    if (sameConnection(host, hosts.value.find(item => item.alias === alias)))
      results.set(alias, { issue, testedAt: Date.now() })
    return issue
  }

  return { hosts, listing, listFailed, pending, results, refresh, refreshVerified, update, test, change }
}

export type SshHostsState = ReturnType<typeof useSshHosts>
