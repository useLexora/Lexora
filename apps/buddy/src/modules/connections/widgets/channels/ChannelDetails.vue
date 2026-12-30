<script setup lang="ts">
import type { DeliveryApi } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelApi, MessageChannelConnection, MessageChannelProvider, MessageChannelTarget, MessageSendReceipt } from '@buddy-shared/messageChannels/messageChannelApi'
import { NAlert, NButton } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { channelBindings, sameBinding, targetRef } from '../../model/channelBindings'
import { useChannelSnapshot } from '../../state/useChannelSnapshot'
import ChannelBindings from './ChannelBindings.vue'
import ChannelDialog from './ChannelDialog.vue'
import ChannelSetupDialog from './ChannelSetupDialog.vue'
import ChannelTargetDialog from './ChannelTargetDialog.vue'

type Action = { kind: 'pause' | 'resume' | 'disconnect' | 'rebind' | 'addTarget', target?: never }
  | { kind: 'test' | 'editTarget' | 'removeTarget', target: MessageChannelTarget }

const props = defineProps<{
  api: MessageChannelApi
  delivery: DeliveryApi
  connection: MessageChannelConnection
  provider?: MessageChannelProvider
  targets: MessageChannelTarget[]
}>()
const emit = defineEmits<{ removed: [], plugins: [], refresh: [] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { snapshot: rules, failed, loading, refresh } = useChannelSnapshot(
  () => props.delivery.listRules(),
  listener => props.delivery.onChanged((kind) => {
    if (kind === 'rules')
      listener()
  }),
)
const bindings = computed(() => channelBindings(rules.value ?? [], props.targets))
const blocked = computed(() => failed.value || !rules.value)
const ready = computed(() => props.connection.status === 'ready')
const telegram = computed(() => props.connection.protocol === 'telegram-bot')
const action = shallowRef<Action>()
const affected = computed(() => {
  const target = action.value?.target
  return target ? bindings.value.filter(item => sameBinding(item.target, target)) : bindings.value
})
const receipt = shallowRef<{ bindingId: string, status: MessageSendReceipt['status'] | 'expiryUnsaved' }>()
const saving = shallowRef(false)
const error = shallowRef(false)

function close() {
  action.value = undefined
  error.value = false
}
function saved() {
  close()
  emit('refresh')
}

watch([() => props.targets, () => props.connection.status, blocked], () => {
  const next = action.value
  if (!next || saving.value)
    return
  const pendingTarget = next.target
  if ((pendingTarget && !props.targets.some(target => sameBinding(target, pendingTarget)))
    || ((pendingTarget || next.kind === 'addTarget') && !ready.value)
    || (blocked.value && next.kind !== 'test' && next.kind !== 'addTarget')
    || (next.kind === 'rebind' && !props.provider)
    || (next.kind === 'pause' && !ready.value)
    || (next.kind === 'resume' && props.connection.status !== 'disabled')) {
    close()
  }
})

async function confirm() {
  const current = action.value
  if (!current || saving.value)
    return
  const { connectionId } = props.connection
  saving.value = true
  error.value = false
  try {
    switch (current.kind) {
      case 'test': {
        const result = await props.api.test(targetRef(current.target)).catch((): MessageSendReceipt => ({ status: 'unknown' }))
        const status = result.status === 'blocked' && result.code === 'WEIXIN_SESSION_EXPIRED_UNSAVED' ? 'expiryUnsaved' : result.status
        receipt.value = { bindingId: current.target.bindingId, status }
        close()
        return
      }
      case 'pause':
      case 'resume':
        await props.api.setEnabled({ connectionId, enabled: current.kind === 'resume' })
        break
      case 'disconnect':
        if (!await props.api.removeConnection({ connectionId })) {
          error.value = true
          return
        }
        emit('removed')
        return
      case 'removeTarget':
        if (!await props.api.removeTarget(targetRef(current.target))) {
          error.value = true
          return
        }
        break
      default: return
    }
    saved()
  }
  catch {
    error.value = true
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-6 min-w-0 max-w-[820px] [overflow-wrap:anywhere]">
    <section class="flex flex-wrap justify-between items-center gap-3">
      <div class="min-w-0">
        <h2 class="m-0 mb-1 text-lg font-600 text-strong">
          {{ connection.name }}
        </h2>
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px] text-muted">
          <details v-if="provider" :key="provider.providerId" class="min-w-0 max-w-full">
            <summary class="ui-focus-ring cursor-pointer hover:text-fg" :title="provider.extensionId">
              {{ t(`channels.protocol.${connection.protocol}`) }}
            </summary>
            <div class="mt-1 text-xs select-text">
              <div class="text-fg">
                {{ provider.name }}
              </div>
              {{ provider.extensionId }}
            </div>
          </details>
          <span v-else>{{ t(`channels.protocol.${connection.protocol}`) }}</span>
          <span v-if="connection.account" class="truncate" :title="connection.account">{{ connection.account }}</span>
          <span>{{ t(`channels.status.${connection.status}`) }}</span>
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <NButton v-if="ready || connection.status === 'disabled'" size="small" :disabled="blocked" @click="action = { kind: ready ? 'pause' : 'resume' }">
          {{ t(ready ? 'channels.pause' : 'channels.resume') }}
        </NButton>
        <NButton v-if="provider" size="small" :type="connection.status === 'expired' ? 'primary' : 'default'" :disabled="blocked" @click="action = { kind: 'rebind' }">
          {{ t('channels.rebind') }}
        </NButton>
        <NButton size="small" type="error" quaternary :disabled="blocked" @click="action = { kind: 'disconnect' }">
          {{ t('channels.disconnect') }}
        </NButton>
      </div>
    </section>
    <NAlert v-if="!provider || connection.status === 'expired'" type="warning" :show-icon="false">
      {{ t(!provider ? 'channels.restorePlugin' : 'channels.expiredHint') }}
      <NButton v-if="!provider" size="small" class="mt-2" @click="emit('plugins')">
        {{ t('channels.findPlugin') }}
      </NButton>
    </NAlert>
    <section>
      <div class="flex flex-wrap items-center gap-2 justify-between mb-2">
        <h3 class="m-0 text-sm font-600 text-strong">
          {{ t('channels.targets') }}
        </h3>
        <NButton v-if="telegram && ready" size="small" secondary @click="action = { kind: 'addTarget' }">
          {{ t('channels.addTarget') }}
        </NButton>
      </div>
      <p v-if="!targets.length" class="m-0 text-muted text-[13px]">
        {{ t('channels.noTargets') }}
      </p>
      <ul v-else class="m-0 p-0 list-none">
        <li v-for="target in targets" :key="target.bindingId" class="py-3 border-b border-b-solid border-b-border">
          <div class="flex flex-wrap justify-between items-center gap-2">
            <span>{{ target.name }}</span>
            <div class="flex gap-1 flex-wrap">
              <NButton size="small" secondary :disabled="!ready" :aria-label="t('channels.testName', { name: target.name })" @click="action = { kind: 'test', target }">
                {{ t('channels.test') }}
              </NButton>
              <template v-if="telegram && ready">
                <NButton size="small" quaternary :disabled="blocked" :aria-label="t('channels.editName', { name: target.name })" @click="action = { kind: 'editTarget', target }">
                  {{ t('common.edit') }}
                </NButton>
                <NButton size="small" quaternary type="error" :disabled="blocked" :aria-label="t('channels.removeName', { name: target.name })" @click="action = { kind: 'removeTarget', target }">
                  {{ t('common.delete') }}
                </NButton>
              </template>
            </div>
          </div>
          <p v-if="receipt?.bindingId === target.bindingId" role="status" class="m-0 mt-2 text-[13px]">
            {{ t(`channels.receipt.${receipt.status}`) }}
          </p>
        </li>
      </ul>
    </section>
    <NAlert v-if="failed" role="alert" type="warning" :show-icon="false">
      {{ t('channels.rulesFailed') }}
      <NButton size="small" :loading="loading" @click="refresh()">
        {{ t('channels.retry') }}
      </NButton>
    </NAlert>
    <ChannelBindings v-else-if="rules" :bindings="bindings" />
    <span v-else role="status">{{ t('common.loading') }}</span>
  </div>
  <ChannelSetupDialog
    v-if="action?.kind === 'rebind' && provider" :api="api" :provider="provider" :connection="connection" :bindings="bindings"
    @close="close" @saved="saved"
  />
  <ChannelTargetDialog
    v-else-if="action?.kind === 'addTarget' || action?.kind === 'editTarget'" :api="api" :connection-id="connection.connectionId" :target="action.target" :bindings="affected"
    @close="close" @saved="saved"
  />
  <ChannelDialog
    v-else-if="action && action.kind !== 'rebind'" :title="t(`channels.${action.kind}`)" :submit-label="t(`channels.${action.kind}`)"
    :busy="saving" :danger="action.kind === 'disconnect' || action.kind === 'removeTarget'" @submit="confirm" @close="close"
  >
    <p class="m-0">
      {{ t(`channels.impact.${action.kind}`, { name: action.target?.name ?? connection.name }) }}
    </p>
    <ChannelBindings v-if="action.kind !== 'test'" :bindings="affected" />
    <NAlert v-if="error" type="error" role="alert" :show-icon="false">
      {{ t('channels.updateFailed') }}
    </NAlert>
  </ChannelDialog>
</template>
