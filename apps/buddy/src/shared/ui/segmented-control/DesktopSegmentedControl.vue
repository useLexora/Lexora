<script setup lang="ts" generic="T extends string | number">
import type { GlobalThemeOverrides } from 'naive-ui'
import { NTab, NTabs } from 'naive-ui'
import { computed } from 'vue'

const props = defineProps<{
  options: readonly { label: string, value: T, disabled?: boolean }[]
  compact?: boolean
  disabled?: boolean
}>()
defineSlots<{ option?: (slot: { option: (typeof props.options)[number] }) => unknown }>()
const value = defineModel<T>({ required: true })
const themeOverrides = computed<GlobalThemeOverrides['Tabs']>(() => ({
  colorSegment: 'var(--buddy-surface-subtle)',
  tabColorSegment: 'var(--buddy-surface-raised)',
  tabTextColorSegment: 'var(--buddy-text-secondary)',
  tabTextColorActiveSegment: 'var(--buddy-text-primary)',
  tabTextColorHoverSegment: 'var(--buddy-text-primary)',
  tabFontSizeSmall: '13px',
  tabFontWeight: '400',
  fontWeightStrong: '400',
  tabBorderRadius: 'var(--buddy-radius-micro)',
  tabPaddingSmallSegment: props.compact ? '3px 8px' : '4px 12px',
}))

function select(next: string | number) {
  const option = props.options.find(option => option.value === next)
  if (!props.disabled && option && !option.disabled && option.value !== value.value)
    value.value = option.value
}
</script>

<template>
  <NTabs
    class="desktop-segmented-control w-max max-w-full flex-none"
    role="group"
    type="segment"
    size="small"
    animated
    :value="value"
    :theme-overrides="themeOverrides"
    @update:value="select"
  >
    <NTab
      v-for="option in options"
      :key="option.value"
      :name="option.value"
      :disabled="disabled || option.disabled"
      role="button"
      :tabindex="disabled || option.disabled ? -1 : 0"
      :aria-pressed="value === option.value"
      :aria-disabled="disabled || option.disabled || undefined"
      @keydown.enter.prevent="select(option.value)"
      @keydown.space.prevent="select(option.value)"
    >
      <slot name="option" :option="option">
        {{ option.label }}
      </slot>
    </NTab>
  </NTabs>
</template>

<style scoped lang="scss">
.desktop-segmented-control {
  :deep(.n-tabs-rail) {
    border-radius: 8px;
  }

  :deep(.n-tabs-capsule) {
    box-shadow: var(--buddy-shadow-soft);
  }

  :deep(.n-tabs-tab) {
    transition: color 0.15s ease;
  }

  :deep(.n-tabs-tab:focus-visible) {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: -2px;
  }

  @media (prefers-reduced-motion: reduce) {
    :deep(.n-tabs-capsule) {
      transition: none;
    }
  }
}
</style>
