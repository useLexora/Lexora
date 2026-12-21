import type { ShallowRef } from 'vue'
import type { TaskContextTab } from '../../model/context-panel/taskContextPanel'
import { computed, shallowReactive } from 'vue'

function replaceSlots(order: readonly string[], subset: readonly string[]) {
  const slots = new Set(subset)
  let index = 0
  return order.map(id => slots.has(id) ? subset[index++]! : id)
}

function readIds(value: unknown, accept: (id: string) => boolean, limit = 512): string[] {
  if (!Array.isArray(value))
    return []
  return [...new Set(value.slice(0, limit).filter((id): id is string => typeof id === 'string' && accept(id)))]
}

export function useContextTabSlots(resources: ShallowRef<readonly TaskContextTab[]>, sameScope: (a: TaskContextTab, b: TaskContextTab) => boolean, inMainScope: (tab: TaskContextTab) => boolean) {
  // Main keeps its order in resources; a live window keeps slots for tabs lent to other windows.
  const windows = shallowReactive(new Map<string, readonly string[]>())
  const routes = shallowReactive(new Map<string, readonly string[]>())
  const emptyGroups = shallowReactive(new Set<string>())
  const byId = computed(() => new Map(resources.value.map(tab => [tab.id, tab])))
  const groupOf = (id: string) => routes.get(id)?.at(-1) ?? 'main'
  const originOf = (id: string) => routes.get(id)?.at(-2) ?? 'main'
  const groupIds = computed(() => [...new Set([...[...routes.values()].map(route => route.at(-1)!), ...emptyGroups])])
  const orderOf = (group: string) => group === 'main' ? resources.value.map(tab => tab.id) : windows.get(group) ?? []
  const windowTabs = (group: string) => orderOf(group).filter(id => groupOf(id) === group).flatMap((id) => {
    const tab = byId.value.get(id)
    return tab ? [tab] : []
  })

  function writeOrder(group: string, ids: readonly string[]) {
    if (group === 'main')
      resources.value = ids.map(id => byId.value.get(id)!)
    else
      windows.set(group, ids)
  }

  function samePartition(id: string, tab: TaskContextTab, group: string) {
    const other = byId.value.get(id)!
    return !!other.pinned === !!tab.pinned && (group !== 'main' || sameScope(other, tab))
  }

  function move(id: string, target: string) {
    const group = groupOf(id)
    const order = orderOf(group)
    const slots = order.filter(candidate => samePartition(candidate, byId.value.get(id)!, group))
    const index = slots.indexOf(target)
    if (index < 0)
      return
    slots.splice(slots.indexOf(id), 1)
    slots.splice(index, 0, id)
    writeOrder(group, replaceSlots(order, slots))
  }

  function prune() {
    const live = new Set(groupIds.value)
    for (const [id, route] of routes) {
      if (route.some(group => !live.has(group)))
        routes.set(id, route.filter(group => live.has(group)))
    }
    for (const [group, order] of windows) {
      if (!live.has(group)) {
        windows.delete(group)
        continue
      }
      const kept = order.filter(id => routes.get(id)?.includes(group))
      if (kept.length !== order.length)
        windows.set(group, kept)
    }
  }

  function acceptsSlot(id: string, group: string, before: string | null) {
    const tab = byId.value.get(id)
    if (!tab || (group === 'main' && !inMainScope(tab)))
      return false
    return before === null || (before !== id && byId.value.has(before) && groupOf(before) === group && samePartition(before, tab, group))
  }

  function place(ids: readonly string[], group: string, before?: string | null) {
    if (!ids.length || !ids.every(id => before === undefined ? byId.value.has(id) : acceptsSlot(id, group, before)))
      return false
    const original = orderOf(group)
    const added = ids.filter(id => !original.includes(id))
    let order: readonly string[] = [...original, ...added]
    if (before !== undefined) {
      const remaining = new Set(ids)
      for (const id of ids) {
        if (!remaining.has(id))
          continue
        const matches = (other: string) => samePartition(other, byId.value.get(id)!, group)
        const batch = ids.filter(matches)
        for (const tab of batch) remaining.delete(tab)
        const moving = new Set(batch)
        const slots = order.filter(other => matches(other) && !moving.has(other))
        slots.splice(before === null ? slots.length : slots.indexOf(before), 0, ...batch)
        order = replaceSlots(order, slots)
      }
    }
    if (added.length || before !== undefined)
      writeOrder(group, order)
    for (const id of ids) {
      if (group === 'main') {
        routes.delete(id)
        continue
      }
      const route = routes.get(id) ?? []
      const visited = route.indexOf(group)
      routes.set(id, visited < 0 ? [...route, group] : route.slice(0, visited + 1))
    }
    if (group !== 'main')
      emptyGroups.delete(group)
    prune()
    return true
  }

  function openEmptyGroup(id: string) {
    if (!id || id === 'main' || id === 'new' || windowTabs(id).length)
      return false
    emptyGroups.add(id)
    return true
  }

  function closeEmptyGroup(id: string) {
    return emptyGroups.delete(id)
  }

  function attach(id: string, group: string) {
    if (group === 'main' || !groupIds.value.includes(group))
      return false
    const order = orderOf(group)
    if (!order.includes(id))
      windows.set(group, [...order, id])
    routes.set(id, [group])
    emptyGroups.delete(group)
    return true
  }

  function insertAfter(source: TaskContextTab, tab: TaskContextTab) {
    function index(group: string) {
      const order = orderOf(group)
      if (source.pinned && !tab.pinned) {
        const first = order.findIndex(id => samePartition(id, tab, group))
        if (first !== -1)
          return first
      }
      return order.indexOf(source.id) + 1
    }
    const route = routes.get(source.id)
    if (route) {
      for (const group of route)
        windows.set(group, orderOf(group).toSpliced(index(group), 0, tab.id))
      routes.set(tab.id, route)
    }
    resources.value = resources.value.toSpliced(index('main'), 0, tab)
  }

  function remove(id: string) {
    if (routes.delete(id))
      prune()
  }

  function snapshot(group: string, kept: ReadonlySet<string>) {
    const slots = orderOf(group).filter(id => kept.has(id))
    const tabs = slots.filter(id => groupOf(id) === group)
    const origins = tabs.flatMap((id) => {
      const previous = routes.get(id)!.slice(0, -1)
      return previous.length ? [{ id, previous }] : []
    })
    return { id: group, tabs, ...(slots.length !== tabs.length && { slots }), ...(origins.length && { origins }) }
  }

  function restore(value: unknown, select: (group: string, id: string) => void) {
    if (!Array.isArray(value))
      return
    const restored = []
    for (const group of value.slice(0, 32)) {
      if (!group || typeof group.id !== 'string' || !/^[a-z0-9][\w-]{0,127}$/i.test(group.id) || ['main', 'new'].includes(group.id) || windows.has(group.id))
        continue
      const ids = readIds(group.tabs, id => byId.value.has(id) && !routes.has(id))
      if (!ids.length)
        continue
      windows.set(group.id, ids)
      restored.push(group)
      for (const id of ids) routes.set(id, [group.id])
      if (ids.includes(group.active))
        select(group.id, group.active)
    }
    for (const group of restored) {
      if (!Array.isArray(group.origins))
        continue
      for (const item of group.origins.slice(0, 512)) {
        if (!item || groupOf(item.id) !== group.id)
          continue
        const previous = readIds(item.previous, id => id !== group.id && windows.has(id), 32)
        routes.set(item.id, [...previous, group.id])
      }
    }
    for (const group of restored) {
      const slots = readIds(group.slots, id => !!routes.get(id)?.includes(group.id))
      const members = [...routes].filter(([, route]) => route.includes(group.id)).map(([id]) => id)
      windows.set(group.id, [...slots, ...members.filter(id => !slots.includes(id))])
    }
  }

  return { groupIds, groupOf, originOf, windowTabs, move, acceptsSlot, place, attach, insertAfter, openEmptyGroup, closeEmptyGroup, remove, restore, snapshot }
}
