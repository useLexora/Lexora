<script setup lang="ts">
import type { DesktopChatOutlinePosition } from '@buddy-electron/shared/desktopApi'
import type { VirtualListInst } from 'naive-ui'

import type { ChatOutlineItem } from '../../model/transcript/chatOutline'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Keyboard20Regular, Phone20Regular, Wand20Regular } from '@vicons/fluent'
import { NVirtualList } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'

import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  activeMessageId: string | null
  isLoading: boolean
  failed?: boolean
  items: ReadonlyArray<ChatOutlineItem>
  language: BuddyLocale
  position: DesktopChatOutlinePosition
}>()

const emit = defineEmits<{
  prepare: []
  select: [messageId: string]
  scrollTranscript: [deltaY: number]
}>()

const MAX_RAIL_ITEM_COUNT = 48
const MAX_VISIBLE_ROWS = 20
const OUTLINE_ROW_HEIGHT = 36

const { t } = useBuddyI18n(() => props.language)
const root = useTemplateRef<HTMLElement>('root')
const list = useTemplateRef<VirtualListInst>('list')
const isExpanded = shallowRef(false)
const scrollTop = shallowRef(0)
const virtualItems = computed(() => [...props.items])
const itemIndexes = computed(() => new Map(props.items.map((item, index) => [item.messageId, index])))
const railItems = computed(() => {
  if (props.items.length <= MAX_RAIL_ITEM_COUNT)
    return props.items

  const last = props.items.length - 1
  const indexes = Array.from({ length: MAX_RAIL_ITEM_COUNT }, (_, index) => (
    Math.round(index * last / (MAX_RAIL_ITEM_COUNT - 1))
  ))
  const active = itemIndexes.value.get(props.activeMessageId ?? '')
  if (active !== undefined && !indexes.includes(active)) {
    const nearest = Math.round(active * (MAX_RAIL_ITEM_COUNT - 1) / last)
    indexes[Math.max(1, Math.min(MAX_RAIL_ITEM_COUNT - 2, nearest))] = active
  }
  return indexes.map(index => props.items[index])
})

watch(list, async (value) => {
  if (!value)
    return
  await nextTick()
  value.scrollTo({ top: scrollTop.value })
}, { flush: 'post' })

function handleListScroll(event: Event) {
  const element = event.target as HTMLElement | null
  if (element)
    scrollTop.value = element.scrollTop
}

async function handleListKeydown(event: KeyboardEvent, index: number) {
  const scrollport = root.value?.querySelector<HTMLElement>('.v-vl')
  const pageSize = Math.max(1, Math.floor((scrollport?.clientHeight ?? OUTLINE_ROW_HEIGHT) / OUTLINE_ROW_HEIGHT))
  const targets: Record<string, number> = {
    ArrowDown: index + 1,
    ArrowUp: index - 1,
    End: props.items.length - 1,
    Home: 0,
    PageDown: index + pageSize,
    PageUp: index - pageSize,
  }
  const target = targets[event.key]
  if (target === undefined || event.altKey || event.ctrlKey || event.metaKey)
    return
  event.preventDefault()
  const nextIndex = Math.max(0, Math.min(props.items.length - 1, target))
  root.value?.focus({ preventScroll: true })
  list.value?.scrollTo({ index: nextIndex })
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await nextTick()
  if (isExpanded.value)
    root.value?.querySelector<HTMLButtonElement>(`[data-outline-index="${nextIndex}"]`)?.focus({ preventScroll: true })
}

let lastIndicator: { messageId: string, center: number } | null = null

function expand() {
  if (isExpanded.value)
    return
  isExpanded.value = true
  emit('prepare')
}

function expandAt(messageId: string) {
  const height = Math.min(root.value?.clientHeight ?? 0, MAX_VISIBLE_ROWS * OUTLINE_ROW_HEIGHT)
  const center = Math.floor(height / (2 * OUTLINE_ROW_HEIGHT))
  if (messageId !== lastIndicator?.messageId || center !== lastIndicator.center) {
    lastIndicator = { messageId, center }
    const index = itemIndexes.value.get(messageId) ?? 0
    scrollTop.value = Math.max(0, index - center) * OUTLINE_ROW_HEIGHT
    list.value?.scrollTo({ top: scrollTop.value })
  }
  expand()
}

function collapse() {
  isExpanded.value = false
}

function handleFocusOut(event: FocusEvent) {
  if (!root.value?.contains(event.relatedTarget as Node | null))
    collapse()
}

function handleMouseLeave() {
  if (!root.value?.matches(':focus-within'))
    collapse()
}

function itemText(item: ChatOutlineItem): string {
  return item.text || t('desktop.chat.outlineAttachment')
}

function itemAriaLabel(item: ChatOutlineItem): string {
  const role = item.sender.kind === 'user'
    ? t('desktop.chat.outlineInput')
    : item.sender.name || t('desktop.chat.outlineOutput')
  return t('desktop.chat.outlineNavigate', {
    role,
    text: itemText(item),
  })
}

function roleIcon(item: ChatOutlineItem) {
  if (item.sender.kind === 'assistant')
    return Wand20Regular
  return item.sender.source === 'mobile' ? Phone20Regular : Keyboard20Regular
}

function handleRailWheel(event: WheelEvent) {
  const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX)
    ? event.deltaY
    : event.deltaX
  const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE
    ? 16
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? root.value?.ownerDocument.defaultView?.innerHeight ?? 1
      : 1
  emit('scrollTranscript', delta * multiplier)
}

function select(messageId: string) {
  collapse()
  emit('select', messageId)
}
</script>

<template>
  <button v-if="failed" type="button" class="absolute z-4 top-4 right-4 rounded-micro bg-raised px-2 py-1 text-caption text-muted ui-focus-ring" @click="emit('prepare')">
    {{ t('desktop.tasks.retryHistory') }}
  </button>
  <aside
    v-if="items.length"
    ref="root"
    class="buddy-chat-outline absolute z-4 top-4 right-[0.875rem] max-w-[calc(100%_-_1.75rem)] h-[calc(100%_-_2rem)] pointer-events-none"
    :class="[isExpanded ? 'w-[21rem]' : 'w-[14px]', { 'is-left': position.endsWith('left'), 'is-center': position.startsWith('center'), 'is-bottom': position.startsWith('bottom') }]"
    tabindex="-1"
    :aria-label="t('desktop.chat.outline')"
    @focusin="expand"
    @focusout="handleFocusOut"
    @mouseleave="handleMouseLeave"
    @keydown.esc.stop.prevent="collapse"
  >
    <section
      v-if="isExpanded"
      class="buddy-chat-outline__panel absolute top-0 left-0 right-[calc(14px_+_0.5rem)] box-border flex h-[calc(var(--buddy-outline-content-height)_+_1.25rem_+_2px)] max-h-full flex-col gap-1 border-1 border-solid border-border rounded-micro bg-raised shadow-overlay py-[0.625rem] pl-[0.625rem] pr-1 pointer-events-auto"
      :style="{
        '--buddy-outline-content-height': `${Math.min(items.length, MAX_VISIBLE_ROWS) * OUTLINE_ROW_HEIGHT}px`,
        '--buddy-outline-row-height': `${OUTLINE_ROW_HEIGHT}px`,
        '--buddy-outline-digits': `${Math.max(3, String(items.length).length)}ch`,
      }"
    >
      <div v-if="isLoading" class="text-muted text-[0.68rem] leading-[1.5] py-[0.125rem] px-1" role="status">
        {{ t('desktop.chat.outlineLoading') }}
      </div>
      <NVirtualList
        ref="list"
        class="buddy-chat-outline__list"
        :items="virtualItems"
        :item-size="OUTLINE_ROW_HEIGHT"
        :default-scroll-index="Math.floor(scrollTop / OUTLINE_ROW_HEIGHT)"
        key-field="messageId"
        visible-items-tag="ol"
        :visible-items-props="{ class: 'buddy-chat-outline__visible-items' }"
        @scroll="handleListScroll"
      >
        <template #default="{ item, index }">
          <li
            :key="item.messageId"
            class="buddy-chat-outline__item flex items-center box-border min-w-0 rounded-micro text-fg py-px"
            :class="[item.sender.kind === 'user' ? 'is-input' : 'is-output', { 'is-active': item.messageId === activeMessageId }]"
            :aria-posinset="index + 1"
            :aria-setsize="items.length"
          >
            <button
              type="button"
              class="buddy-chat-outline__item-button box-border grid flex-1 h-full min-w-0 grid-cols-[auto_minmax(0,_1fr)] items-center gap-[7px] border-0 bg-transparent text-inherit cursor-pointer py-0 px-2 text-left ui-focus-ring"
              :data-outline-index="index"
              :aria-label="itemAriaLabel(item)"
              :aria-current="item.messageId === activeMessageId ? 'location' : undefined"
              @click="select(item.messageId)"
              @keydown="handleListKeydown($event, index)"
            >
              <span
                class="buddy-chat-outline__identity relative block h-[26px] text-[10.5px] font-semibold tabular-nums"
                :class="{ 'is-mobile': item.sender.kind === 'user' && item.sender.source === 'mobile' }"
                aria-hidden="true"
              >
                <DesktopIcon class="buddy-chat-outline__role-icon" :component="roleIcon(item)" :size="21" />
                <span class="buddy-chat-outline__number absolute top-[13px] px-px leading-[12px]">{{ index + 1 }}</span>
              </span>
              <span class="buddy-chat-outline__summary overflow-hidden text-[13px] leading-[21px] text-ellipsis whitespace-nowrap">{{ itemText(item) }}</span>
            </button>
          </li>
        </template>
      </NVirtualList>
    </section>

    <ol class="buddy-chat-outline__rail box-border flex w-[14px] h-full flex-col items-end m-0 overflow-hidden py-[0.125rem] px-0" @wheel.prevent="handleRailWheel">
      <li
        v-for="item in railItems"
        :key="item.messageId"
        class="buddy-chat-outline__indicator flex w-full max-h-[7px] justify-end"
        :class="{ 'is-active': item.messageId === activeMessageId }"
      >
        <button
          type="button"
          class="buddy-chat-outline__indicator-button flex w-full items-center justify-end border-0 bg-transparent cursor-pointer p-0 pointer-events-auto focus-visible:outline-0"
          :aria-label="itemAriaLabel(item)"
          :aria-current="item.messageId === activeMessageId ? 'location' : undefined"
          @click="select(item.messageId)"
          @mouseenter="expandAt(item.messageId)"
          @focus="expandAt(item.messageId)"
        >
          <span class="buddy-chat-outline__indicator-line block w-[10px] h-[min(2px,_100%)] rounded-[1px] bg-border-strong" />
        </button>
      </li>
    </ol>
  </aside>
</template>

<style scoped lang="scss">
.buddy-chat-outline {
  &.is-left {
    right: auto;
    left: 0.875rem;

    .buddy-chat-outline__rail {
      margin-left: 0;
    }

    .buddy-chat-outline__panel {
      right: 0;
      left: calc(14px + 0.5rem);

      &::after {
        right: auto;
        left: calc(-0.5rem - 1px);
      }
    }

    .buddy-chat-outline__indicator-button {
      justify-content: flex-start;
    }
  }

  &.is-center {
    .buddy-chat-outline__rail {
      justify-content: center;
    }

    .buddy-chat-outline__panel {
      top: 50%;
      transform: translateY(-50%);
    }
  }

  &.is-bottom {
    .buddy-chat-outline__rail {
      justify-content: flex-end;
    }

    .buddy-chat-outline__panel {
      top: auto;
      bottom: 0;
    }
  }
}

.buddy-chat-outline__panel {
  &::after {
    position: absolute;
    top: 0;
    right: calc(-0.5rem - 1px);
    width: calc(0.5rem + 1px);
    height: 100%;
    content: '';
  }
}

.buddy-chat-outline__list {
  min-height: 0;
  flex: 1;

  :deep(.v-vl) {
    overscroll-behavior: contain;
  }
}

:deep(.buddy-chat-outline__visible-items) {
  box-sizing: border-box;
  margin: 0;
  padding: 0 8px 0 0;
  list-style: none;
}

.buddy-chat-outline__item {
  height: var(--buddy-outline-row-height);

  &.is-output:not(.is-active) {
    color: var(--buddy-text-muted);
  }

  &.is-output .buddy-chat-outline__summary {
    font-size: 12.5px;
  }

  &.is-active .buddy-chat-outline__summary {
    font-weight: 550;
  }

  &.is-active .buddy-chat-outline__item-button {
    background: var(--buddy-accent-surface);
    color: var(--buddy-accent-on-surface);
  }

  &:not(.is-active) .buddy-chat-outline__item-button:hover {
    background: var(--buddy-state-hover);
  }
}

.buddy-chat-outline__item-button {
  border-radius: inherit;
}

.buddy-chat-outline__identity {
  --number-left: 13px;
  width: max(35px, calc(15px + var(--buddy-outline-digits)));

  &.is-mobile {
    --number-left: 12px;
  }
}

.buddy-chat-outline__item:not(.is-active) .buddy-chat-outline__identity {
  color: var(--buddy-text-muted);
}

.buddy-chat-outline__role-icon {
  display: block;
  clip-path: polygon(0 0, 100% 0, 100% 13px, var(--number-left) 13px, var(--number-left) 100%, 0 100%);
}

.buddy-chat-outline__number {
  left: var(--number-left);
}

.buddy-chat-outline__rail {
  margin-left: auto;
  list-style: none;
}

.buddy-chat-outline__indicator {
  flex: 1 1 7px;
}

.buddy-chat-outline__indicator.is-active .buddy-chat-outline__indicator-line,
.buddy-chat-outline__indicator-button:focus-visible .buddy-chat-outline__indicator-line {
  width: 14px;
  background: var(--buddy-accent-solid);
}
</style>
