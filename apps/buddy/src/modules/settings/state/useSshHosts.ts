import type { SshConnectionError, SshHost, SshHostChange } from '@buddy-shared/spaces/linuxWorkspace'
import { shallowReactive, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

export function useSshHosts() {
  const api = requireDesktopApi().app.ssh
  const hosts = shallowRef<SshHost[]>([])
  const listing = shallowRef(false)
  const listFailed = shallowRef(false)
  const pending = shallowReactive(new Map<string, 'test' | 'save'>())
  const results = shallowReactive(new Map<string, SshConnectionError | 'connected' | 'saveFailed'>())

  async function refresh() {
    if (listing.value || pending.size)
      return
    listing.value = true
    listFailed.value = false
    results.clear()
    try {
      hosts.value = await api.listHosts()
    }
    catch {
      listFailed.value = true
    }
    finally {
      listing.value = false
    }
  }

  async function update(host: SshHost, action: SshHostChange['action']) {
    const { alias } = host
    if (listing.value || pending.has(alias) || (action === 'enable' && !host.available))
      return
    pending.set(alias, 'save')
    results.delete(alias)
    try {
      await api.updateHost({ alias, action })
      hosts.value = action === 'remove'
        ? hosts.value.filter(item => item.alias !== alias)
        : hosts.value.map(item => item.alias === alias ? { ...item, enabled: action === 'enable' } : item)
    }
    catch {
      results.set(alias, 'saveFailed')
    }
    finally {
      pending.delete(alias)
    }
  }

  async function test(host: SshHost) {
    const { alias } = host
    if (!host.available || listing.value || pending.has(alias))
      return
    pending.set(alias, 'test')
    results.delete(alias)
    try {
      results.set(alias, await api.test(alias) ?? 'connected')
    }
    catch {
      results.set(alias, 'connection')
    }
    finally {
      pending.delete(alias)
    }
  }

  return { hosts, listing, listFailed, pending, results, refresh, update, test }
}
