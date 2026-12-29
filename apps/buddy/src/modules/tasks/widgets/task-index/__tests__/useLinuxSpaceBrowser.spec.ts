import type { SshBrowseResult, SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { linuxTarget } from '../../space/spaceLocationHints'
import { useLinuxSpaceBrowser } from '../useLinuxSpaceBrowser'
import { useLinuxSpaceLocations } from '../useLinuxSpaceLocations'

const workspace = { alias: 'build', identity: 'a'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }
const page = { workspace, path: workspace.home, directories: ['project'], nextOffset: 1 }
const hosts: SshHost[] = [
  { alias: 'disabled', binding: 'a'.repeat(64), enabled: false, available: true },
  { alias: 'missing', binding: 'b'.repeat(64), enabled: true, available: false },
  { alias: workspace.alias, binding: 'c'.repeat(64), enabled: true, available: true },
]
const scopes: ReturnType<typeof effectScope>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop())
  vi.unstubAllGlobals()
})
function fixture() {
  const scope = effectScope()
  scopes.push(scope)
  const ssh = {
    listHosts: vi.fn<() => Promise<SshHost[]>>().mockResolvedValue(hosts),
    browse: vi.fn<() => Promise<SshBrowseResult>>().mockResolvedValue({ status: 'ready', page }),
  }
  vi.stubGlobal('window', { lexoraDesktop: { app: { ssh, wsl: { supported: false } } } })
  return { ssh, locations: scope.run(useLinuxSpaceLocations)!, browser: scope.run(useLinuxSpaceBrowser)! }
}

describe('linux space target isolation', () => {
  it('only offers enabled, available aliases and never substitutes another host for an existing binding', async () => {
    const { locations } = fixture()
    await locations.load('ssh')
    const enabled = { ...linuxTarget(workspace), binding: hosts[2]!.binding }
    expect(locations.targets.value).toEqual([enabled])
    expect(locations.target.value).toEqual(enabled)
    await locations.load('ssh', { ...workspace, alias: 'disabled' })
    expect(locations.target.value).toBeUndefined()
    expect(locations.issue.value).toBe('desktop.ssh.error.disabled')
    await locations.load('ssh', { ...workspace, alias: 'missing' })
    expect(locations.target.value).toBeUndefined()
    expect(locations.issue.value).toBe('desktop.ssh.missing')
  })

  it('rejects the preferred host after reimport instead of selecting the replacement by alias', async () => {
    const { locations, browser, ssh } = fixture()
    const preferred = { ...linuxTarget(workspace), binding: hosts[2]!.binding }
    await locations.load('ssh', undefined, undefined, { ...preferred, binding: 'd'.repeat(64) })
    expect(locations.target.value).toBeUndefined()
    expect(locations.issue.value).toBe('desktop.ssh.error.replaced')
    await locations.load('ssh', undefined, undefined, preferred)
    expect(locations.target.value).toEqual(preferred)
    ssh.browse.mockResolvedValueOnce({ status: 'failed', reason: 'identity' })
    await browser.browse(locations.target.value!, undefined, '')
    expect(ssh.browse).toHaveBeenCalledWith(expect.objectContaining({ alias: workspace.alias, binding: preferred.binding }))
    expect(browser.page.value).toBeNull()
    expect(browser.error.value).toBe('identity')
  })

  it('discards a late list when the environment is reset', async () => {
    const { locations, ssh } = fixture()
    const pending = Promise.withResolvers<SshHost[]>()
    ssh.listHosts.mockReturnValueOnce(pending.promise)
    const listing = locations.load('ssh')
    locations.reset()
    pending.resolve(hosts)
    await listing
    expect(locations.targets.value).toEqual([])
    expect(locations.loading.value).toBe(false)
  })

  it('merges pages only for the original target and rejects an identity change', async () => {
    const { browser, ssh } = fixture()
    const target = linuxTarget(workspace)
    await browser.browse(target, undefined, '')
    ssh.browse.mockResolvedValueOnce({ status: 'ready', page: { ...page, directories: ['project', 'other'], nextOffset: null } })
    await browser.browse(target, workspace, page.path, true)
    expect(browser.page.value).toMatchObject({ directories: ['project', 'other'], nextOffset: null })
    ssh.browse.mockResolvedValueOnce({ status: 'ready', page: { ...page, workspace: { ...workspace, identity: 'b'.repeat(64) } } })
    await browser.browse(target, workspace, page.path)
    expect(browser.error.value).toBe('identity')
    expect(browser.page.value?.workspace).toEqual(workspace)
  })
})
