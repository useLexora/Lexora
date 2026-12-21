<script setup lang="ts">
import type { LinuxDirectoryPage } from '@buddy-shared/spaces/linuxWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { linuxChildPath, linuxParentPath } from '@buddy-shared/spaces/linuxWorkspace'
import { ArrowUp16Regular, Checkmark16Regular, ChevronRight16Regular, Edit16Regular, Home16Regular } from '@vicons/fluent'
import { NButton, NInput, NSpin } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import FolderIcon from '@/shared/ui/file-icon/FolderIcon.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ page: LinuxDirectoryPage, selected: string | null, language: BuddyLocale, busy: boolean, slow: boolean, disabled: boolean }>()
const emit = defineEmits<{ browse: [path: string], addressed: [path: string], select: [path: string], more: [] }>()
const { t } = useBuddyI18n(() => props.language)
const editing = shallowRef(false)
const address = shallowRef('')
const field = useTemplateRef<InstanceType<typeof NInput>>('field')
const editButton = useTemplateRef<InstanceType<typeof NButton>>('editButton')
const trail = useTemplateRef<HTMLElement>('trail')
const locked = computed(() => props.disabled || props.busy)
const list = useTemplateRef<HTMLElement>('list')
const crumbs = computed(() => {
  const { path, workspace: { home } } = props.page
  const inHome = path === home || (home !== '/' && path.startsWith(`${home}/`))
  const base = inHome ? home : '/'
  const result = [{ path: base, name: inHome ? '~' : '/' }]
  for (const name of path.slice(base.length).split('/').filter(Boolean))
    result.push({ name, path: linuxChildPath(result[result.length - 1]!.path, name) })
  return result
})
watch(() => props.page.path, () => {
  editing.value = false
  if (list.value)
    list.value.scrollTop = 0
}, { flush: 'post' })
watch([() => props.page.path, trail], () => {
  if (trail.value)
    trail.value.scrollLeft = trail.value.scrollWidth
}, { flush: 'post', immediate: true })
async function edit() {
  if (locked.value)
    return
  editing.value = true
  address.value = props.page.path
  await nextTick()
  field.value?.focus()
  field.value?.select()
}
async function cancelEdit() {
  editing.value = false
  await nextTick()
  editButton.value?.$el.focus()
}
function onAddressKeydown(event: KeyboardEvent) {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape'))
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Escape')
    void cancelEdit()
  else
    submit()
}
function submit() {
  if (address.value && !locked.value) {
    editing.value = false
    emit('addressed', address.value)
  }
}
</script>

<template>
  <div class="linux-browser wsl-browser overflow-hidden rounded-menu border border-solid border-border-strong bg-raised" :aria-busy="busy" @keydown.ctrl.l.prevent="edit">
    <div class="flex min-h-[37px] items-center gap-1 border-b border-border bg-subtle py-[3px] pl-2 pr-[5px]">
      <template v-if="editing">
        <NInput ref="field" v-model:value="address" size="small" class="min-w-0 flex-1 font-mono" :input-props="{ 'aria-label': t('desktop.wsl.path') }" @keydown="onAddressKeydown" />
        <NButton quaternary size="small" @click="submit">
          {{ t('desktop.wsl.go') }}
        </NButton>
      </template>
      <template v-else>
        <nav ref="trail" class="wsl-browser__crumbs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap" :aria-label="t('desktop.wsl.path')">
          <template v-for="(crumb, index) in crumbs" :key="crumb.path">
            <span v-if="index && crumbs[index - 1]?.name !== '/'" class="text-muted" aria-hidden="true">/</span>
            <button type="button" class="wsl-browser__crumb" :aria-current="crumb.path === page.path ? 'location' : undefined" :disabled="locked" @click="crumb.path === page.path ? emit('select', page.path) : emit('browse', crumb.path)">
              <DesktopIcon v-if="!index && crumb.name === '~'" :component="Home16Regular" :size="15" />
              {{ crumb.name }}
            </button>
          </template>
        </nav>
        <NSpin v-if="slow" :size="14" role="status" :aria-label="t('alias' in page.workspace ? 'desktop.ssh.connecting' : 'desktop.wsl.connecting')" />
        <NButton v-if="page.path === page.workspace.home && page.path !== '/'" class="buddy-icon-button shrink-0" quaternary size="small" :aria-label="t('desktop.wsl.parent')" :disabled="locked" @click="emit('browse', linuxParentPath(page.path))">
          <DesktopIcon :component="ArrowUp16Regular" :size="15" />
        </NButton>
        <NButton ref="editButton" class="buddy-icon-button shrink-0" quaternary size="small" :aria-label="t('desktop.wsl.enterPath')" :disabled="locked" @click="edit">
          <DesktopIcon :component="Edit16Regular" :size="16" />
        </NButton>
      </template>
    </div>
    <div ref="list" class="wsl-browser__list min-h-[min(148px,26vh)] max-h-[min(270px,40vh)] overflow-y-auto overscroll-contain p-[5px]">
      <div v-for="name in page.directories" :key="name" class="wsl-browser__row" :class="{ 'is-selected': selected === linuxChildPath(page.path, name) }">
        <button type="button" class="wsl-browser__folder" :disabled="locked" :aria-pressed="selected === linuxChildPath(page.path, name)" @click="emit('select', linuxChildPath(page.path, name))" @dblclick="emit('browse', linuxChildPath(page.path, name))" @keydown.right.prevent="emit('browse', linuxChildPath(page.path, name))">
          <FolderIcon class="h-4 w-4" :name="linuxChildPath(page.path, name)" />
          <span class="truncate">{{ name }}</span>
          <DesktopIcon v-if="selected === linuxChildPath(page.path, name)" class="ml-auto shrink-0 text-accent" :component="Checkmark16Regular" :size="15" />
        </button>
        <NButton class="buddy-icon-button shrink-0" quaternary size="small" :aria-label="t('desktop.wsl.openFolder', { name })" :disabled="locked" @click="emit('browse', linuxChildPath(page.path, name))">
          <DesktopIcon :component="ChevronRight16Regular" :size="14" />
        </NButton>
      </div>
      <NButton v-if="page.nextOffset !== null" quaternary size="small" :disabled="locked" @click="emit('more')">
        {{ t('desktop.wsl.moreFolders') }}
      </NButton>
      <span v-if="!page.directories.length" class="block p-4 text-center text-[13px] text-muted">{{ t('desktop.wsl.emptyFolder') }}</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
.wsl-browser {
  font-size: 13px;

  button:focus-visible {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }
}

.wsl-browser__crumbs,
.wsl-browser__list {
  scrollbar-width: thin;
}

.wsl-browser__crumb,
.wsl-browser__folder {
  display: inline-flex;
  align-items: center;
  border: 0;
  border-radius: var(--buddy-menu-item-radius);
  background: transparent;
  color: inherit;
  cursor: pointer;

  &:disabled {
    cursor: default;
  }
}

.wsl-browser__crumb {
  gap: 6px;
  padding: 2px 4px;
  color: var(--buddy-text-secondary);
  font: 13px/1.6 var(--buddy-font-mono);

  &:hover:enabled {
    background: var(--buddy-state-hover);
    color: var(--buddy-accent-text);
  }

  &[aria-current] {
    color: var(--buddy-text-strong);
    font-weight: 600;
  }
}

.wsl-browser__row {
  display: flex;
  align-items: center;
  min-height: 35px;
  padding-right: 2px;
  border: 1px solid transparent;
  border-radius: var(--buddy-menu-item-radius);

  &:hover {
    background: var(--buddy-surface-subtle);
  }

  &.is-selected {
    color: var(--buddy-accent-text);
    border-color: var(--buddy-accent-border);
    background: var(--buddy-accent-surface);
    font-weight: 600;
  }
}

.wsl-browser__folder {
  flex: 1;
  min-width: 0;
  min-height: 33px;
  gap: 10px;
  padding: 3px 10px;
  font: inherit;
  font-family: var(--buddy-font-mono);
  font-size: 14px;
  text-align: start;
}
</style>
