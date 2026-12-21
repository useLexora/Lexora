<script setup lang="ts">
import { NButton, NPopconfirm, useMessage } from 'naive-ui'
import { computed, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useCloudAccount } from '@/modules/connections'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const props = defineProps<{ label?: string, description?: string, disabled?: boolean }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const message = useMessage()
const { account, authorization, ready, busy, act, verify } = useCloudAccount()
const blocked = computed(() => props.disabled || busy.value || !ready.value || authorization.value === undefined)
const error = computed(() => {
  const issue = authorization.value
  return issue === 'timeout' || issue === 'failed' ? t(`desktop.cloud.${issue}`) : null
})
const details = computed(() => {
  const issue = authorization.value
  if (issue === 'pending' || issue === 'required' || issue === 'denied')
    return t(`desktop.cloud.${issue}`)
  return props.description ?? account.value?.login ?? t('desktop.cloud.optional')
})

async function run(action: Parameters<typeof act>[0]) {
  try {
    const result = await act(action)
    if (result && 'confirmed' in result && !result.confirmed)
      message.warning(t('desktop.cloud.signedOutLocally'))
  }
  catch {
    message.error(t('desktop.cloud.actionFailed'))
  }
}

watch(ready, (value) => {
  if (value)
    void verify()
}, { immediate: true })
</script>

<template>
  <DesktopSettingRow :label="label ?? 'Lexora Cloud'" :description="details" :error="error" class="[overflow-wrap:anywhere]" toggle>
    <template #labelExtra>
      <slot name="labelExtra" />
    </template>
    <template #default="{ controlAttrs }">
      <NButton v-if="authorization === 'pending'" size="small" :disabled="blocked" :aria-describedby="controlAttrs['aria-describedby']" data-testid="cloud-cancel-login" @click="run('cancelCloudLogin')">
        {{ t('common.cancel') }}
      </NButton>
      <NButton v-else-if="!account" size="small" :disabled="blocked" :aria-describedby="controlAttrs['aria-describedby']" data-testid="cloud-sign-in" @click="run('cloudLogin')">
        {{ t(authorization === 'required' ? 'desktop.cloud.signInAgain' : 'desktop.cloud.signIn') }}
      </NButton>
      <slot v-else name="signedIn" :control-attrs="controlAttrs" :disabled="blocked">
        <NPopconfirm :positive-text="t('desktop.cloud.signOut')" :negative-text="t('common.cancel')" @positive-click="run('cloudLogout')">
          <template #trigger>
            <NButton size="small" :disabled="blocked" :aria-describedby="controlAttrs['aria-describedby']" data-testid="cloud-sign-out">
              {{ t('desktop.cloud.signOut') }}
            </NButton>
          </template>
          {{ t('desktop.cloud.exitConfirm') }}
        </NPopconfirm>
      </slot>
    </template>
  </DesktopSettingRow>
</template>
