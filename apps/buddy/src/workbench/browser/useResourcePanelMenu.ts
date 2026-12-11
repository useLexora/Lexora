import type { DropdownOption } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { computed, h, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { DetachWindowIcon, ExistingWindowIcon, ReturnToMainWindowIcon } from '@/shared/ui/icon/windowTransferIcons'

interface MenuTab { id: string, pinned?: boolean, movable?: boolean }
type CloseAction = 'closeOthers' | 'closeLeft' | 'closeRight' | 'closeAll'
const closeActions: CloseAction[] = ['closeOthers', 'closeLeft', 'closeRight', 'closeAll']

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
  function targets(action: CloseAction) {
    const tabs = options.tabs()
    const index = tabs.findIndex(tab => tab.id === targetId.value)
    if (index < 0)
      return []
    return tabs.filter((tab, i) => !tab.pinned && (action === 'closeAll'
      || (action === 'closeOthers' && i !== index)
      || (action === 'closeLeft' && i < index)
      || (action === 'closeRight' && i > index))).map(tab => tab.id)
  }
  function neighbor(offset: number) {
    const tab = target.value
    if (!tab)
      return
    const tabs = options.tabs()
    const adjacent = tabs[tabs.indexOf(tab) + offset]
    return adjacent && !!adjacent.pinned === !!tab.pinned ? adjacent : undefined
  }
  function transfers(): DropdownOption[] {
    const current = options.group()
    if (!current)
      return []
    const destinations = [
      { id: 'new', title: t('desktop.context.newWindow'), icon: DetachWindowIcon },
      ...(current !== 'main' ? [{ id: 'main', title: t('desktop.context.mainPanel'), icon: ReturnToMainWindowIcon }] : []),
      ...options.windows().filter(window => window.id !== current).map(window => ({ ...window, icon: ExistingWindowIcon })),
    ]
    function entries(group: boolean) {
      const enabled = group ? options.tabs().every(tab => tab.movable) : target.value?.movable
      return destinations.map(({ id, title, icon }) => ({
        key: `${group ? 'group' : 'tab'}:${id}`,
        label: t(group ? 'desktop.context.moveGroupTo' : 'desktop.context.moveTabTo', { title }),
        icon: () => h(DesktopIcon, { 'aria-hidden': true, 'component': icon }),
        disabled: id !== 'main' && !enabled,
        props: { 'role': 'menuitem', 'title': id === 'main' || enabled ? undefined : t('desktop.context.moveUnsupported'), 'data-testid': `context-${group ? 'group' : 'tab'}-${id === 'new' ? 'new-window' : id === 'main' ? 'main' : `to-${id}`}` },
      }))
    }
    return [{ key: 'window-divider', type: 'divider' }, ...entries(false), ...(options.tabs().length > 1 ? entries(true) : [])]
  }
  const entries = computed<DropdownOption[]>(() => [
    { key: 'pin', label: t(target.value?.pinned ? 'desktop.context.unpin' : 'desktop.context.pin') },
    { key: 'moveLeft', label: t('desktop.context.moveLeft'), disabled: !neighbor(-1) },
    { key: 'moveRight', label: t('desktop.context.moveRight'), disabled: !neighbor(1) },
    ...transfers(),
    { key: 'divider', type: 'divider' },
    { key: 'close', label: t('desktop.context.close') },
    ...closeActions.map(action => ({ key: action, label: t(`desktop.context.${action}`), disabled: !targets(action).length })),
  ])
  function dismiss() {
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
    anchor = event.currentTarget as HTMLElement
    if ('key' in event) {
      const rect = anchor.getBoundingClientRect()
      position.value = { x: rect.left, y: rect.bottom }
    }
    else {
      position.value = { x: event.clientX, y: event.clientY }
    }
    targetId.value = id
  }
  function select(action: string) {
    const tab = target.value
    if (!tab)
      return
    const ids = closeActions.includes(action as CloseAction) ? targets(action as CloseAction) : []
    const adjacent = action === 'moveLeft' ? neighbor(-1) : action === 'moveRight' ? neighbor(1) : undefined
    dismiss()
    if (action.startsWith('tab:') && (action === 'tab:main' || tab.movable))
      options.transfer(tab.id, action.slice(4))
    else if (action.startsWith('group:') && (action === 'group:main' || options.tabs().every(tab => tab.movable)))
      options.transferGroup(action.slice(6))
    else if (adjacent)
      options.move(tab.id, adjacent.id)
    else if (action === 'pin')
      options.pin(tab.id, !tab.pinned)
    else if (action === 'close')
      options.close(tab.id)
    else if (ids.length)
      options.closeMany(ids)
  }
  watch(() => options.tabs().map(tab => tab.id).join('\n'), dismiss)
  return { show, position, entries, open, dismiss, clickOutside, select }
}
