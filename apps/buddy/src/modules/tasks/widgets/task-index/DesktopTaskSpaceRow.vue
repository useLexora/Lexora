<script setup lang="ts">
import type { TaskAttentionMessageType } from '@buddy-electron/shared/desktopApi'
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { DropdownOption } from 'naive-ui'

import type { TaskActivity } from '../../contracts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { DesktopTaskPinnedDropPosition } from '@/modules/tasks/widgets/task-index/taskPinnedItems'
import type { TaskSpaceMenuAction } from '@/modules/tasks/widgets/task-index/useTaskIndexManagement'
import { DEFAULT_TASK_ATTENTION_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import {
  ChevronDown16Regular,
  ChevronRight16Regular,
  FolderOpen20Regular,
  MoreHorizontal20Regular,
} from '@vicons/fluent'
import { usePreferredReducedMotion } from '@vueuse/core'
import { NDropdown } from 'naive-ui'
import { computed, h, onScopeDispose, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopOverflowingLabel from '@/modules/tasks/widgets/task-index/DesktopOverflowingLabel.vue'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useOptionalDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SkillIcon from '@/shared/ui/icon/SkillIcon.vue'
import { taskAttentionColor } from '@/shared/ui/taskAttention'
import DesktopSpaceIcon from '../space/DesktopSpaceIcon.vue'
import DesktopTaskActivity from './DesktopTaskActivity.vue'
import { useTaskHistoryDrag } from './useTaskHistoryDrag'

const props = defineProps<{
  dragging?: boolean
  dropPosition?: DesktopTaskPinnedDropPosition
  expanded: boolean
  language: BuddyLocale
  locationHint?: string
  pinMode: 'pin' | 'unpin'
  space: LocalSpace
  reorderable?: boolean
  reorderTarget?: boolean
  activity?: TaskActivity
  attentionKinds?: readonly TaskAttentionMessageType[]
}>()
const emit = defineEmits<{
  dragEnd: []
  dragOver: [position: DesktopTaskPinnedDropPosition | null]
  dragStart: []
  drop: [position: DesktopTaskPinnedDropPosition]
  menu: [action: TaskSpaceMenuAction]
  pin: []
  toggle: []
}>()
const { t } = useBuddyI18n(() => props.language)
const router = useRouter()
const menuOptions = computed<DropdownOption[]>(() => [
  {
    icon: () => h(DesktopIcon, { name: 'navigationTask', size: 14 }),
    key: 'new-task',
    label: t('desktop.tasks.newTask'),
  },
  {
    icon: () => h(DesktopIcon, { component: FolderOpen20Regular, size: 14 }),
    key: 'open-directory',
    label: t('desktop.tasks.openSpaceWorkingDirectory'),
    show: Boolean(props.space.primaryDirectory && !props.space.ssh),
  },
  { key: 'task-management-divider', type: 'divider' },
  {
    icon: () => h(DesktopIcon, { component: SkillIcon, size: 14 }),
    key: 'skills',
    label: t('desktop.skills.manage'),
  },
  {
    icon: () => h(DesktopIcon, { name: 'edit', size: 14 }),
    key: 'edit',
    label: t('common.edit'),
  },
  {
    icon: () => h(DesktopIcon, { name: 'delete', size: 14 }),
    key: 'delete',
    label: t('common.delete'),
  },
])
const menuThemeOverrides = {
  fontSizeSmall: '13px',
  optionIconPrefixWidthSmall: '28px',
  optionSuffixWidthSmall: '12px',
}
const showActivity = computed(() => !props.expanded && props.activity && props.activity !== 'idle')
const pinLabel = computed(() => props.pinMode === 'pin'
  ? t('desktop.tasks.pin')
  : t('desktop.tasks.unpin'))

const ATTENTION_CYCLE_MS = 1600
const desktopUi = useOptionalDesktopUi()
const taskPreferences = computed(() => desktopUi?.chat.value.taskAttention ?? DEFAULT_TASK_ATTENTION_PREFERENCES)
const reducedMotion = usePreferredReducedMotion()
const attentionColors = computed(() => (props.attentionKinds ?? []).map(kind => taskAttentionColor(taskPreferences.value[kind].color)))
const attentionCycle = shallowRef(0)
let attentionTimer: ReturnType<typeof setInterval> | undefined
function stopAttentionCycle() {
  if (attentionTimer !== undefined) {
    clearInterval(attentionTimer)
    attentionTimer = undefined
  }
}
// Several folded tasks can pulse for different kinds; each breathing cycle then shows the next colour in priority order.
watch([attentionColors, reducedMotion], ([colors, motion]) => {
  stopAttentionCycle()
  attentionCycle.value = 0
  if (colors.length > 1 && motion !== 'reduce') {
    attentionTimer = setInterval(() => {
      attentionCycle.value = (attentionCycle.value + 1) % colors.length
    }, ATTENTION_CYCLE_MS)
  }
}, { immediate: true })
onScopeDispose(stopAttentionCycle)
const activeAttentionColor = computed(() => attentionColors.value.length
  ? attentionColors.value[attentionCycle.value % attentionColors.value.length]
  : null)

function handleMenuAction(action: string | number): void {
  if (action === 'skills') {
    void router.push(desktopRouteLocations.skills(props.space.id))
    return
  }
  if (action === 'new-task' || action === 'open-directory' || action === 'edit' || action === 'delete')
    emit('menu', action)
}

// 右键空间行弹出与“更多”相同的菜单；位置单独保存，关闭时才会在原位消失。
const contextMenuOpen = shallowRef(false)
const contextMenuPosition = shallowRef({ x: 0, y: 0 })
function openContextMenu(event: MouseEvent): void {
  contextMenuPosition.value = { x: event.clientX, y: event.clientY }
  contextMenuOpen.value = true
}
function handleContextMenuAction(action: string | number): void {
  contextMenuOpen.value = false
  handleMenuAction(action)
}

const dragId = useId()
const element = useTemplateRef<HTMLElement>('row')
const handle = useTemplateRef<HTMLElement>('handle')
useTaskHistoryDrag({
  id: () => dragId,
  element: computed(() => props.reorderable ? element.value : null),
  handle: computed(() => props.reorderable ? handle.value : null),
  type: 'pinned-space',
  data: () => ({ title: props.space.name }),
  disabled: () => !props.reorderable,
  reorderable: () => !!props.reorderable,
  reorderTarget: () => !!props.reorderTarget,
  start: () => emit('dragStart'),
  end: () => emit('dragEnd'),
  over: position => emit('dragOver', position),
  drop: position => emit('drop', position),
})
</script>

<template>
  <div
    ref="row"
    class="desktop-task-space-row relative flex h-[var(--buddy-task-sidebar-row-height)] min-w-0 items-center rounded-[var(--buddy-task-sidebar-state-radius)] hover:bg-nav-hover"
    :class="{
      'is-attention': attentionColors.length > 0,
      'is-dragging': dragging,
      'is-drop-after': dropPosition === 'after',
      'is-drop-before': dropPosition === 'before',
      'is-reorderable': reorderable,
    }"
    :style="activeAttentionColor ? { '--task-attention-color': activeAttentionColor } : undefined"
    :data-attention-kinds="attentionColors.length ? attentionKinds?.join(' ') : undefined"
    @contextmenu.prevent="openContextMenu"
  >
    <span v-if="attentionColors.length" class="desktop-task-space-row__attention" aria-hidden="true" />
    <NDropdown
      trigger="manual"
      placement="bottom-start"
      size="small"
      :show="contextMenuOpen"
      :x="contextMenuPosition.x"
      :y="contextMenuPosition.y"
      :options="menuOptions"
      :theme-overrides="menuThemeOverrides"
      @clickoutside="contextMenuOpen = false"
      @select="handleContextMenuAction"
    />
    <button
      ref="handle"
      class="desktop-task-space-row__name flex min-w-0 flex-1 items-center gap-1 text-fg text-[length:var(--buddy-sidebar-space-font-size)] [font-weight:var(--buddy-sidebar-space-font-weight)] leading-[20px] py-0 px-[0.375rem] text-left focus-visible:rounded-[var(--buddy-task-sidebar-state-radius)] focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-focus focus-visible:outline-offset-[-1px]"
      type="button"
      :aria-expanded="expanded"
      @click="emit('toggle')"
    >
      <DesktopIcon
        class="desktop-task-space-row__chevron"
        :component="expanded ? ChevronDown16Regular : ChevronRight16Regular"
      />
      <DesktopSpaceIcon
        class="desktop-task-space-row__folder"
        :icon="space.icon"
        :icon-color="space.iconColor"
      />
      <DesktopOverflowingLabel :paused="dragging" :text="space.name" />
      <small v-if="locationHint" class="max-w-2/5 truncate text-[11px] text-muted" :title="locationHint">{{ locationHint }}</small>
    </button>
    <div class="desktop-task-space-row__actions flex flex-none items-center gap-[var(--buddy-task-sidebar-action-gap)] opacity-0 pr-[var(--buddy-task-sidebar-action-inset)] pointer-events-none">
      <NDropdown
        trigger="click"
        placement="bottom-start"
        size="small"
        :options="menuOptions"
        :theme-overrides="menuThemeOverrides"
        @select="handleMenuAction"
      >
        <button
          class="desktop-task-space-row__action ui-focus-ring"
          type="button"
          :aria-label="t('desktop.tasks.moreActions')"
        >
          <DesktopIcon :component="MoreHorizontal20Regular" />
        </button>
      </NDropdown>
      <button
        class="desktop-task-space-row__action desktop-task-space-row__pin ui-focus-ring"
        type="button"
        :aria-label="pinLabel"
        :aria-pressed="pinMode === 'unpin'"
        @click="emit('pin')"
      >
        <DesktopIcon :name="pinMode === 'pin' ? 'windowPin' : 'pinOff'" :size="16" />
      </button>
    </div>
    <DesktopTaskActivity
      v-if="showActivity && activity"
      class="desktop-task-space-row__activity absolute top-[50%] right-[var(--buddy-task-sidebar-action-inset)] grid w-[var(--buddy-task-sidebar-action-size)] h-[var(--buddy-task-sidebar-action-size)] place-items-center"
      :class="activity === 'running' ? 'text-muted' : ''"
      :activity="activity"
      :language="language"
    />
  </div>
</template>

<style scoped lang="scss">
.desktop-task-space-row {
  isolation: isolate;
  transition: background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  &.is-attention {
    .desktop-task-space-row__name,
    .desktop-task-space-row__name small,
    .desktop-task-space-row__activity,
    .desktop-task-space-row__action {
      color: var(--buddy-text-strong);
    }
  }

  &.is-reorderable {
    cursor: grab;
  }

  &.is-dragging {
    opacity: 0.48;
  }

  &.is-drop-before::before,
  &.is-drop-after::after {
    position: absolute;
    z-index: 1;
    right: 0;
    left: 0;
    height: 2px;
    background: var(--buddy-accent-solid);
    content: '';
    pointer-events: none;
  }

  &.is-drop-before::before {
    top: 0;
  }

  &.is-drop-after::after {
    bottom: 0;
  }
}

.desktop-task-space-row__attention {
  position: absolute;
  z-index: -1;
  inset: 0;
  border-radius: inherit;
  background: color-mix(in srgb, var(--task-attention-color, var(--buddy-accent-solid)) 32%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--task-attention-color, var(--buddy-accent-solid)) 65%, var(--buddy-accent-border));
  opacity: 0.16;
  pointer-events: none;
  animation: desktop-task-space-attention 1.6s ease-in-out infinite;
}

@keyframes desktop-task-space-attention {
  0%, 100% { opacity: 0.16; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .desktop-task-space-row__attention {
    opacity: 0.7;
    animation: none;
  }
}

button {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.desktop-task-space-row__name {
  .desktop-overflow-label {
    flex: 1;
  }
}

.desktop-task-space-row__chevron,
.desktop-task-space-row__folder {
  flex: none;
}

.desktop-task-space-row__chevron {
  font-size: 14px;
}

.desktop-task-space-row__folder {
  font-size: 16px;
  margin-right: 0.0625rem;
}

.desktop-task-space-row:hover .desktop-task-space-row__actions,
.desktop-task-space-row:has(:focus-visible) .desktop-task-space-row__actions {
  opacity: 1;
  pointer-events: auto;
}

.desktop-task-space-row__activity {
  transform: translateY(-50%);
}

.desktop-task-space-row:hover .desktop-task-space-row__activity,
.desktop-task-space-row:has(:focus-visible) .desktop-task-space-row__activity {
  opacity: 0;
}

.desktop-task-space-row__action {
  display: grid;
  width: var(--buddy-task-sidebar-action-size);
  height: var(--buddy-task-sidebar-action-size);
  flex: none;
  place-items: center;
  padding: 0;
  border-radius: var(--buddy-icon-button-radius);
  color: var(--buddy-text-secondary);
  line-height: 1;
  transition:
    background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing),
    color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  .n-icon {
    display: flex;
    font-size: 16px;
  }

  &:hover {
    background: var(--buddy-nav-hover);
    color: var(--buddy-text-strong);
  }
}

.desktop-task-space-row__pin {
  color: var(--buddy-text-muted);

  &[aria-pressed='true'] {
    color: var(--buddy-accent-solid);
  }
}
</style>
