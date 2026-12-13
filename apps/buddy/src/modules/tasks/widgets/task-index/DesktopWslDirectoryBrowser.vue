<script setup lang="ts">
import type { WslDirectoryPage } from '@buddy-shared/spaces/wslWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { wslChildPath, wslParentPath } from '@buddy-shared/spaces/wslWorkspace'
import { ArrowUp16Regular, Checkmark16Regular, ChevronRight16Regular, Edit16Regular, Folder16Regular, FolderOpen16Regular, Home16Regular } from '@vicons/fluent'
import { NButton, NInput, NSpin } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{ page: WslDirectoryPage, selected: string | null, language: BuddyLocale, busy: boolean, slow: boolean, disabled: boolean }>()
const emit = defineEmits<{ browse: [path: string], addressed: [path: string], select: [path: string], more: [] }>()
const { t } = useBuddyI18n(() => props.language)
const editing = shallowRef(false)
const address = shallowRef('')
const field = useTemplateRef<InstanceType<typeof NInput>>('field')
const editButton = useTemplateRef<HTMLButtonElement>('editButton')
const trail = useTemplateRef<HTMLElement>('trail')
const locked = computed(() => props.disabled || props.busy)
const list = useTemplateRef<HTMLElement>('list')
const crumbs = computed(() => {
  const { path, workspace: { home } } = props.page
  const inHome = path === home || (home !== '/' && path.startsWith(`${home}/`))
  const base = inHome ? home : '/'
  const result = [{ path: base, name: inHome ? '~' : '/' }]
  for (const name of path.slice(base.length).split('/').filter(Boolean))
    result.push({ name, path: wslChildPath(result[result.length - 1]!.path, name) })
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
  editButton.value?.focus()
}
function submit() {
  if (address.value && !locked.value) {
    editing.value = false
    emit('addressed', address.value)
  }
}
</script>

<template>
  <div class="wsl-browser overflow-hidden rounded-menu border border-solid border-border-strong bg-raised" :aria-busy="busy" @keydown.ctrl.l.prevent="edit">
    <div class="flex min-h-[37px] items-center gap-1 border-b border-border bg-subtle py-[3px] pl-2 pr-[5px]">
      <template v-if="editing">
        <NInput ref="field" v-model:value="address" size="small" class="min-w-0 flex-1 font-mono" :input-props="{ 'aria-label': t('desktop.wsl.path') }" @keydown.enter.prevent.stop="submit" @keydown.esc.prevent.stop="cancelEdit" />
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
        <NSpin v-if="slow" :size="14" role="status" :aria-label="t('desktop.wsl.connecting')" />
        <button v-if="page.path === page.workspace.home && page.path !== '/'" class="wsl-browser__icon" type="button" :aria-label="t('desktop.wsl.parent')" :disabled="locked" @click="emit('browse', wslParentPath(page.path))">
          <DesktopIcon :component="ArrowUp16Regular" :size="15" />
        </button>
        <button ref="editButton" class="wsl-browser__icon" type="button" :aria-label="t('desktop.wsl.enterPath')" :disabled="locked" @click="edit">
          <DesktopIcon :component="Edit16Regular" :size="16" />
        </button>
      </template>
    </div>
    <div ref="list" class="wsl-browser__list min-h-[min(148px,26vh)] max-h-[min(270px,40vh)] overflow-y-auto overscroll-contain p-[5px]">
      <div v-for="name in page.directories" :key="name" class="wsl-browser__row" :class="{ 'is-selected': selected === wslChildPath(page.path, name) }">
        <button type="button" class="wsl-browser__folder" :disabled="locked" :aria-pressed="selected === wslChildPath(page.path, name)" @click="emit('select', wslChildPath(page.path, name))" @dblclick="emit('browse', wslChildPath(page.path, name))" @keydown.right.prevent="emit('browse', wslChildPath(page.path, name))">
          <DesktopIcon class="shrink-0 text-accent" :component="selected === wslChildPath(page.path, name) ? FolderOpen16Regular : Folder16Regular" :size="17" />
          <span class="truncate">{{ name }}</span>
          <DesktopIcon v-if="selected === wslChildPath(page.path, name)" class="ml-auto shrink-0 text-accent" :component="Checkmark16Regular" :size="15" />
        </button>
        <button class="wsl-browser__icon" type="button" :aria-label="t('desktop.wsl.openFolder', { name })" :disabled="locked" @click="emit('browse', wslChildPath(page.path, name))">
          <DesktopIcon :component="ChevronRight16Regular" :size="14" />
        </button>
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

.wsl-browser__icon,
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

.wsl-browser__icon,
.wsl-browser__crumb {
  color: var(--buddy-text-secondary);

  &:hover:enabled {
    background: var(--buddy-state-hover);
    color: var(--buddy-accent-text);
  }
}

.wsl-browser__icon {
  flex: none;
  justify-content: center;
  width: 28px;
  height: 28px;
}

.wsl-browser__crumb {
  gap: 6px;
  padding: 2px 4px;
  font: 13px/1.6 var(--buddy-font-mono);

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
  border-radius: 4px;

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
