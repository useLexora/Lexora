<script setup lang="ts">
import type { BuddyComposerDirectory } from '@buddy-shared/conversation/composerResource'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { composerReferencePath } from '@buddy-shared/conversation/composerReferencePath'
import { ArrowUp20Regular, Folder20Regular, Home20Regular, Search16Regular } from '@vicons/fluent'
import { NSwitch } from 'naive-ui'
import { computed, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { composerDirectoryBreadcrumbs, composerParentDirectory } from './chatComposerSourcePresentation'

const props = defineProps<{
  directory: BuddyComposerDirectory
  language: BuddyLocale
  visitedDirectories?: ReadonlySet<string>
  deepSearch: boolean
  backShortcut?: string
}>()
const emit = defineEmits<{
  navigate: [path?: string]
  deepSearchChange: [value: boolean]
}>()
const { t } = useBuddyI18n(() => props.language)
const deepSearchLabelId = useId()
const breadcrumbs = computed(() => composerDirectoryBreadcrumbs(props.directory, props.visitedDirectories))
const external = computed(() => composerReferencePath(props.directory.path, props.directory.workingDirectory) === props.directory.path)
const parent = computed(() => composerParentDirectory(props.directory, props.visitedDirectories))
const backLabel = computed(() => t(external.value && !breadcrumbs.value.length ? 'desktop.chat.sourcePickerBack' : 'desktop.chat.sourcePickerParent'))
</script>

<template>
  <div class="chat-composer-directory-header flex items-center gap-1.5 min-w-0 h-[34px] px-[0.4rem] text-muted text-[11px]" @mousedown.prevent>
    <template v-if="parent !== null">
      <ContentWindowTooltip :delay="400">
        <template #trigger>
          <button class="parent flex-none inline-flex items-center justify-center gap-0.5 h-6" type="button" tabindex="-1" :aria-label="backLabel" @click="emit('navigate')">
            <DesktopIcon :component="ArrowUp20Regular" :size="15" />
            <span class="parent-label">{{ backLabel }}</span>
          </button>
        </template>
        {{ backLabel }}<template v-if="backShortcut">
          · {{ backShortcut }}
        </template>
      </ContentWindowTooltip>
      <span class="divider h-3.5 w-px bg-border flex-none mx-1.5" />
    </template>
    <ContentWindowTooltip v-if="directory.workingDirectory && !external" :delay="400" to=".buddy-app">
      <template #trigger>
        <button class="chat-composer-directory-header__root" :class="{ 'flex-none': parent !== null }" type="button" tabindex="-1" :aria-label="t('desktop.chat.sourcePickerWorkspace')" @click="emit('navigate', directory.workingDirectory)">
          <span class="directory-symbol"><DesktopIcon :component="Home20Regular" :size="15" /></span>
          <span class="directory-label">{{ t('desktop.chat.sourcePickerWorkspace') }}</span>
        </button>
      </template>
      {{ directory.workingDirectory }}
    </ContentWindowTooltip>
    <ContentWindowTooltip v-else :delay="400">
      <template #trigger>
        <span class="chat-composer-directory-header__root flex-none">
          <span class="directory-symbol"><DesktopIcon :component="Folder20Regular" :size="15" /></span>
          <span class="directory-label">{{ t('desktop.chat.sourcePickerExternal') }}</span>
        </span>
      </template>
      {{ t('desktop.chat.sourcePickerExternal') }}
    </ContentWindowTooltip>
    <ContentWindowTooltip v-if="external && !breadcrumbs.length" :delay="400" :style="{ maxWidth: 'min(36rem, 80vw)', overflowWrap: 'anywhere' }">
      <template #trigger>
        <span dir="rtl" class="truncate text-left"><bdi dir="ltr">{{ directory.path }}</bdi></span>
      </template>
      {{ directory.path }}
    </ContentWindowTooltip>
    <span v-if="breadcrumbs.length" class="crumbs flex min-w-0 items-center gap-1">
      <span v-for="crumb in breadcrumbs" :key="crumb.path" class="crumb flex items-center gap-1 min-w-0">
        ›
        <ContentWindowTooltip :delay="400" :style="{ maxWidth: 'min(36rem, 80vw)', overflowWrap: 'anywhere' }">
          <template #trigger>
            <button type="button" tabindex="-1" @click="emit('navigate', crumb.path)">
              {{ crumb.name }}
            </button>
          </template>
          {{ crumb.path }}
        </ContentWindowTooltip>
      </span>
    </span>
    <ContentWindowTooltip :delay="500">
      <template #trigger>
        <span class="chat-composer-source-picker__deep-search flex flex-none items-center gap-2 ml-auto">
          <button :id="deepSearchLabelId" class="search-label inline-flex items-center justify-center h-6" type="button" tabindex="-1" :aria-label="t('desktop.chat.sourcePickerDeepSearch')" @click="emit('deepSearchChange', !deepSearch)">
            <span class="search-symbol"><DesktopIcon :component="Search16Regular" :size="15" /></span>
            <span class="search-text">{{ t('desktop.chat.sourcePickerDeepSearch') }}</span>
          </button>
          <NSwitch :aria-labelledby="deepSearchLabelId" :value="deepSearch" :round="false" size="small" :tabindex="-1" @update:value="emit('deepSearchChange', $event)" />
        </span>
      </template>
      {{ t('desktop.chat.mentionDeepSearchScope') }}
    </ContentWindowTooltip>
  </div>
</template>

<style scoped lang="scss">
.chat-composer-directory-header {
  button {
    min-width: 0;
    overflow: hidden;
    padding: 0.1rem 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;

    &:hover {
      color: var(--buddy-text-strong);
    }
  }
}

.chat-composer-directory-header .chat-composer-directory-header__root {
  font-weight: 600;
}

.directory-symbol,
.search-symbol {
  display: none;
}

.crumb:last-child {
  flex-shrink: 0;
  max-width: 64%;
}

.crumb:only-child {
  max-width: 100%;
}

@mixin keep-last($count) {
  .crumbs:has(> :nth-child(#{$count + 1}))::before {
    content: '› …';
    white-space: nowrap;
  }

  .crumb:nth-last-child(n + #{$count + 1}) {
    display: none;
  }
}

@include keep-last(4);

@container (max-width: 46rem) {
  @include keep-last(2);

  .chat-composer-directory-header:has(.parent) .directory-label {
    display: none;
  }

  .chat-composer-directory-header:has(.parent) .directory-symbol {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    vertical-align: middle;
  }
}

@container (max-width: 25rem) {
  @include keep-last(1);

  .chat-composer-directory-header {
    gap: 4px;
  }

  .divider {
    margin-inline: 0;
  }

  .crumb:last-child {
    flex-shrink: 1;
    max-width: 100%;
  }

  .parent-label,
  .search-text {
    display: none;
  }

  .parent,
  .search-label {
    width: 24px;
  }

  .search-symbol {
    display: inline-flex;
  }
}
</style>
