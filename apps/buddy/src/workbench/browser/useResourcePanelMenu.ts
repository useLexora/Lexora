import type { DropdownOption } from 'naive-ui'
import type { Component, VNode } from 'vue'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopIconName } from '@/shared/ui/icon/desktopIcons'
import { Dismiss20Regular, DismissSquareMultiple20Regular, TabDesktopArrowLeft20Regular } from '@vicons/fluent'
import { computed, h, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon, ExistingWindowIcon, ReturnToMainWindowIcon } from '@/shared/ui/icon/windowTransferIcons'

interface MenuTab { id: string, pinned?: boolean, movable?: boolean }
interface Preview { closing?: ReadonlySet<string>, move?: { id: string, edge: 'left' | 'right' } }
export interface ResourceGroupMenu {
  entries: DropdownOption[]
  select: (key: string) => void
  clearPreview: () => void
}

function menuIcon(icon: Component | DesktopIconName, className?: string) {
  const source = typeof icon === 'string' ? { name: icon } : { component: icon }
  return () => h(DesktopIcon, { ...source, 'aria-hidden': true, 'class': className })
}

const closeIcons = {
  closeOthers: menuIcon(DismissSquareMultiple20Regular),
  closeLeft: menuIcon(TabDesktopArrowLeft20Regular),
  closeRight: menuIcon(TabDesktopArrowLeft20Regular, '-scale-x-100'),
  closeAll: menuIcon(DismissSquareMultiple20Regular),
}

export function useResourcePanelMenu(options: {
  tabs: () => readonly MenuTab[]
  language: () => BuddyLocale
  close: (id: string) => void
  closeMany: (ids: readonly string[]) => void
  pin: (id: string, pinned: boolean) => void
  move: (id: string, targetId: string) => void
  group: () => string | undefined
  windows: () => readonly { id: string, title: string }[]
  transfer: (id: string, target: string) => void
  transferGroup: (target: string) => void
}) {
  const { t } = useBuddyI18n(options.language)
  const targetId = shallowRef<string | null>(null)
  let anchor: HTMLElement | null = null
  const position = shallowRef({ x: 0, y: 0 })
  const target = computed(() => options.tabs().find(tab => tab.id === targetId.value))
  const show = computed(() => !!target.value)
  const preview = shallowRef<Preview>()
  function clearPreview() {
    preview.value = undefined
  }
  function previewProps(value: Preview) {
    function update(node: VNode) {
      if (node.el?.classList.contains('n-dropdown-option-body--pending'))
        preview.value = value
      else if (preview.value === value)
        clearPreview()
    }
    return { onVnodeUpdated: update }
  }
  const unpinned = computed(() => options.tabs().filter(tab => !tab.pinned))
  const ranges = computed(() => {
    const tabs = options.tabs()
    const index = tabs.findIndex(tab => tab.id === targetId.value)
    const left = tabs.slice(0, index).filter(tab => !tab.pinned).map(tab => tab.id)
    const right = tabs.slice(index + 1).filter(tab => !tab.pinned).map(tab => tab.id)
    return { closeLeft: left, closeRight: right, closeOthers: [...left, ...right] }
  })
  function batch(key: keyof typeof closeIcons, ids: string[]): DropdownOption {
    return {
      key,
      icon: closeIcons[key],
      label: () => h('span', { class: 'resource-menu-batch' }, [
        t(`desktop.context.${key}`),
        h('span', { class: 'resource-menu-count' }, ids.length),
      ]),
      props: { ...previewProps({ closing: new Set(ids) }), role: 'menuitem', class: 'resource-menu-close' },
    }
  }
  function neighbor(offset: number) {
    const tab = target.value
    if (!tab)
      return
    const tabs = options.tabs()
    const adjacent = tabs[tabs.indexOf(tab) + offset]
    return adjacent && !!adjacent.pinned === !!tab.pinned ? adjacent : undefined
  }
  function moveOption(edge: 'left' | 'right'): DropdownOption {
    const left = edge === 'left'
    const adjacent = neighbor(left ? -1 : 1)
    const label = t(left ? 'desktop.context.moveLeft' : 'desktop.context.moveRight')
    return {
      key: left ? 'moveLeft' : 'moveRight',
      label,
      icon: menuIcon('tabMoveLeft', left ? undefined : '-scale-x-100'),
      disabled: !adjacent,
      props: {
        ...adjacent && previewProps({ move: { id: adjacent.id, edge } }),
        'class': left ? 'resource-menu-move resource-menu-move-left' : 'resource-menu-move',
        'role': 'menuitem',
        'aria-label': label,
        'aria-disabled': !adjacent,
      },
    }
  }
  function transfers(group: boolean): DropdownOption[] {
    const current = options.group()
    if (!current || !options.tabs().length)
      return []
    const enabled = group ? options.tabs().every(tab => tab.movable) : target.value?.movable
    const destinations = [
      ...(!group || current !== 'main' ? [{ id: 'new', title: t('desktop.context.newWindow'), icon: DetachWindowIcon }] : []),
      ...(current !== 'main' ? [{ id: 'main', title: t('desktop.context.mainPanel'), icon: ReturnToMainWindowIcon }] : []),
      ...options.windows().filter(window => window.id !== current).map(window => ({ ...window, icon: ExistingWindowIcon })),
    ]
    return destinations.filter(dest => enabled || dest.id === 'main').map(({ id, title, icon }) => ({
      key: `to:${id}`,
      label: t(group ? 'desktop.context.moveGroupTo' : 'desktop.context.moveTabTo', { title }),
      icon: menuIcon(icon),
      props: { 'role': 'menuitem', 'data-testid': `context-${group ? 'group' : 'tab'}-${id === 'new' ? 'new-window' : id === 'main' ? 'main' : `to-${id}`}` },
    }))
  }
  const entries = computed<DropdownOption[]>(() => {
    const tab = target.value
    if (!tab)
      return []
    const destinations = transfers(false)
    const { closeLeft, closeRight, closeOthers } = ranges.value
    const rows: DropdownOption[] = [{
      key: 'pin',
      label: t(tab.pinned ? 'desktop.context.unpin' : 'desktop.context.pin'),
      icon: menuIcon(tab.pinned ? 'pinOff' : 'windowPin'),
      props: { role: 'menuitem', class: 'resource-menu-pin' },
    }]
    if (neighbor(-1) || neighbor(1))
      rows.push(moveOption('left'), moveOption('right'))
    if (destinations.length)
      rows.push({ key: 'window-divider', type: 'divider' }, ...destinations)
    rows.push({ key: 'divider', type: 'divider' }, {
      key: 'close',
      label: t('desktop.context.closeCurrent'),
      icon: menuIcon(Dismiss20Regular),
      props: { ...previewProps({ closing: new Set([tab.id]) }), role: 'menuitem', class: 'resource-menu-close' },
    })
    if (closeOthers.length)
      rows.push(batch('closeOthers', closeOthers))
    if (closeLeft.length && closeRight.length)
      rows.push(batch('closeLeft', closeLeft), batch('closeRight', closeRight))
    return rows
  })
  const groupMenu = computed<ResourceGroupMenu>(() => {
    const entries = transfers(true)
    const ids = unpinned.value.map(tab => tab.id)
    if (ids.length) {
      if (entries.length || options.group() === 'main')
        entries.push({ key: 'close-divider', type: 'divider' })
      entries.push(batch('closeAll', ids))
    }
    return {
      entries,
      clearPreview,
      select(key) {
        if (key === 'closeAll' && ids.length)
          options.closeMany(ids)
        else if (key.startsWith('to:') && entries.some(entry => entry.key === key))
          options.transferGroup(key.slice(3))
      },
    }
  })
  function dismiss() {
    clearPreview()
    anchor = null
    targetId.value = null
  }
  function clickOutside(event: MouseEvent) {
    if (event.button === 2 && event.target && anchor?.contains(event.target as Node))
      return
    dismiss()
  }
  function open(id: string, event: MouseEvent | KeyboardEvent) {
    event.preventDefault()
    clearPreview()
    anchor = event.currentTarget as HTMLElement
    const rect = (anchor.closest('[data-resource-tab]') ?? anchor).getBoundingClientRect()
    const width = anchor.ownerDocument.documentElement.clientWidth
    const x = rect.left > width / 2 ? Math.min(rect.right, width - 6) : Math.max(rect.left, 6)
    position.value = { x, y: rect.bottom + 4 }
    targetId.value = id
  }
  function select(action: string) {
    const tab = target.value
    if (!tab || !entries.value.some(entry => entry.key === action && !entry.disabled))
      return
    const ids = action === 'closeOthers' || action === 'closeLeft' || action === 'closeRight' ? ranges.value[action] : []
    const adjacent = action === 'moveLeft' ? neighbor(-1) : action === 'moveRight' ? neighbor(1) : undefined
    dismiss()
    if (action.startsWith('to:'))
      options.transfer(tab.id, action.slice(3))
    else if (adjacent)
      options.move(tab.id, adjacent.id)
    else if (action === 'pin')
      options.pin(tab.id, !tab.pinned)
    else if (action === 'close')
      options.close(tab.id)
    else if (ids.length)
      options.closeMany(ids)
  }
  watch(() => options.tabs().map(tab => `${tab.id}:${!!tab.pinned}`).join('\n'), dismiss)
  return { show, position, entries, groupMenu, preview, open, dismiss, clickOutside, select }
}
