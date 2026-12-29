<script setup lang="ts">
import type { ExtensionPreview } from './extensionWorkspace'
import { ArrowLeft20Regular } from '@vicons/fluent'
import { useElementSize } from '@vueuse/core'
import { computed, shallowRef, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopFileAction from '@/shared/ui/files/DesktopFileAction.vue'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { diffLayoutIcon } from '@/shared/ui/icon/diffLayoutIcon'
import DesktopTextComparison from '@/shared/ui/monaco/DesktopTextComparison.vue'
import { useExtensionContext } from '../extensionContext'

const props = defineProps<{ preview: ExtensionPreview }>()
const { language } = useExtensionContext()
const { t } = useBuddyI18n(language)
const en = computed(() => language.value === 'en-US')
const pane = useTemplateRef<HTMLElement>('pane')
const { width } = useElementSize(pane)
const split = shallowRef(true)
const canSplit = computed(() => width.value >= 460)
const sideBySide = computed(() => canSplit.value && split.value)
const share = shallowRef(props.preview.share ?? 0.6)
function resize(value: number) {
  share.value = Math.min(0.8, Math.max(0.2, value))
}
function move(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement
  const parent = pane.value?.parentElement
  if (!parent || !handle.hasPointerCapture(event.pointerId))
    return
  const rect = parent.getBoundingClientRect()
  resize((event.clientX - rect.left) / rect.width)
}
</script>

<template>
  <section ref="pane" class="extension-comparison flex flex-none flex-col min-h-0 min-w-0 overflow-hidden" :style="{ '--share': `${share * 100}%` }" data-testid="extension-diff" @keydown.esc.capture.stop.prevent="preview.close">
    <header class="flex items-center gap-2 h-[39px] border-b border-border shrink-0 px-2 text-[12px] text-muted">
      <button class="flex gap-1 items-center bg-transparent border-0 px-1 cursor-pointer text-inherit hover:text-fg shrink-0" type="button" @click="preview.close">
        <DesktopIcon :component="ArrowLeft20Regular" :size="16" />{{ preview.backLabel ?? (en ? 'Back' : '返回') }}
      </button>
      <span :title="preview.path" class="truncate flex-1 text-fg">{{ preview.path }}</span>
      <code v-if="canSplit" class="truncate">{{ preview.description }}</code>
      <span>{{ en ? 'Read only' : '只读' }}</span>
      <DesktopFileAction v-if="canSplit" :icon="diffLayoutIcon(sideBySide)" :label="t(sideBySide ? 'desktop.context.inlineDiff' : 'desktop.context.splitDiff')" @click="split = !split" />
    </header>
    <div class="flex-1 min-h-0 min-w-0">
      <DesktopTextComparison :path="preview.path" :result="preview.result" :language="en ? 'en-US' : 'zh-CN'" :side-by-side="sideBySide" />
    </div>
  </section>
  <div class="extension-comparison-divider relative flex-none w-px cursor-col-resize bg-border hover:bg-focus" role="separator" tabindex="0" aria-orientation="vertical" :aria-valuenow="Math.round(share * 100)" @pointerdown.prevent="($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)" @pointermove="move" @keydown.left.prevent="resize(share - 0.03)" @keydown.right.prevent="resize(share + 0.03)" @dblclick="resize(0.6)" />
</template>

<style scoped lang="scss">
.extension-comparison {
  width: clamp(275px, var(--share), 100% - 255px);
}

.extension-comparison-divider::after {
  content: '';
  position: absolute;
  inset: 0 -3px;
}

@container (max-width: 575px) {
  .extension-comparison {
    width: 100%;
  }

  .extension-comparison-divider {
    display: none;
  }
}
</style>
