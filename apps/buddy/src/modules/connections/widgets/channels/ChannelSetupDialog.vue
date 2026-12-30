<script setup lang="ts">
import type { MessageChannelApi, MessageChannelConnection, MessageChannelProvider, SaveMessageConnection } from '@buddy-shared/messageChannels/messageChannelApi'
import type { ChannelBinding } from '../../model/channelBindings'
import { useEventListener } from '@vueuse/core'
import { NAlert, NInput, NQrCode } from 'naive-ui'
import { computed, onScopeDispose, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { useChannelLogin } from '../../state/useChannelLogin'
import ChannelBindings from './ChannelBindings.vue'
import ChannelDialog from './ChannelDialog.vue'

const props = defineProps<{
  api: MessageChannelApi
  provider: MessageChannelProvider
  connection?: MessageChannelConnection
  bindings?: ChannelBinding[]
}>()
const emit = defineEmits<{ close: [], saved: [connectionId: string] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const id = useId()
const name = shallowRef(props.connection?.name ?? props.provider.name)
const credential = shallowRef('')
const secret = shallowRef('')
const saving = shallowRef(false)
const failed = shallowRef(false)
const { step, qrCode, pairingCode, verifyCode, busy, begin, verify, stop } = useChannelLogin(props.api, id => emit('saved', id))
const weixin = computed(() => props.provider.protocol === 'weixin-ilink')
const telegram = computed(() => props.provider.protocol === 'telegram-bot')
const inProgress = computed(() => step.value === 'waiting' || step.value === 'scanned' || step.value === 'pairing' || step.value === 'need_verifycode')
const submitLabel = computed(() => {
  if (!weixin.value)
    return t(props.connection ? 'channels.rebind' : 'common.save')
  if (step.value === 'need_verifycode')
    return t('common.continue')
  if (inProgress.value)
    return undefined
  return t(step.value ? 'channels.refreshQr' : 'channels.showQr')
})
const valid = computed(() => {
  if (step.value === 'need_verifycode')
    return /^\d{1,16}$/.test(verifyCode.value)
  return !!name.value.trim() && (weixin.value || !!credential.value.trim())
})

function clearCredentials() {
  credential.value = ''
  secret.value = ''
}
function close() {
  clearCredentials()
  stop()
  emit('close')
}
useEventListener(window, 'pagehide', close)
onScopeDispose(requireDesktopApi().app.onHidden(close))
onScopeDispose(clearCredentials)

async function submit() {
  if (!valid.value || saving.value || busy.value)
    return
  if (step.value === 'need_verifycode')
    return verify()
  const { providerId, protocol } = props.provider
  const base = { name: name.value.trim(), providerId, connectionId: props.connection?.connectionId }
  if (protocol === 'weixin-ilink')
    return begin(base)
  const input: SaveMessageConnection = protocol === 'telegram-bot'
    ? { ...base, protocol, token: credential.value.trim() }
    : { ...base, protocol, webhook: credential.value.trim(), secret: secret.value.trim() || undefined }
  saving.value = true
  failed.value = false
  clearCredentials()
  try {
    const result = await props.api.saveConnection(input)
    emit('saved', result.connectionId)
  }
  catch {
    failed.value = true
  }
  finally {
    saving.value = false
  }
}
</script>

<template>
  <ChannelDialog
    :title="t(connection ? 'channels.rebindTitle' : 'channels.connectTitle', { name: connection?.name ?? provider.name })"
    :submit-label="submitLabel" :busy="saving || busy" :disabled="!valid" :cancellable="weixin"
    @submit="submit" @close="close"
  >
    <template v-if="!inProgress">
      <template v-if="connection">
        <NAlert type="warning" :show-icon="false">
          {{ t('channels.rebindImpact') }}
        </NAlert>
        <ChannelBindings v-if="bindings" :bindings="bindings" />
      </template>
      <div class="grid gap-1.5">
        <label :for="`${id}-name`">{{ t('channels.connectionName') }}</label>
        <NInput v-model:value="name" :input-props="{ id: `${id}-name` }" :maxlength="128" :disabled="saving || busy" />
      </div>
      <p class="text-muted text-[13px] m-0">
        {{ t(`channels.hint.${provider.protocol}`) }}
      </p>
      <template v-if="!weixin">
        <div class="grid gap-1.5">
          <label :for="`${id}-credential`">{{ t(telegram ? 'channels.token' : 'channels.webhook') }}</label>
          <NInput
            v-model:value="credential" type="password" :maxlength="telegram ? 1024 : 4096" :disabled="saving"
            :input-props="{ id: `${id}-credential`, autocomplete: 'new-password', spellcheck: false }"
          />
        </div>
        <div v-if="!telegram" class="grid gap-1.5">
          <label :for="`${id}-secret`">{{ t('channels.secret') }}</label>
          <NInput v-model:value="secret" type="password" :maxlength="1024" :disabled="saving" :input-props="{ id: `${id}-secret`, autocomplete: 'new-password', spellcheck: false }" />
        </div>
      </template>
    </template>
    <template v-if="step && step !== 'connected'">
      <p class="m-0" role="status">
        {{ t(`channels.login.${step}`) }}
      </p>
      <NQrCode v-if="qrCode" type="svg" class="box-content max-w-full justify-self-center" :value="qrCode" :size="216" :padding="16" error-correction-level="M" />
      <strong v-if="pairingCode" class="text-center font-mono text-[22px] select-all tracking-wider">{{ pairingCode }}</strong>
      <div v-if="step === 'need_verifycode'" class="grid gap-1.5">
        <label :for="`${id}-verify`">{{ t('channels.verifyCode') }}</label>
        <NInput
          v-model:value="verifyCode" type="password" :maxlength="16" :disabled="busy" :allow-input="value => /^\d*$/.test(value)"
          :input-props="{ id: `${id}-verify`, inputmode: 'numeric', autocomplete: 'off' }"
        />
      </div>
    </template>
    <NAlert v-if="failed" type="error" :show-icon="false" role="alert">
      {{ t('channels.saveFailed') }}
    </NAlert>
  </ChannelDialog>
</template>
