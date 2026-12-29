<script setup lang="ts">
import type { ChatComposerInteraction } from '../../state/composer/typing'

import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Dismiss16Regular, Info20Regular, Warning20Regular } from '@vicons/fluent'
import { useResizeObserver, useTimeoutFn } from '@vueuse/core'
import { NButton, NSpin } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  chooserVisible: boolean
  reediting: boolean
  selectionSlow?: boolean
  interaction: ChatComposerInteraction | null
  language: BuddyLocale
}>()

const emit = defineEmits<{
  dismiss: [id: string]
  cancelSelection: []
}>()

defineSlots<{
  chooser?: () => unknown
}>()

const { t } = useBuddyI18n(() => props.language)
const chooser = useTemplateRef<HTMLElement>('chooser')
const page = computed(() => chooser.value?.closest<HTMLElement>('.desktop-chat-page'))
const composer = computed(() => chooser.value?.closest<HTMLElement>('.desktop-chat-composer'))
const materials = computed(() => props.reediting ? composer.value?.closest('.desktop-chat-composer-frame')?.querySelector<HTMLElement>('.desktop-chat-composer__materials') : undefined)
const availableHeight = shallowRef<string>()
const materialOffset = shallowRef(0)

function measureChooser() {
  if (!composer.value || !page.value)
    return
  const top = composer.value.getBoundingClientRect().top
  const height = Math.floor(top - page.value.getBoundingClientRect().top - 20)
  const offset = materials.value ? Math.max(0, Math.ceil(top - materials.value.getBoundingClientRect().top)) : 0
  materialOffset.value = height - offset >= 176 ? offset : 0
  availableHeight.value = `${height - materialOffset.value}px`
}

watch([chooser, materials], measureChooser, { flush: 'post' })
useResizeObserver([page, composer, materials], measureChooser)

const { start: startDismissTimer, stop: stopDismissTimer } = useTimeoutFn(() => {
  if (props.interaction)
    emit('dismiss', props.interaction.id)
}, () => props.interaction?.autoDismissMs ?? 0, { immediate: false })

watch(
  [() => props.chooserVisible, () => props.interaction?.id],
  resetDismissTimer,
)
onMounted(resetDismissTimer)
onBeforeUnmount(stopDismissTimer)

function resetDismissTimer() {
  stopDismissTimer()
  if (!props.chooserVisible && props.interaction?.autoDismissMs)
    startDismissTimer()
}
</script>

<template>
  <div
    v-if="chooserVisible || selectionSlow || interaction"
    class="desktop-chat-composer-interaction-host absolute right-0 bottom-[calc(100%_+_0.65rem)] left-0 z-20 grid"
  >
    <div v-if="chooserVisible" ref="chooser" class="min-w-0 rounded-[0.55rem] bg-raised shadow-raised" :style="{ '--chooser-available-height': availableHeight, 'marginBottom': `${materialOffset}px` }">
      <slot name="chooser" />
    </div>

    <div v-else-if="selectionSlow" role="status" class="flex items-center justify-self-center gap-2 py-1 px-2.5 border-1 border-solid border-border rounded-micro bg-raised shadow-raised text-fg text-xs" @mousedown.prevent>
      <NSpin :size="14" />
      {{ t('desktop.chat.mentionPending') }}
      <NButton quaternary size="tiny" @click="emit('cancelSelection')">
        {{ t('common.cancel') }} · Esc
      </NButton>
    </div>
    <article
      v-else-if="interaction"
      class="desktop-chat-composer-notice grid max-w-[min(30rem,_100%)] grid-cols-[auto_minmax(0,_1fr)_auto] items-center justify-self-center gap-[0.55rem] border-1 border-solid border-border rounded-micro bg-raised shadow-raised text-fg text-[0.76rem] leading-[1.4] pt-[0.38rem] pr-[0.42rem] pb-[0.38rem] pl-[0.6rem]"
      :class="`is-${interaction.tone}`"
      role="status"
      @mouseenter="stopDismissTimer"
      @mouseleave="resetDismissTimer"
    >
      <DesktopIcon
        :component="interaction.tone === 'warning' ? Warning20Regular : Info20Regular"
        class="desktop-chat-composer-notice__icon"
      />
      <span>{{ t(interaction.messageKey) }}</span>
      <NButton
        v-if="interaction.dismissible"
        class="desktop-chat-composer-notice__dismiss buddy-icon-button"
        quaternary
        size="small"
        :aria-label="t('common.close')"
        @click="emit('dismiss', interaction.id)"
      >
        <template #icon>
          <DesktopIcon :component="Dismiss16Regular" />
        </template>
      </NButton>
    </article>
  </div>
</template>

<style scoped lang="scss">
.desktop-chat-composer-notice__icon {
  color: var(--buddy-accent-text);
  font-size: 1rem;
}

.desktop-chat-composer-notice.is-warning .desktop-chat-composer-notice__icon {
  color: var(--buddy-status-warning-text);
}

.desktop-chat-composer-notice__dismiss {
  width: 1.65rem;
  height: 1.65rem;
}
</style>
