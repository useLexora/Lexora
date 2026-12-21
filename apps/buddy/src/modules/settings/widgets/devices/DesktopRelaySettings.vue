<script setup lang="ts">
import type { PrivateNetworkStatus } from '@buddy-shared/privateNetwork/management'
import { relayLoginSchema } from '@buddy-shared/privateNetwork/management'
import { NButton, NFormItem, NInput, NPopconfirm, NSwitch } from 'naive-ui'
import { computed, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const props = defineProps<{
  status: PrivateNetworkStatus
  disabled: boolean
  act: (operation: () => Promise<unknown>) => Promise<boolean | undefined>
}>()
const emit = defineEmits<{ toggle: [value: boolean] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const api = requireDesktopApi().localChat.privateNetwork
const open = shallowRef(false)
const register = shallowRef(false)
const origin = shallowRef('')
const login = shallowRef('')
const password = shallowRef('')
const invitation = shallowRef('')
const description = computed(() => {
  const { relay, channels, enabled } = props.status
  if (!relay)
    return t(enabled ? 'desktop.settings.relay.signedOut' : 'desktop.settings.relay.allowFirst')
  if (!channels.relay)
    return t('connections.disabled')
  if (!enabled)
    return t('connections.paused')
  const state = relay.state === 'online' && relay.tunnels ? 'active' : relay.state
  return t(`desktop.settings.relay.${state}`)
})
const input = computed(() => relayLoginSchema.safeParse({
  origin: origin.value.trim(),
  login: login.value,
  password: password.value,
  invitation: register.value ? invitation.value : undefined,
}).data)
function close() {
  password.value = ''
  invitation.value = ''
  register.value = false
  open.value = false
}
async function submit() {
  const request = input.value
  if (!request || props.disabled || !props.status.enabled || props.status.relay)
    return
  if (await props.act(() => api.relayLogin(request)))
    close()
}
</script>

<template>
  <DesktopSettingRow :label="t('desktop.settings.relay.title')" :description="description" toggle>
    <template v-if="status.relay" #hint>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span>{{ status.relay.login }} · {{ status.relay.origin }}</span>
        <NPopconfirm :positive-text="t('desktop.settings.relay.signOut')" :negative-text="t('common.cancel')" @positive-click="act(() => api.relayLogout({}))">
          <template #trigger>
            <NButton text size="tiny" :disabled="disabled" data-testid="relay-sign-out">
              {{ t('desktop.settings.relay.signOut') }}
            </NButton>
          </template>
          {{ t('desktop.settings.relay.exitConfirm') }}
        </NPopconfirm>
      </div>
    </template>
    <template #default="{ controlAttrs }">
      <NSwitch v-if="status.relay" v-bind="controlAttrs" data-testid="connection-channel-relay" :round="false" :value="status.channels.relay" :disabled="disabled" :aria-disabled="disabled" @update:value="emit('toggle', $event)" />
      <NButton v-else size="small" :disabled="disabled || !status.enabled" :aria-describedby="controlAttrs['aria-describedby']" data-testid="relay-sign-in" @click="open = true">
        {{ t('desktop.settings.relay.signIn') }}
      </NButton>
    </template>
  </DesktopSettingRow>
  <ContentWindowModal :show="open" preset="card" class="w-[min(26rem,calc(100vw-2rem))]" :title="t('desktop.settings.relay.title')" @update:show="close">
    <form data-testid="relay-login-form" @submit.prevent="submit">
      <p class="mt-0 mb-4 text-sm text-muted">
        {{ t('desktop.settings.relay.hint') }}
      </p>
      <NFormItem :label="t('desktop.settings.relay.origin')">
        <NInput v-model:value="origin" placeholder="https://…" />
      </NFormItem>
      <NFormItem :label="t('desktop.settings.relay.login')">
        <NInput v-model:value="login" :placeholder="t('desktop.settings.relay.loginHint')" :maxlength="32" />
      </NFormItem>
      <NFormItem :label="t('desktop.settings.relay.password')">
        <NInput v-model:value="password" type="password" show-password-on="click" :placeholder="t('desktop.settings.relay.passwordHint')" :maxlength="128" />
      </NFormItem>
      <NFormItem v-if="register" :label="t('desktop.settings.relay.invitation')">
        <NInput v-model:value="invitation" type="password" :placeholder="t('desktop.settings.relay.invitation')" />
      </NFormItem>
      <div class="flex items-center justify-between gap-2">
        <NButton text :disabled="disabled" @click="register = !register">
          {{ t(register ? 'desktop.settings.relay.existing' : 'desktop.settings.relay.register') }}
        </NButton>
        <NButton type="primary" attr-type="submit" :disabled="disabled || !input || !status.enabled || !!status.relay">
          {{ t(register ? 'desktop.settings.relay.create' : 'desktop.settings.relay.signIn') }}
        </NButton>
      </div>
    </form>
  </ContentWindowModal>
</template>
