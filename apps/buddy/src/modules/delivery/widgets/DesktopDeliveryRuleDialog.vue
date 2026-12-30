<script setup lang="ts">
import type { DeliveryTrigger, RemoveDeliveryRule, SaveDeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { DeliverySubject } from '../model/deliveryRules'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, useMessage } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { deliveryRuleState, matchesSubject } from '../model/deliveryRules'
import { useDeliveryRules } from '../state/useDeliveryRules'
import DeliveryRuleForm from './DeliveryRuleForm.vue'

const props = defineProps<{
  language: BuddyLocale
  subject: DeliverySubject
  label?: string
  planSaved?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const trigger = shallowRef<DeliveryTrigger>('completed')
const { data, failed, loading, pending, refresh, mutate } = useDeliveryRules(props.subject.scope === 'automation'
  ? { scope: 'automation', automationId: props.subject.automationId }
  : props.subject)
const choices = computed(() => {
  const triggers: DeliveryTrigger[] = ['completed', 'failed']
  if (props.subject.scope === 'global')
    triggers.push('approval')
  return triggers.map((value) => {
    const rule = data.value?.rules.find(rule => rule.trigger === value && matchesSubject(rule, props.subject))
    return { value, rule, state: deliveryRuleState(rule, props.subject, data.value?.targets ?? []) }
  })
})
const selected = computed(() => choices.value.find(choice => choice.value === trigger.value)?.rule)
const busy = computed(() => loading.value || pending.value || failed.value)

async function save(input: SaveDeliveryRule) {
  const result = await mutate(api => api.saveRule(input))
  if (result === 'saved')
    message.success(t('delivery.enabled'))
  if (result === 'failed')
    message.error(t('delivery.saveFailed'))
}

async function revoke(input: RemoveDeliveryRule) {
  const result = await mutate(async (api) => {
    if (!await api.removeRule(input))
      throw new Error('Delivery rule changed')
  })
  if (result === 'saved')
    message.success(t('delivery.revoked'))
  if (result === 'failed')
    message.error(t('delivery.revokeFailed'))
}
</script>

<template>
  <ContentWindowModal
    show preset="card" class="w-[min(32rem,calc(100vw-2rem))] max-h-[calc(100vh-2rem)] overflow-y-auto"
    :title="t(`delivery.title.${subject.scope}`)" :mask-closable="false" :closable="!pending" :close-on-esc="!pending"
    @update:show="!$event && !pending && emit('close')"
  >
    <div class="grid min-w-0 gap-3" :aria-busy="busy">
      <strong v-if="label" class="[overflow-wrap:anywhere]">{{ label }}</strong>
      <p v-if="planSaved" class="m-0 text-muted" role="status">
        {{ t('delivery.planSaved') }}
      </p>
      <p v-if="subject.scope === 'global'" class="m-0 text-muted">
        {{ t('delivery.globalHint') }}
      </p>
      <div v-if="failed || data?.channelsFailed" class="flex flex-wrap items-center justify-between gap-2" role="alert">
        <span class="text-danger">{{ t('delivery.loadFailed') }}</span>
        <NButton size="small" :loading="loading" :disabled="pending" @click="refresh">
          {{ t('delivery.refresh') }}
        </NButton>
      </div>
      <template v-if="data">
        <div class="flex flex-wrap gap-2">
          <NButton
            v-for="choice in choices" :key="choice.value" size="small"
            :type="trigger === choice.value ? 'primary' : 'default'" :aria-pressed="trigger === choice.value"
            :disabled="pending" @click="trigger = choice.value"
          >
            {{ t(`delivery.trigger.${choice.value}`) }} · {{ t(`delivery.state.${choice.state}`) }}
          </NButton>
        </div>
        <DeliveryRuleForm
          :key="JSON.stringify([trigger, selected?.ruleId, selected?.revision])"
          :language="language" :subject="subject" :trigger="trigger" :rule="selected" :targets="data.targets"
          :busy="busy" :channels-failed="data.channelsFailed" @save="save" @revoke="revoke"
        />
      </template>
      <span v-else-if="loading" role="status">{{ t('common.loading') }}</span>
    </div>
  </ContentWindowModal>
</template>
