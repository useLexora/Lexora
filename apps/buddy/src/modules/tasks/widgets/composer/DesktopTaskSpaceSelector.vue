<script setup lang="ts">
import type { LocalSpace } from '@buddy-shared/spaces/spaceApi'
import type { InputInst } from 'naive-ui'

import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskSpaceInput } from '@/modules/tasks/state/task-index/typing'
import { linuxWorkspaceOf } from '@buddy-shared/spaces/linuxWorkspace'
import {
  Checkmark16Regular,
  ChevronDown16Regular,
  Edit16Regular,
  FolderAdd16Regular,
  Search16Regular,
  WindowConsole20Regular,
} from '@vicons/fluent'
import { NButton, NInput } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSpaceIcon from '@/modules/tasks/widgets/space/DesktopSpaceIcon.vue'
import { linuxTarget, spaceLocationHints } from '@/modules/tasks/widgets/space/spaceLocationHints'
import DesktopSpaceDialog from '@/modules/tasks/widgets/task-index/DesktopSpaceDialog.vue'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'

const props = defineProps<{
  bound?: boolean
  activeSpace: LocalSpace | null
  language: BuddyLocale
  spaces: ReadonlyArray<LocalSpace>
  selectDirectory: () => Promise<string | null>
  createSpace: (input: TaskSpaceInput) => Promise<boolean>
  updateSpace: (input: TaskSpaceInput & { spaceId: string }) => Promise<boolean>
}>()

const emit = defineEmits<{
  selectSpace: [spaceId: string | null]
}>()

const { t } = useBuddyI18n(() => props.language)
const panelOpen = shallowRef(false)
const spaceDialogOpen = shallowRef(false)
const editingSpace = shallowRef<LocalSpace | null>(null)
const query = shallowRef('')
const searchInput = useTemplateRef<InputInst>('searchInput')
const workspace = computed(() => linuxWorkspaceOf(props.activeSpace))
const target = computed(() => workspace.value && linuxTarget(workspace.value))
const activeSpaces = computed(() => props.spaces.filter(space => space.revokedAt === null))
const spaceHints = computed(() => spaceLocationHints(activeSpaces.value, t('desktop.wsl.local')))
const visibleSpaces = computed(() => {
  const normalizedQuery = query.value.trim().toLocaleLowerCase()
  if (!normalizedQuery)
    return activeSpaces.value
  return activeSpaces.value.filter(space => (
    space.name.toLocaleLowerCase().includes(normalizedQuery)
  ))
})
const triggerLabel = computed(() => props.activeSpace?.name ?? t('desktop.tasks.spaceSelect'))

watch(panelOpen, async (open) => {
  if (!open)
    return
  query.value = ''
  await nextTick()
  if (!props.bound)
    searchInput.value?.focus()
})

function selectSpace(spaceId: string) {
  panelOpen.value = false
  if (spaceId !== props.activeSpace?.id)
    emit('selectSpace', spaceId)
}

function clearSpace() {
  panelOpen.value = false
  emit('selectSpace', null)
}

function openSpaceDialog(space: LocalSpace | null) {
  editingSpace.value = space
  panelOpen.value = false
  spaceDialogOpen.value = true
}
function saveSpace(input: TaskSpaceInput) {
  return editingSpace.value ? props.updateSpace({ ...input, spaceId: editingSpace.value.id }) : props.createSpace(input)
}
</script>

<template>
  <div class="desktop-task-space-selector inline-flex min-w-0 flex-none items-center">
    <ContentWindowPopover
      class="buddy-raw-popover"
      raw
      :show="panelOpen"
      :show-arrow="false"
      placement="top-start" to=".buddy-app"
      trigger="click"
      @update:show="panelOpen = $event"
    >
      <template #trigger="triggerProps">
        <ContentWindowTooltip :disabled="panelOpen">
          <template #trigger>
            <NButton
              class="desktop-task-space-selector__trigger" :class="{ 'is-remote': target }" v-bind="triggerProps"
              quaternary
              size="small"
              aria-haspopup="dialog"
              :aria-label="triggerLabel"
              :aria-expanded="panelOpen"
            >
              <DesktopSpaceIcon class="desktop-task-space-selector__icon" :icon="activeSpace?.icon" :icon-color="activeSpace?.iconColor" :size="16" />
              <span class="desktop-task-space-selector__label">{{ triggerLabel }}</span>
              <small v-if="target" class="desktop-task-space-selector__environment">{{ target.kind.toUpperCase() }}</small>
              <DesktopIcon
                class="desktop-task-space-selector__chevron"
                :class="{ 'is-open': panelOpen }"
                :component="ChevronDown16Regular"
                :size="16"
              />
            </NButton>
          </template>
          {{ triggerLabel }}
        </ContentWindowTooltip>
      </template>

      <section
        class="max-w-[calc(100vw_-_2rem)] overflow-hidden border-1 border-solid border-border rounded-menu bg-raised shadow-overlay text-strong p-[8px]"
        :class="target ? 'w-[17.75rem]' : 'w-[12rem]'"
        role="dialog"
        :aria-label="t('desktop.tasks.spaceSelect')"
      >
        <div v-if="target && workspace && activeSpace" class="mb-1 grid gap-1 border-b border-border px-2 pb-2 pt-1">
          <strong class="flex min-w-0 items-center gap-2 text-[13px] font-550">
            <DesktopIcon class="shrink-0" :component="target.kind === 'ssh' ? SshHostIcon : WindowConsole20Regular" :size="16" /><span class="min-w-0 break-words">{{ target.name }} · {{ workspace.user }}</span>
          </strong>
          <code class="break-all font-mono text-[12px] text-muted">{{ activeSpace.primaryDirectory?.root }}</code>
        </div>
        <template v-if="!bound">
          <div class="desktop-task-space-selector__search pb-[5px]">
            <NInput
              ref="searchInput"
              v-model:value="query"
              clearable
              size="small"
              :placeholder="t('desktop.tasks.spaceSearch')"
            >
              <template #prefix>
                <DesktopIcon class="desktop-task-space-selector__icon" :component="Search16Regular" :size="16" />
              </template>
            </NInput>
          </div>

          <div class="desktop-task-space-selector__spaces grid max-h-[calc(var(--buddy-menu-row-height)_*_5_+_var(--buddy-menu-row-gap)_*_4)] content-start overflow-y-auto gap-menu-gap" role="listbox">
            <button
              v-for="space in visibleSpaces"
              :key="space.id"
              class="desktop-task-space-selector__space"
              :class="{ 'is-selected': activeSpace?.id === space.id }"
              type="button"
              role="option"
              :aria-selected="activeSpace?.id === space.id"
              @click="selectSpace(space.id)"
            >
              <DesktopSpaceIcon class="desktop-task-space-selector__icon" :icon="space.icon" :icon-color="space.iconColor" :size="16" />
              <span>{{ space.name }} <small v-if="spaceHints.has(space.id) || linuxWorkspaceOf(space)" class="text-muted">{{ spaceHints.get(space.id) ?? (space.ssh ? 'SSH' : 'WSL') }}</small></span>
              <DesktopIcon
                v-if="activeSpace?.id === space.id"
                class="desktop-task-space-selector__icon"
                :component="Checkmark16Regular"
                :size="16"
              />
            </button>
            <span v-if="!visibleSpaces.length" class="grid place-items-center text-muted text-[0.72rem] min-h-menu-row">
              {{ t('desktop.tasks.spaceSearchEmpty') }}
            </span>
          </div>

          <div class="h-[1px] bg-border my-[5px] mx-[6px]" role="separator" />
        </template>
        <button v-if="bound && activeSpace && target" class="desktop-task-space-selector__action grid-cols-[var(--buddy-menu-icon-size)_minmax(0,_1fr)]" type="button" @click="openSpaceDialog(activeSpace)">
          <DesktopIcon :component="Edit16Regular" :size="16" /><span>{{ t('desktop.tasks.editSpaceTitle') }}</span>
        </button>
        <button class="desktop-task-space-selector__action desktop-task-space-selector__create grid-cols-[var(--buddy-menu-icon-size)_minmax(0,_1fr)]" type="button" @click="openSpaceDialog(null)">
          <DesktopIcon class="desktop-task-space-selector__icon" :component="FolderAdd16Regular" :size="16" />
          <span>{{ t('desktop.tasks.createSpaceTitle') }}</span>
        </button>
        <template v-if="!bound && activeSpace">
          <div class="h-[1px] bg-border my-[5px] mx-[6px]" role="separator" />
          <button
            class="desktop-task-space-selector__action desktop-task-space-selector__clear grid-cols-[var(--buddy-menu-icon-size)_minmax(0,_1fr)]"
            type="button"
            @click="clearSpace"
          >
            <DesktopIcon class="desktop-task-space-selector__icon" name="spaceNone" />
            <span>{{ t('desktop.tasks.spaceNone') }}</span>
          </button>
        </template>
      </section>
    </ContentWindowPopover>

    <DesktopSpaceDialog
      v-model:show="spaceDialogOpen"
      :language="language"
      :space="editingSpace"
      :select-directory="selectDirectory"
      :save="saveSpace"
    />
  </div>
</template>

<style scoped lang="scss">
.desktop-task-space-selector__trigger {
  width: var(--composer-space-width, auto);
  max-width: var(--composer-space-max-width, 14rem);
  padding-inline: var(--composer-space-padding, 10px);
  font-size: var(--composer-toolbar-font-size, 13px);
  min-width: 0;
  height: var(--buddy-composer-control-height);
  border-radius: var(--buddy-composer-control-radius);
  background-color: transparent;
  color: var(--buddy-text-secondary);
  transition:
    background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing),
    color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  &.is-remote {
    background: var(--buddy-accent-surface-subtle);
    color: var(--buddy-accent-text);
  }

  &.n-button:not(.n-button--disabled):hover,
  &.n-button:not(.n-button--disabled):focus-visible {
    background-color: var(--buddy-accent-surface-subtle);
    color: var(--buddy-text-strong);
  }

  &.n-button:not(.n-button--disabled)[aria-expanded='true'] {
    background-color: var(--buddy-accent-surface);
    color: var(--buddy-text-strong);
  }

  &:focus-visible {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }

  :deep(.n-button__content) {
    min-width: 0;
    gap: var(--composer-space-gap, 0.3rem);
  }

  span {
    overflow: hidden;
    min-width: 0;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.desktop-task-space-selector__environment {
  border-inline-start: 1px solid var(--buddy-accent-border);
  padding-inline-start: 6px;
  font-size: 11px;
}

.desktop-task-space-selector__environment,
.desktop-task-space-selector__label,
.desktop-task-space-selector__chevron {
  display: var(--composer-space-label-display, inline);
}

.desktop-task-space-selector__chevron {
  flex: none;
  font-size: 14px;
  transition: transform 120ms ease;

  &.is-open {
    transform: rotate(180deg);
  }
}

.desktop-task-space-selector__search :deep(.n-input) {
  border-radius: var(--buddy-radius-micro);
}

.desktop-task-space-selector__spaces {
  scrollbar-color: var(--buddy-border-strong) transparent;
  scrollbar-width: thin;

  &::-webkit-scrollbar {
    width: 0.35rem;
  }

  &::-webkit-scrollbar-thumb {
    border-radius: 999px;
    background: var(--buddy-border-strong);
  }

  &::-webkit-scrollbar-track {
    background: transparent;
  }

  &::-webkit-scrollbar-button {
    display: none;
  }
}

.desktop-task-space-selector__space,
.desktop-task-space-selector__action {
  display: grid;
  width: 100%;
  min-width: 0;
  height: var(--buddy-menu-row-height);
  grid-template-columns: var(--buddy-menu-icon-size) minmax(0, 1fr) var(--buddy-menu-icon-size);
  align-items: center;
  gap: 7px;
  border: 0;
  border-radius: var(--buddy-menu-item-radius);
  background: transparent;
  color: var(--buddy-text-primary);
  cursor: pointer;
  font: inherit;
  font-size: var(--buddy-sidebar-space-font-size);
  padding: 0 7px;
  text-align: left;
  transition:
    background-color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing),
    color var(--buddy-motion-state-duration) var(--buddy-motion-state-easing);

  > span {
    overflow: hidden;
    min-width: 0;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &:hover {
    background: var(--buddy-nav-hover);
    color: var(--buddy-text-strong);
  }

  &:focus-visible {
    background: var(--buddy-nav-hover);
    color: var(--buddy-text-strong);
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }
}

.desktop-task-space-selector__space.is-selected {
  background: var(--buddy-nav-selected);
  color: var(--buddy-nav-foreground);
  font-weight: 600;
}

.desktop-task-space-selector__space.is-selected:hover {
  background: var(--buddy-nav-pressed);
  color: var(--buddy-nav-foreground);
}

.desktop-task-space-selector__space.is-selected:focus-visible {
  background: var(--buddy-nav-selected);
  color: var(--buddy-nav-foreground);
}

.desktop-task-space-selector__icon {
  width: var(--buddy-menu-icon-size);
  height: var(--buddy-menu-icon-size);
  font-size: var(--buddy-menu-icon-size);
}
</style>
