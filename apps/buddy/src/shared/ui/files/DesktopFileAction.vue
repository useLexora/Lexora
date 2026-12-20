<script setup lang="ts">
import type { Component } from 'vue'
import type { DesktopIconName } from '@/shared/ui/icon/desktopIcons'
import { shallowRef } from 'vue'
import { ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

defineOptions({ inheritAttrs: false })

withDefaults(defineProps<{ icon: Component | DesktopIconName, label: string, hint?: string, size?: number, active?: boolean }>(), { size: 16, active: undefined })

const dismissed = shallowRef(false)
</script>

<template>
  <ContentWindowTooltip trigger="hover" :show="dismissed ? false : undefined" :delay="350" :duration="0" :animated="false" :keep-alive-on-hover="false" :style="{ pointerEvents: 'none' }">
    <template #trigger>
      <button
        v-bind="$attrs" type="button" :aria-label="label" :aria-pressed="active" class="ui-focus-ring grid h-[24px] w-[24px] flex-none cursor-pointer place-items-center border-0 rounded-[var(--buddy-icon-button-radius)] bg-transparent p-0 text-muted enabled:hover:(bg-hover text-fg) aria-pressed:(bg-selected text-selected-fg) disabled:(cursor-default opacity-40)" @pointerenter="dismissed = false"
        @pointerdown="dismissed = true"
      >
        <DesktopIcon v-if="typeof icon === 'string'" :name="icon" :size="size" />
        <DesktopIcon v-else :component="icon" :size="size" aria-hidden="true" />
        <slot />
      </button>
    </template>
    {{ hint ?? label }}
  </ContentWindowTooltip>
</template>
