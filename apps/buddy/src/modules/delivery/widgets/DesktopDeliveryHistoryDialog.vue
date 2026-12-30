<script setup lang="ts">
import type { DeliveryRecord } from '@buddy-shared/delivery/deliveryApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NPopconfirm, useMessage } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import DesktopRiskConfirmationDialog from '@/shared/ui/confirmation/DesktopRiskConfirmationDialog.vue'
import { deliveryTargets, targetKey } from '../model/deliveryRules'
import { useDeliveryResource } from '../state/useDeliveryResource'

const props = defineProps<{
  language: BuddyLocale
  occurrence?: { id: string, automationName: string, scheduledFor: string }
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const cursor = shallowRef<string>()
const { data, pending, loading, failed, refresh, mutate } = useDeliveryResource('records', (delivery) => {
  const occurrenceId = props.occurrence?.id
  return delivery.listDeliveries({ ...(occurrenceId && { occurrenceId }), ...(cursor.value && { cursor: cursor.value }) })
}, (page, snapshot) => {
  const occurrenceId = props.occurrence?.id
  const targets = new Map(deliveryTargets(snapshot).map(item => [item.key, item]))
  const records = occurrenceId ? page.items.filter(item => item.occurrenceId === occurrenceId) : page.items
  const rows = records.map((record) => {
    const target = targets.get(targetKey(record.target))
    // A consumed one-shot grant can still authorize this attempt, even though it no longer appears in listRules.
    return { record, target, retryable: record.retryable && target?.available === true }
  })
  return { rows, nextCursor: page.nextCursor, channelsFailed: snapshot === null }
})
const busy = computed(() => loading.value || pending.value || failed.value)
const riskOpen = shallowRef(false)
const risk = shallowRef<DeliveryRecord | null>(null)
const riskRow = computed(() => risk.value && findRetry(risk.value))
const clock = computed(() => new Intl.DateTimeFormat(props.language, { dateStyle: 'medium', timeStyle: 'medium' }))
watch(riskRow, (row) => {
  if (!row) {
    riskOpen.value = false
    risk.value = null
  }
})

function source(record: DeliveryRecord) {
  return record.scope === 'automation' && !record.occurrenceId
    ? t('delivery.source.blocked')
    : t(`delivery.source.${record.scope}`)
}

function retryPrompt(record: DeliveryRecord, target: string) {
  return t('delivery.retryConfirm', {
    source: source(record),
    time: clock.value.format(new Date(record.createdAt)),
    content: t(`delivery.content.${record.content}`),
    target,
  })
}

function reason(code: string) {
  if (code === 'RESULT_TOO_LONG')
    return t('delivery.resultTooLong')
  if (code === 'RESULT_UNAVAILABLE')
    return t('delivery.resultUnavailable')
  return t('delivery.reason', { code })
}

function findRetry(record: DeliveryRecord) {
  return data.value?.rows.find(row => row.retryable && row.record.deliveryId === record.deliveryId && row.record.attempt === record.attempt
    && row.record.status === record.status && targetKey(row.record.target) === targetKey(record.target))
}

function confirmRisk(record: DeliveryRecord) {
  risk.value = record
  riskOpen.value = true
}

async function retry(record: DeliveryRecord, confirmed = false) {
  if (!findRetry(record) || (record.status === 'unknown' && !confirmed))
    return
  const result = await mutate(api => api.retry({
    deliveryId: record.deliveryId,
    expectedAttempt: record.attempt,
    ...(record.status === 'unknown' ? { confirmDuplicateRisk: true } : {}),
  }))
  if (result === 'saved')
    message.success(t('delivery.retryRequested'))
  if (result === 'failed')
    message.error(t('delivery.retryFailed'))
}

function changePage(next?: string) {
  cursor.value = next
  void refresh()
}
</script>

<template>
  <ContentWindowModal
    show preset="card" class="w-[min(32rem,calc(100vw-2rem))] max-h-[calc(100vh-2rem)] overflow-y-auto"
    :title="t('delivery.history')" :mask-closable="false" :closable="!pending" :close-on-esc="!pending"
    @update:show="!$event && !pending && emit('close')"
  >
    <div class="grid gap-3 [overflow-wrap:anywhere]" :aria-busy="busy">
      <div v-if="occurrence">
        {{ occurrence.automationName }} · {{ clock.format(new Date(occurrence.scheduledFor)) }}
      </div>
      <div v-if="failed || data?.channelsFailed" class="flex flex-wrap justify-between gap-2" role="alert">
        <span class="text-danger">{{ t('delivery.loadFailed') }}</span>
        <NButton size="small" :loading="loading" :disabled="pending" @click="refresh">
          {{ t('delivery.refresh') }}
        </NButton>
      </div>
      <span v-if="!data && loading" role="status">{{ t('common.loading') }}</span>
      <span v-else-if="data && !data.rows.length" class="text-muted">{{ t(occurrence ? 'delivery.noRecords' : 'delivery.emptyHistory') }}</span>
      <div v-for="{ record, target, retryable } in data?.rows" :key="`${record.deliveryId}:${record.attempt}`" class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <div class="grid gap-1">
          <strong>{{ target?.label ?? t('delivery.invalidTarget') }} · {{ t(`delivery.status.${record.status}`) }}</strong>
          <span class="text-muted text-[12px]">
            <time :datetime="record.createdAt">{{ clock.format(new Date(record.createdAt)) }}</time>
            · {{ source(record) }} · {{ t(`delivery.trigger.${record.trigger}`) }} · {{ t(`delivery.content.${record.content}`) }}
          </span>
          <span v-if="record.code" class="text-muted text-[12px]">{{ reason(record.code) }}</span>
          <span v-if="target?.weixin" class="text-warning text-[12px]">{{ t('delivery.weixin') }}</span>
        </div>
        <NButton v-if="retryable && record.status === 'unknown'" size="small" :disabled="busy" @click="confirmRisk(record)">
          {{ t('delivery.retry') }}
        </NButton>
        <NPopconfirm v-else-if="retryable && record.status === 'failed'" :positive-text="t('delivery.retry')" :negative-text="t('common.cancel')" @positive-click="retry(record)">
          <template #trigger>
            <NButton size="small" :disabled="busy">
              {{ t('delivery.retry') }}
            </NButton>
          </template>
          {{ retryPrompt(record, target?.label ?? '') }}
        </NPopconfirm>
      </div>
      <div v-if="cursor || data?.nextCursor" class="flex flex-wrap gap-2">
        <NButton v-if="cursor" size="small" :disabled="busy" @click="changePage()">
          {{ t('delivery.firstPage') }}
        </NButton>
        <NButton v-if="data?.nextCursor" size="small" :disabled="busy" @click="changePage(data.nextCursor)">
          {{ t('delivery.nextPage') }}
        </NButton>
      </div>
    </div>
  </ContentWindowModal>
  <DesktopRiskConfirmationDialog
    v-if="riskRow" v-model:show="riskOpen"
    :text="{
      title: t('delivery.duplicateRisk'),
      description: retryPrompt(riskRow.record, riskRow.target?.label ?? ''),
      acknowledgement: t('delivery.acknowledgeRisk'),
      cancelLabel: t('common.cancel'),
      confirmLabel: t('delivery.retry'),
    }"
    @confirm="retry(riskRow.record, true)"
  />
</template>
