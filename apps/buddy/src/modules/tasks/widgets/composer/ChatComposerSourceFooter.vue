<script setup lang="ts">
import type { MentionSelection } from '../../model/composer/composerMentionMultiSelect'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { composerMentionTabSwitchLabel, DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { ChevronUp16Regular, Dismiss16Regular, Keyboard20Regular } from '@vicons/fluent'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { NButton } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover, ContentWindowTooltip } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { canSelectMention } from '../../model/composer/composerMentionMultiSelect'
import { composerPathHints } from '../../model/composer/composerPathHints'
import ChatComposerSourceIcon from './ChatComposerSourceIcon.vue'
import ChatComposerSourceLabel from './ChatComposerSourceLabel.vue'
import { parentPath } from './chatComposerSourcePresentation'

const props = defineProps<{
  language: BuddyLocale
  active?: ChatPromptContextOption
  hasOptions: boolean
  canGoBack: boolean
  reediting?: boolean
  selectedMentions?: MentionSelection
  shortcutLabel?: string
  tabSwitchLabel?: string
  backShortcutLabel?: string
}>()
const emit = defineEmits<{
  toggleSelection: [option: ChatPromptContextOption]
  clearSelection: []
  confirmSelection: []
}>()
const { t } = useBuddyI18n(() => props.language)
const switchLabel = computed(() => props.tabSwitchLabel ?? composerMentionTabSwitchLabel(DEFAULT_COMPOSER_MENTION_PREVIOUS_TAB_SHORTCUT, DEFAULT_COMPOSER_MENTION_NEXT_TAB_SHORTCUT, 'linux'))
const reviewButton = useTemplateRef<HTMLButtonElement>('reviewButton')
const reviewing = shallowRef(false)
const selecting = computed(() => Boolean(props.selectedMentions?.size))
const confirmation = computed(() => t(props.reediting ? 'desktop.chat.mentionReplace' : 'desktop.chat.mentionConfirm'))
const shortcutArea = useTemplateRef<HTMLElement>('shortcutArea')
const shortcutList = useTemplateRef<HTMLElement>('shortcutList')
const compact = shallowRef(false)
useResizeObserver([shortcutArea, shortcutList], () => {
  if (shortcutArea.value && shortcutList.value)
    compact.value = Boolean(props.selectedMentions) && shortcutList.value.offsetWidth > shortcutArea.value.clientWidth
})
const enterGroup = computed(() => props.active?.kind === 'sessionGroup')
const enterDirectory = computed(() => props.active?.entryKind === 'directory' && props.active.path)
const completeFile = computed(() => props.active?.kind === 'file' && props.active.path && !enterDirectory.value)
const pathHints = computed(() => composerPathHints([...props.selectedMentions?.values() ?? []].flatMap(option => option.path ? [option.path] : [])))

function removalLabel(option: ChatPromptContextOption) {
  const hint = option.path && pathHints.value.get(option.path)
  const name = hint ? `${option.label} · ${hint}` : option.label
  return t('desktop.chat.mentionRemove', { name })
}

const shortcuts = computed(() => {
  const hints: [string, string][] = []
  if (props.hasOptions && !selecting.value)
    hints.push(['↑ ↓', t('desktop.chat.sourcePickerNavigate')])
  if (props.active && !selecting.value && props.selectedMentions)
    hints.push(['Enter', t(props.reediting ? 'common.confirm' : enterGroup.value ? 'desktop.chat.sourcePickerEnterDirectory' : props.active.kind === 'file' ? 'desktop.chat.sourcePickerReference' : 'desktop.chat.sourcePickerChoose')])
  if (enterDirectory.value || enterGroup.value || completeFile.value)
    hints.push(['Tab', t(completeFile.value ? 'desktop.chat.mentionComplete' : 'desktop.chat.sourcePickerEnterDirectory')])
  if (props.canGoBack)
    hints.push([props.backShortcutLabel ?? 'Alt ←', t('desktop.chat.sourcePickerBack')])
  if (props.selectedMentions && props.active && canSelectMention(props.active)) {
    if (props.shortcutLabel)
      hints.push([props.shortcutLabel, t('desktop.chat.sourcePickerToggleSelect')])
    hints.push(['Shift ↑↓', t('desktop.chat.sourcePickerRangeSelect')])
  }
  if (!selecting.value)
    hints.push(['Esc', t(props.reediting ? 'common.cancel' : 'desktop.chat.sourcePickerClose')])
  return hints
})

watch(selecting, () => {
  reviewing.value = false
})
useEventListener(() => reviewing.value ? reviewButton.value?.ownerDocument : null, 'keydown', (event: KeyboardEvent) => {
  if (event.isComposing || event.keyCode === 229)
    return
  reviewing.value = false
  if (event.key === 'Escape') {
    event.stopPropagation()
    event.preventDefault()
  }
}, { capture: true })
</script>

<template>
  <div class="chat-composer-source-picker__footer flex flex-none min-w-0 items-center gap-2 h-10 px-3 border-t-1 border-t-solid border-t-border text-muted text-[11px] whitespace-nowrap" @mousedown.prevent>
    <div class="shortcut-actions flex flex-1 items-center gap-2 min-w-0 leading-[18px]">
      <div ref="shortcutArea" class="chat-composer-source-picker__shortcuts relative flex min-w-0 items-center h-7 overflow-hidden">
        <div ref="shortcutList" class="shortcut-list flex flex-none items-center gap-3.5" :class="{ invisible: compact }">
          <span v-for="[key, action] in shortcuts" :key="key" class="inline-flex items-center gap-1.5"><kbd>{{ key }}</kbd>{{ action }}</span>
        </div>
        <ContentWindowPopover v-if="compact" trigger="hover" placement="top-start" :show-arrow="false" :disabled="reviewing" :theme-overrides="{ space: '13px' }">
          <template #trigger>
            <button type="button" tabindex="-1" :aria-label="t('desktop.chat.mentionShortcuts')" class="shortcut-help absolute left-0 inline-flex items-center gap-1 h-6 p-0 bg-transparent text-muted hover:text-strong border-0 cursor-pointer text-[11px]">
              <DesktopIcon :component="Keyboard20Regular" :size="16" /><span>{{ t('desktop.chat.mentionShortcuts') }}</span>
            </button>
          </template>
          <div class="grid grid-cols-[auto_auto] items-center gap-x-3 gap-y-1 text-xs">
            <template v-for="[key, action] in shortcuts" :key="key">
              <kbd>{{ key }}</kbd><span>{{ action }}</span>
            </template>
            <template v-if="!reediting">
              <kbd>{{ switchLabel }}</kbd><span>{{ t('desktop.chat.mentionSwitch') }}</span>
            </template>
            <template v-if="selecting">
              <kbd>Enter</kbd><span>{{ confirmation }}</span>
              <kbd>Esc</kbd><span>{{ t('desktop.chat.mentionCancel') }}</span>
            </template>
          </div>
        </ContentWindowPopover>
      </div>
      <button
        v-if="selecting" type="button" tabindex="-1" :aria-label="t('desktop.chat.mentionCancel')" aria-keyshortcuts="Escape"
        class="cancel flex flex-none items-center gap-1.5 rounded-micro px-1.5 h-7 border-0 bg-transparent text-muted font-[inherit] hover:bg-hover hover:text-strong cursor-pointer"
        @click="emit('clearSelection')"
      >
        <kbd>Esc</kbd><span>{{ t('desktop.chat.mentionCancel') }}</span>
      </button>
    </div>
    <slot />
    <template v-if="selecting">
      <ContentWindowPopover v-model:show="reviewing" placement="top-end" trigger="click" :show-arrow="false" :theme-overrides="{ padding: '5px', space: '11px' }">
        <template #trigger="triggerProps">
          <button
            ref="reviewButton" v-bind="triggerProps" type="button" tabindex="-1" :aria-expanded="reviewing"
            class="review inline-flex flex-none items-center gap-1 bg-transparent rounded-micro border-0 cursor-pointer hover:bg-hover text-fg text-xs px-1.5 h-7"
          >
            {{ t('desktop.chat.mentionReview', { count: selectedMentions?.size ?? 0 }) }}
            <DesktopIcon :component="ChevronUp16Regular" :size="14" :class="{ 'rotate-180': reviewing }" />
          </button>
        </template>
        <ul class="m-0 p-0 list-none w-[min(20rem,70vw)] max-h-[min(13rem,35vh)] overflow-y-auto overscroll-contain" @mousedown.prevent>
          <li v-for="[key, option] in selectedMentions" :key="key" class="flex items-center gap-2 rounded-micro hover:bg-hover py-1 px-2">
            <ChatComposerSourceIcon :option="option" />
            <div class="flex-1 min-w-0 text-xs">
              <div class="text-strong">
                <ChatComposerSourceLabel :option="option" />
              </div>
              <ContentWindowTooltip v-if="option.path" :delay="400" :style="{ maxWidth: 'min(36rem, 80vw)', overflowWrap: 'anywhere' }">
                <template #trigger>
                  <div dir="rtl" class="text-muted truncate text-left text-[11px]">
                    <bdi dir="ltr">{{ pathHints.get(option.path) ?? parentPath(option.path) ?? option.path }}</bdi>
                  </div>
                </template>
                {{ option.path }}
              </ContentWindowTooltip>
              <div v-else-if="option.description" class="text-muted truncate text-[11px]">
                {{ option.description }}
              </div>
            </div>
            <button
              type="button" tabindex="-1" class="grid place-items-center w-6 h-6 border-0 rounded-micro bg-transparent text-muted hover:text-strong cursor-pointer"
              :aria-label="removalLabel(option)" @click="emit('toggleSelection', option)"
            >
              <DesktopIcon :component="Dismiss16Regular" :size="14" />
            </button>
          </li>
        </ul>
      </ContentWindowPopover>
      <NButton class="confirm" type="primary" size="small" :tabindex="-1" aria-keyshortcuts="Enter" @click="emit('confirmSelection')">
        {{ confirmation }}<kbd aria-hidden="true" class="confirm-key ml-2 text-[11px] opacity-85">Enter</kbd>
      </NButton>
    </template>
  </div>
</template>

<style scoped lang="scss">
.is-mention .chat-composer-source-picker__footer {
  height: 44px;
}

.chat-composer-source-picker__shortcuts kbd,
.cancel kbd {
  padding: 0 5px;
  border-radius: 3px;
  background: var(--buddy-surface-subtle);
  color: var(--buddy-text-strong);
  font: inherit;
}

@container (max-width: 38rem) {
  .shortcut-list {
    gap: 8px;
  }

  .shortcut-list > span {
    gap: 4px;
  }
}

@container (max-width: 28rem) {
  .is-mention .chat-composer-source-picker__footer {
    gap: 4px;
    padding-inline: 6px;
  }

  .cancel span,
  .confirm-key {
    display: none;
  }
}

@container (max-width: 22rem) {
  .shortcut-actions {
    gap: 4px;
  }

  .shortcut-help {
    width: 24px;
    justify-content: center;
  }

  .shortcut-help span {
    display: none;
  }

  .review,
  .cancel {
    gap: 2px;
    padding-inline: 2px;
    font-size: 11px;
  }

  .chat-composer-source-picker__footer .confirm {
    padding-inline: 6px;
    font-size: 12px;
  }
}
</style>
