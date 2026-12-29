import type { LinuxConnectionError, LinuxDirectoryPage, LinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LinuxTarget } from '../space/spaceLocationHints'
import { sameLinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import { onScopeDispose, shallowRef, toRaw } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { linuxTarget } from '../space/spaceLocationHints'

function matches(target: LinuxTarget, workspace: LinuxWorkspace) {
  const bound = linuxTarget(workspace)
  return bound.kind === target.kind && bound.id === target.id
}

function requestPage(target: LinuxTarget, expected: LinuxWorkspace | undefined, path: string, offset: number) {
  const { ssh, wsl } = requireDesktopApi().app
  if (target.kind === 'ssh') {
    if (expected && (!('alias' in expected) || expected.alias !== target.id))
      return { status: 'failed', reason: 'identity' } as const
    return ssh.browse({ alias: target.id, binding: target.binding, expected, path, offset })
  }
  if (expected && (!('distributionId' in expected) || expected.distributionId !== target.id))
    return { status: 'failed', reason: 'identity' } as const
  return wsl.browse({ distributionId: target.id, expected, path, offset })
}

export function useLinuxSpaceBrowser() {
  const page = shallowRef<LinuxDirectoryPage | null>(null)
  const busy = shallowRef(false)
  const slow = shallowRef(false)
  const choosingPackage = shallowRef(false)
  const error = shallowRef<LinuxConnectionError | null>(null)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  async function browse(target: LinuxTarget, expected: LinuxWorkspace | undefined, path: string, more = false, fromFile = false) {
    const token = ++generation
    if (page.value && !matches(target, page.value.workspace))
      page.value = null
    const current = page.value
    const wasBrowsing = busy.value
    choosingPackage.value = fromFile && target.kind === 'wsl'
    busy.value = true
    slow.value = false
    if (!choosingPackage.value)
      error.value = null
    clearTimeout(timer)
    timer = setTimeout(() => {
      slow.value = true
    }, 350)
    try {
      if (choosingPackage.value) {
        const prepared = await requireDesktopApi().app.wsl.installLocal(target.id)
        if (token !== generation)
          return
        if (prepared.status === 'failed') {
          error.value = prepared.reason
          return
        }
        if (prepared.status === 'canceled' && !wasBrowsing)
          return 'canceled' as const
        error.value = null
      }
      const result = await requestPage(target, toRaw(expected), path, more ? current?.nextOffset ?? 0 : 0)
      if (token !== generation)
        return
      if (result.status === 'failed') {
        error.value = result.reason
        return
      }
      const next = result.page
      if (!matches(target, next.workspace) || (expected && !sameLinuxWorkspace(expected, next.workspace))) {
        error.value = 'identity'
        return
      }
      page.value = more && current?.path === next.path
        ? { ...next, directories: [...new Set([...current.directories, ...next.directories])] }
        : next
      return next
    }
    catch {
      if (token === generation)
        error.value = target.kind === 'ssh' ? 'connection' : 'distribution'
    }
    finally {
      if (token === generation) {
        clearTimeout(timer)
        choosingPackage.value = false
        busy.value = false
        slow.value = false
      }
    }
  }
  onScopeDispose(() => {
    generation++
    clearTimeout(timer)
  })
  return { page, busy, slow, choosingPackage, error, browse }
}
