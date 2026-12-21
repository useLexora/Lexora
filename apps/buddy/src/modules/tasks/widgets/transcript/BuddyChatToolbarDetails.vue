<script setup lang="ts">
import type { LocalRunTokenUsage } from '@buddy-shared/usage/runTokenUsage'
import type { InputNumberInst } from 'naive-ui'
import type { ChatMessageBranchNavigator } from '../../model/transcript/chatMessageBranches'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { WorkbenchMenuActions } from '@/shared/ui/contributions/workbenchUiContext'
import { MoreHorizontal20Regular } from '@vicons/fluent'
import { useResizeObserver } from '@vueuse/core'
import { NButton, NInputNumber } from 'naive-ui'
import { computed, nextTick, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowPopover } from '@/platform/desktop/contentWindowOverlays'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import BuddyChatTokenUsage from './BuddyChatTokenUsage.vue'
import BuddyChatUsageDetails from './BuddyChatUsageDetails.vue'

const props = defineProps<{
  branchNavigator: ChatMessageBranchNavigator | null
  branchNavigationDisabled?: boolean
  language: BuddyLocale
  menu?: WorkbenchMenuActions
  usage?: LocalRunTokenUsage | null
}>()
const emit = defineEmits<{ activateBranch: [id: string] }>()
const { t } = useBuddyI18n(() => props.language)
const available = useTemplateRef('available')
const summary = useTemplateRef('summary')
const trigger = useTemplateRef('trigger')
const panel = useTemplateRef('panel')
const input = useTemplateRef<InputNumberInst>('input')
const folded = shallowRef(false)
const open = shallowRef(false)
const ordinal = shallowRef<number | null>(null)
const invalid = shallowRef(false)
const hasActions = computed(() => !!props.branchNavigator || !!props.menu?.items.length)
const hasMenu = computed(() => hasActions.value || (!!props.usage && folded.value))
const target = computed(() => !invalid.value && ordinal.value !== null ? props.branchNavigator?.branchIds[ordinal.value - 1] : undefined)
const canJump = computed(() => !!target.value && target.value !== props.branchNavigator?.activeBranchId && !props.branchNavigationDisabled)

useResizeObserver([available, summary], () => {
  folded.value = !!available.value && !!summary.value && summary.value.getBoundingClientRect().width > available.value.getBoundingClientRect().width
})
watch([hasMenu, () => props.branchNavigator?.activeBranchId], () => {
  open.value = false
})

async function setOpen(value: boolean) {
  open.value = value
  if (!value)
    return
  ordinal.value = props.branchNavigator?.index ?? null
  invalid.value = false
  await nextTick()
  if (input.value && !props.branchNavigationDisabled) {
    input.value.focus()
    input.value.select()
  }
  else {
    panel.value?.focus({ preventScroll: true })
  }
}

function checkTypedNumber(event: Event) {
  const text = (event.target as HTMLInputElement).value
  invalid.value = text !== '' && (!/^\d+$/.test(text) || !props.branchNavigator?.branchIds[Number(text) - 1])
}

function dismiss() {
  open.value = false
  trigger.value?.$el.focus({ preventScroll: true })
}

function jump() {
  if (!canJump.value || !target.value)
    return
  dismiss()
  emit('activateBranch', target.value)
}

function runMenuItem(key: string) {
  if (props.menu?.disabled)
    return
  dismiss()
  void props.menu?.execute(key)
}
</script>

<template>
  <div class="relative inline-flex items-center gap-[0.15rem]" :class="usage ? 'flex-1 min-w-6' : 'flex-none'">
    <div v-if="usage" ref="available" class="min-w-0 flex-initial" :class="{ 'overflow-clip': folded }">
      <div ref="summary" class="flex w-max pl-3" :class="{ invisible: folded }" :inert="folded">
        <BuddyChatTokenUsage :language="language" :usage="usage" />
      </div>
    </div>
    <div v-if="hasMenu" class="inline-flex flex-none" :class="{ 'absolute left-0': !hasActions, 'order-first': folded && hasActions }">
      <ContentWindowPopover :show="open" trigger="click" placement="bottom-end" to=".buddy-app" :show-arrow="false" @update:show="setOpen">
        <template #trigger="triggerProps">
          <NButton
            ref="trigger" v-bind="triggerProps" quaternary size="tiny" class="buddy-icon-button" aria-haspopup="dialog"
            :aria-expanded="open" :aria-label="t('desktop.tasks.moreActions')" :data-workbench-menu="menu?.items.length ? 'message.actions' : undefined"
            @keydown.esc.stop="dismiss"
          >
            <template #icon>
              <DesktopIcon :component="MoreHorizontal20Regular" />
            </template>
          </NButton>
        </template>
        <section ref="panel" tabindex="-1" role="dialog" :aria-label="t('desktop.tasks.moreActions')" class="grid gap-2 outline-none" @keydown.esc.stop.prevent="dismiss">
          <form v-if="branchNavigator" class="flex items-center gap-2" @submit.prevent="jump">
            <span class="flex-1 text-[12px] font-600">{{ t('desktop.chat.branch') }}</span>
            <NInputNumber
              ref="input" v-model:value="ordinal" size="tiny" button-placement="both" class="grid w-[5.5rem] flex-none tabular-nums [&_input]:text-center"
              :min="1" :max="branchNavigator.count" :validator="Number.isInteger" :disabled="branchNavigationDisabled" :status="invalid ? 'error' : undefined"
              :input-props="{ 'role': 'spinbutton', 'aria-label': t('desktop.chat.branchNumber'), 'aria-valuemin': 1, 'aria-valuemax': branchNavigator.count, 'aria-valuenow': ordinal ?? undefined, 'aria-invalid': invalid, 'inputmode': 'numeric', 'autocomplete': 'off' }"
              @input="checkTypedNumber" @update:value="invalid = false" @blur="invalid = false" @keydown.enter.capture.stop.prevent="jump"
            />
            <NButton size="tiny" secondary attr-type="submit" :disabled="!canJump">
              {{ t('desktop.chat.jump') }}
            </NButton>
          </form>
          <div v-if="usage && folded" :class="{ 'border-t-1 border-t-solid border-t-border pt-2': branchNavigator }">
            <div class="text-[11px] text-muted mb-1">
              {{ t('desktop.chat.runUsage') }}
            </div>
            <BuddyChatUsageDetails class="!w-full" :language="language" :usage="usage" />
          </div>
          <div v-if="menu?.items.length" class="grid gap-0.5" :class="{ 'border-t-1 border-t-solid border-t-border pt-1': branchNavigator || (usage && folded) }">
            <NButton v-for="item in menu.items" :key="item.key" quaternary size="small" class="justify-start" :disabled="menu.disabled" @click="runMenuItem(item.key)">
              {{ item.label }}
            </NButton>
          </div>
        </section>
      </ContentWindowPopover>
    </div>
  </div>
</template>
