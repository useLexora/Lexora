<script setup lang="ts">
import type { DeliveryContent, DeliveryRule, DeliveryTrigger, RemoveDeliveryRule, SaveDeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { DeliverySubject, DeliveryTarget } from '../model/deliveryRules'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NCheckbox, NCheckboxGroup, NPopconfirm, NRadioButton, NRadioGroup } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { messageChannelsLocation } from '@/modules/connections/routes'
import { buildRuleRequest, deliveryRuleState, targetKey } from '../model/deliveryRules'

const props = defineProps<{
  subject: DeliverySubject
  language: BuddyLocale
  trigger: DeliveryTrigger
  rule?: DeliveryRule
  targets: readonly DeliveryTarget[]
  channelsFailed: boolean
  busy: boolean
}>()
const emit = defineEmits<{
  save: [input: SaveDeliveryRule]
  revoke: [input: RemoveDeliveryRule]
}>()
const { t } = useBuddyI18n(() => props.language)
const state = computed(() => deliveryRuleState(props.rule, props.subject, props.targets))
const available = computed(() => props.targets.filter(item => item.available))
const levels = ['status', 'preview', 'result'] as const
const canShareContent = computed(() => props.subject.scope !== 'global' && props.trigger === 'completed')
const content = shallowRef<DeliveryContent>(canShareContent.value && state.value === 'enabled' ? props.rule?.content ?? 'status' : 'status')
const includeManual = shallowRef(state.value === 'enabled' && props.rule?.scope === 'automation' && !!props.rule.includeManual)
const selection = shallowRef<string[]>(state.value === 'enabled' && props.rule ? props.rule.targets.map(targetKey) : [])
const selected = computed(() => available.value.filter(item => selection.value.includes(item.key)))
const showWeixin = computed(() => selected.value.some(item => item.weixin))
const acknowledged = shallowRef(false)
const request = computed(() => {
  const { rule } = props
  // An identical update would unnecessarily retire previously authorized deliveries.
  if (state.value === 'enabled' && rule && rule.content === content.value
    && (rule.scope !== 'automation' || !!rule.includeManual === includeManual.value)
    && rule.targets.length === selected.value.length && rule.targets.every(ref => selection.value.includes(targetKey(ref)))) {
    return null
  }
  return buildRuleRequest(props.subject, props.trigger, rule, selected.value, content.value, includeManual.value)
})
const scopeLabel = computed(() => props.subject.scope === 'automation'
  ? t(includeManual.value ? 'delivery.scope.scheduledAndManual' : 'delivery.scope.scheduled')
  : t(props.subject.scope === 'run' ? 'delivery.scope.run' : props.trigger === 'approval' ? 'delivery.scope.approval' : 'delivery.scope.global'))
const acknowledgement = computed(() => t('delivery.authorize', {
  scope: scopeLabel.value,
  trigger: t(`delivery.trigger.${props.trigger}`),
  content: t(`delivery.content.${content.value}`),
  targets: selected.value.map(item => item.label).join(' / '),
}))

// Rebinding the same target ID must never carry a checked authorization forward.
watch(available, (targets) => {
  selection.value = selection.value.filter(key => targets.some(item => item.key === key))
})
watch(() => JSON.stringify([request.value, acknowledgement.value]), () => {
  acknowledged.value = false
}, { flush: 'sync' })

function save() {
  if (acknowledged.value && !props.busy && request.value) {
    acknowledged.value = false
    emit('save', request.value)
  }
}

function revoke() {
  if (!props.busy && props.rule)
    emit('revoke', { ruleId: props.rule.ruleId, expectedRevision: props.rule.revision })
}
</script>

<template>
  <div class="grid min-w-0 gap-3 [overflow-wrap:anywhere]">
    <p v-if="state === 'stale' || state === 'unavailable'" class="m-0 text-warning" role="status">
      {{ t(state === 'stale' ? 'delivery.revisionChanged' : 'delivery.bindingChanged') }}
    </p>
    <div class="grid min-w-0 gap-2">
      <strong class="text-[13px]">{{ t('delivery.targets') }}</strong>
      <NCheckboxGroup v-if="available.length" v-model:value="selection" class="grid gap-1.5 max-h-[11rem] overflow-y-auto" :max="16" :disabled="busy" :aria-label="t('delivery.targets')">
        <NCheckbox v-for="item in available" :key="item.key" :value="item.key">
          {{ item.label }}
        </NCheckbox>
      </NCheckboxGroup>
      <span v-else-if="!channelsFailed" class="text-muted">{{ t('delivery.noTargets') }}</span>
      <RouterLink v-if="!available.length || state === 'unavailable'" class="justify-self-start text-accent-text ui-focus-ring" :to="messageChannelsLocation()">
        {{ t('delivery.channels') }}
      </RouterLink>
    </div>
    <p v-if="showWeixin" class="m-0 text-warning">
      {{ t('delivery.weixin') }}
    </p>
    <template v-if="available.length">
      <div v-if="canShareContent" class="grid gap-2">
        <strong class="text-[13px]">{{ t('delivery.content') }}</strong>
        <NRadioGroup v-model:value="content" :aria-label="t('delivery.content')" :disabled="busy" size="small">
          <NRadioButton v-for="level in levels" :key="level" :value="level">
            {{ t(`delivery.content.${level}`) }}
          </NRadioButton>
        </NRadioGroup>
        <span class="text-muted text-[12px]">{{ t(`delivery.description.${content}`) }}</span>
      </div>
      <span v-else class="text-muted text-[12px]">{{ t('delivery.description.status') }}</span>
      <NCheckbox v-if="subject.scope === 'automation'" v-model:checked="includeManual" :disabled="busy">
        {{ t('delivery.includeManual') }}
      </NCheckbox>
      <NCheckbox v-if="request" v-model:checked="acknowledged" :disabled="busy">
        {{ acknowledgement }}
      </NCheckbox>
    </template>
    <div class="flex flex-wrap items-center justify-end gap-2">
      <NPopconfirm v-if="rule" :positive-text="t('delivery.revoke')" :negative-text="t('common.cancel')" @positive-click="revoke">
        <template #trigger>
          <NButton class="mr-auto" type="error" secondary :disabled="busy">
            {{ t('delivery.revoke') }}
          </NButton>
        </template>
        {{ t('delivery.revokeConfirm', { trigger: t(`delivery.trigger.${trigger}`) }) }}
      </NPopconfirm>
      <NButton type="primary" :disabled="!request || !acknowledged || busy" @click="save">
        {{ t(state === 'enabled' ? 'delivery.update' : 'delivery.enable') }}
      </NButton>
    </div>
  </div>
</template>
