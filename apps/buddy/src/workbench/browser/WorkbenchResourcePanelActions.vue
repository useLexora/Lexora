<script setup lang="ts">
import type { DropdownOption } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss20Regular, MoreHorizontal20Regular } from '@vicons/fluent'
import { NTooltip } from 'naive-ui'
import { computed, h, nextTick, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowDropdown, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { panelResizeIcon } from '@/shared/ui/icon/panelResizeIcon'
import { DetachWindowIcon } from '@/shared/ui/icon/windowTransferIcons'

const props = defineProps<{ language: BuddyLocale, maximized: boolean, onLeft: boolean, canSwap: boolean, detachGroup?: { disabledReason?: string, run: () => void, empty?: boolean } }>()
const emit = defineEmits<{ swap: [], toggleMaximize: [], close: [] }>()
const { t } = useBuddyI18n(() => props.language)
const menuOpen = shallowRef(false)
const menuButton = useTemplateRef<HTMLButtonElement>('menuButton')
const position = computed(() => props.onLeft ? 'left' : 'right')
const options = computed<DropdownOption[]>(() => [
  ...(props.detachGroup
    ? [{
        key: 'detach-group',
        label: () => {
          const label = t(props.detachGroup?.empty ? 'desktop.context.detachPanel' : 'desktop.context.detachGroup')
          const reason = props.detachGroup?.disabledReason
          return reason
            ? h(ContentWindowTooltip, { delay: 350 }, {
                trigger: () => h('span', { class: 'block pointer-events-auto' }, label),
                default: () => h('span', { role: 'tooltip' }, reason),
              })
            : label
        },
        icon: () => h(DesktopIcon, {
          'aria-hidden': true,
          'class': props.detachGroup?.disabledReason ? undefined : 'text-accent-text',
          'component': DetachWindowIcon,
        }),
        disabled: !!props.detachGroup.disabledReason,
        props: { 'role': 'menuitem', 'data-testid': 'context-window-detach-group', 'aria-disabled': !!props.detachGroup.disabledReason, 'aria-description': props.detachGroup.disabledReason },
      }]
    : []),
  ...(props.canSwap && !props.maximized
    ? [
        {
          key: 'swap',
          label: t(props.onLeft ? 'desktop.context.moveToRight' : 'desktop.context.moveToLeft'),
          icon: () => h(DesktopIcon, { class: 'text-accent-text' }, {
            default: () => h('svg', {
              'viewBox': '0 0 24 24',
              'fill': 'none',
              'stroke': 'currentColor',
              'stroke-width': 1.5,
              'stroke-linecap': 'round',
              'stroke-linejoin': 'round',
              'aria-hidden': true,
            }, [
              h('path', { d: 'M4 8h16m-4-4 4 4-4 4', opacity: props.onLeft ? 1 : 0.4 }),
              h('path', { d: 'M20 16H4m4-4-4 4 4 4', opacity: props.onLeft ? 0.4 : 1 }),
            ]),
          }),
          props: { role: 'menuitem' },
        },
        { type: 'divider', key: 'separator' },
      ]
    : []),
  {
    key: 'close',
    label: t('desktop.context.close'),
    icon: () => h(DesktopIcon, { component: Dismiss20Regular }),
    props: { role: 'menuitem' },
  },
])

async function select(key: string | number) {
  if (key === 'detach-group') {
    if (props.detachGroup && !props.detachGroup.disabledReason)
      props.detachGroup.run()
    return
  }
  if (key === 'close') {
    emit('close')
    return
  }
  if (key === 'swap')
    emit('swap')
  await nextTick()
  menuButton.value?.focus({ preventScroll: true })
}
</script>

<template>
  <NTooltip :delay="350">
    <template #trigger>
      <button class="workbench-resource-panel-action grid w-8 h-8 flex-none place-items-center p-0 border-0 rounded-icon bg-transparent text-muted cursor-pointer hover:(bg-hover text-strong) ui-focus-ring" data-testid="context-panel-maximize" type="button" :aria-label="t(maximized ? 'desktop.context.restore' : 'desktop.context.maximize')" :aria-pressed="maximized" @click="emit('toggleMaximize')">
        <DesktopIcon :size="16">
          <svg :viewBox="`0 0 ${panelResizeIcon.size} ${panelResizeIcon.size}`" fill="none" stroke="currentColor" :stroke-width="panelResizeIcon.strokeWidth" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path :d="maximized ? panelResizeIcon.minimize : panelResizeIcon.maximize" />
          </svg>
        </DesktopIcon>
      </button>
    </template>
    {{ t(maximized ? 'desktop.context.restore' : 'desktop.context.maximize') }}
  </NTooltip>
  <ContentWindowDropdown v-slot="triggerProps" :key="`${position}-${maximized}`" v-model:show="menuOpen" over-browser trigger="click" placement="bottom-end" :options="options" @select="select">
    <NTooltip :delay="350" :disabled="menuOpen">
      <template #trigger>
        <button ref="menuButton" v-bind="triggerProps" class="workbench-resource-panel-action grid w-8 h-8 flex-none place-items-center p-0 border-0 rounded-icon cursor-pointer hover:(bg-hover text-strong) ui-focus-ring" :class="menuOpen ? 'bg-hover text-strong' : 'bg-transparent text-muted'" data-testid="context-panel-more" type="button" :aria-label="t('desktop.context.moreActions')" :aria-expanded="menuOpen" aria-haspopup="menu">
          <DesktopIcon :component="MoreHorizontal20Regular" :size="16" />
        </button>
      </template>
      {{ t('desktop.context.moreActions') }}
    </NTooltip>
  </ContentWindowDropdown>
</template>
