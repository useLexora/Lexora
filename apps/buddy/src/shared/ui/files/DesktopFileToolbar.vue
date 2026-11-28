<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowClockwise16Regular, ChevronRight16Regular } from '@vicons/fluent'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import ArrowWrapIcon from '@/shared/ui/icon/ArrowWrapIcon.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DirectoryTreeCollapsedIcon from '@/shared/ui/icon/DirectoryTreeCollapsedIcon.vue'
import DirectoryTreeExpandedIcon from '@/shared/ui/icon/DirectoryTreeExpandedIcon.vue'
import DesktopContextAction from './DesktopContextAction.vue'

const props = defineProps<{ path: string, rootName: string, language: BuddyLocale, wrap: boolean, treeVisible: boolean }>()
defineEmits<{ toggleWrap: [], toggleTree: [], refresh: [] }>()
const { t } = useBuddyI18n(() => props.language)
const segments = computed(() => [props.rootName, ...props.path.split('/').filter(Boolean)])
</script>

<template>
  <div class="desktop-file-toolbar flex w-full min-w-0 items-center gap-[8px] pt-0 pr-[10px] pb-0 pl-[14px]">
    <slot>
      <div class="desktop-file-toolbar__path flex flex-1 min-w-0 items-center gap-[5px] overflow-hidden text-[12px] text-muted">
        <template v-for="(segment, index) in segments" :key="index">
          <DesktopIcon v-if="index" :component="ChevronRight16Regular" />
          <span :class="{ 'is-current': index === segments.length - 1 }">{{ segment }}</span>
        </template>
      </div>
    </slot>
    <div class="flex flex-none gap-[4px]">
      <DesktopContextAction :icon="ArrowClockwise16Regular" :size="14" :label="t('desktop.context.refreshFiles')" @click="$emit('refresh')" />
      <DesktopContextAction :icon="ArrowWrapIcon" :size="14" :label="t('desktop.context.wrap')" :active="wrap" @click="$emit('toggleWrap')" />
      <DesktopContextAction :icon="treeVisible ? DirectoryTreeExpandedIcon : DirectoryTreeCollapsedIcon" :size="14" :label="t(treeVisible ? 'desktop.context.hideTree' : 'desktop.context.showTree')" :active="treeVisible" @click="$emit('toggleTree')" />
    </div>
  </div>
</template>

<style scoped lang="scss">
.desktop-file-toolbar__path > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.desktop-file-toolbar__path > .is-current { flex: 0 0 auto; max-width: 70%; color: var(--buddy-text-primary); }
.desktop-file-toolbar__path :deep(.n-icon) { flex: none; font-size: 12px; }
</style>
