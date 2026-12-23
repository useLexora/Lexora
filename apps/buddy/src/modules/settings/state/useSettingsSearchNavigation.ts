import type { SettingsSearchResult } from '../model/settingsSearch'
import { nextTick, onScopeDispose, watch } from 'vue'
import { useRouter } from 'vue-router'
import { settingsModuleLocation } from '../model/settingsNavigation'

export const settingsSearchHighlightClass = 'settings-search-highlight'

const highlightDurationMs = 1600
const locateTimeoutMs = 5000

function routeKey(route: { name?: unknown, params?: Record<string, unknown> }): string {
  return JSON.stringify([route.name ?? null, route.params?.moduleId ?? null])
}

function findByDataAttribute(root: ParentNode, attribute: 'data-settings-target' | 'data-settings-group', value: string): HTMLElement | null {
  if (root instanceof HTMLElement && root.getAttribute(attribute) === value)
    return root
  for (const element of root.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
    if (element.getAttribute(attribute) === value)
      return element
  }
  return null
}

/** Open native details ancestors and explicitly marked collapse triggers that control the target tree. */
function expandAroundTarget(target: HTMLElement): boolean {
  let expanded = false
  const controlledIds = new Set<string>()
  for (let node: HTMLElement | null = target; node; node = node.parentElement) {
    if (node.id)
      controlledIds.add(node.id)
    if (node.tagName === 'DETAILS' && !(node as HTMLDetailsElement).open) {
      (node as HTMLDetailsElement).open = true
      expanded = true
    }
  }
  if (!controlledIds.size || typeof document === 'undefined')
    return expanded
  for (const trigger of document.querySelectorAll<HTMLElement>('[data-settings-expand-trigger]')) {
    if (trigger.getAttribute('aria-expanded') !== 'false')
      continue
    const controls = (trigger.getAttribute('aria-controls') ?? '').split(/\s+/).filter(Boolean)
    if (controls.some(id => controlledIds.has(id))) {
      trigger.click()
      expanded = true
    }
  }
  return expanded
}

export function useSettingsSearchNavigation(): (result: SettingsSearchResult) => void {
  const router = useRouter()
  let generation = 0
  let active: { routeKey: string, stop: () => void } | null = null
  let highlightTimer: ReturnType<typeof setTimeout> | undefined
  let highlightedElement: HTMLElement | null = null

  function clearHighlights() {
    if (highlightTimer !== undefined) {
      clearTimeout(highlightTimer)
      highlightTimer = undefined
    }
    highlightedElement?.classList.remove(settingsSearchHighlightClass)
    highlightedElement = null
  }

  function stopActive() {
    const current = active
    active = null
    current?.stop()
  }

  watch(() => routeKey(router.currentRoute.value), (key) => {
    clearHighlights()
    if (active && key !== active.routeKey)
      stopActive()
  })

  onScopeDispose(() => {
    generation++
    stopActive()
    clearHighlights()
  })

  function show(element: HTMLElement, current: number) {
    if (current !== generation)
      return
    clearHighlights()
    element.scrollIntoView?.({ block: 'center' })
    void element.offsetWidth
    element.classList.add(settingsSearchHighlightClass)
    highlightedElement = element
    highlightTimer = setTimeout(clearHighlights, highlightDurationMs)
  }

  async function run(result: SettingsSearchResult, current: number): Promise<void> {
    // A provider detail route may already expose the exact field. Keep that provider selected.
    const route = router.currentRoute.value
    const page = document.querySelector<HTMLElement>('.desktop-settings-page')
    if (page && route.meta.settingsModule === result.module.id && result.target) {
      const target = findByDataAttribute(page, 'data-settings-target', result.target)
      if (target) {
        if (expandAroundTarget(target))
          await nextTick()
        if (target.isConnected && router.currentRoute.value === route)
          show(target, current)
        return
      }
    }
    // Group focusing for ?group= steals focus from the search input, so locate groups directly.
    const location = settingsModuleLocation(result.module)
    let observer: MutationObserver | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const attempt = {
      routeKey: routeKey(router.resolve(location)),
      stop: () => {
        stopped = true
        observer?.disconnect()
        observer = undefined
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        if (active === attempt)
          active = null
      },
    }
    active = attempt

    try {
      await router.push(location)
    }
    catch {
      attempt.stop()
      return
    }
    if (stopped || current !== generation || routeKey(router.currentRoute.value) !== attempt.routeKey) {
      attempt.stop()
      return
    }
    await nextTick()
    if (stopped || current !== generation)
      return

    const targetId = result.target
    const fallbackTargetId = result.fallbackTarget
    const groupId = result.groupId
    if (!targetId && !fallbackTargetId && !groupId) {
      attempt.stop()
      return
    }

    const scope = (): ParentNode => document.querySelector<HTMLElement>('.desktop-settings-page') ?? document.body
    const findTarget = (id?: string): HTMLElement | null => id ? findByDataAttribute(scope(), 'data-settings-target', id) : null
    const findMatch = (): HTMLElement | null => findTarget(targetId)
      ?? findTarget(fallbackTargetId)
      ?? (!targetId && !fallbackTargetId && groupId ? findByDataAttribute(scope(), 'data-settings-group', groupId) : null)

    let checking = false
    const check = async () => {
      if (stopped || checking || current !== generation)
        return
      checking = true
      try {
        let match = findMatch()
        if (!match)
          return
        if (expandAroundTarget(match)) {
          await nextTick()
          if (stopped || current !== generation)
            return
          match = findMatch() ?? match
        }
        if (!match.isConnected)
          return
        attempt.stop()
        show(match, current)
      }
      finally {
        checking = false
      }
    }

    await check()
    if (stopped || current !== generation)
      return

    const observedRoot = document.querySelector<HTMLElement>('.desktop-settings-page') ?? document.body
    observer = new MutationObserver(() => {
      void check()
    })
    observer.observe(observedRoot, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'data-settings-target', 'data-settings-group', 'aria-expanded', 'style'],
    })
    timeoutTimer = setTimeout(() => {
      const fallback = groupId && (targetId || fallbackTargetId) ? findByDataAttribute(scope(), 'data-settings-group', groupId) : null
      attempt.stop()
      if (fallback)
        show(fallback, current)
    }, locateTimeoutMs)
  }

  return (result) => {
    const current = ++generation
    stopActive()
    clearHighlights()
    void run(result, current)
  }
}
