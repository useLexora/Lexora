<script setup lang="ts">
import type { BrowserPasswordsApi, PasswordChange, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { passwordOriginSchema } from '@buddy-shared/browser/browserPasswords'
import { useEventListener, useTimeoutFn } from '@vueuse/core'
import { NButton, NInput } from 'naive-ui'
import { computed, onBeforeUnmount, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { passwordError, passwordInputProps } from '@/shared/ui/browser/passwordActions'

const props = defineProps<{
  language: BuddyLocale
  api: BrowserPasswordsApi
  configured: boolean
  account?: SavedAccount
  mode: 'add' | 'edit' | 'remove' | 'rotate'
  origin?: string
}>()
const emit = defineEmits<{ close: [], changed: [] }>()
const busy = defineModel<boolean>('busy', { required: true })
const { t } = useBuddyI18n(() => props.language)
const site = shallowRef(props.account?.origin ?? props.origin ?? '')
const username = shallowRef(props.account?.username ?? '')
const secret = shallowRef('')
const passphrase = shallowRef('')
const next = shallowRef('')
const confirm = shallowRef('')
const unlocked = shallowRef(false)
const error = shallowRef('')
const editing = computed(() => props.mode === 'add' || unlocked.value)
const newLock = computed(() => !props.configured || props.mode === 'rotate')
const origin = computed(() => {
  const url = URL.parse(site.value.trim())
  return url && !url.username && !url.password && passwordOriginSchema.safeParse(url.origin).success ? url.origin : undefined
})
const ready = computed(() => !busy.value && (!props.configured || passphrase.value.length >= 8)
  && (!newLock.value || (next.value.length >= 8 && next.value === confirm.value))
  && (!editing.value || (origin.value && username.value.trim() && secret.value)))
function clear() {
  secret.value = passphrase.value = next.value = confirm.value = ''
}
let active = true
function close() {
  active = false
  clear()
  emit('close')
}
onBeforeUnmount(() => {
  active = false
  clear()
})
const timeout = useTimeoutFn(close, 60_000, { immediate: false })
useEventListener(window, 'blur', () => {
  if (props.mode === 'edit' && !busy.value)
    close()
})

async function submit() {
  if (!ready.value)
    return
  busy.value = true
  error.value = ''
  try {
    const auth = passphrase.value
    if (props.mode === 'edit' && !unlocked.value && props.account) {
      const reply = await props.api.reveal(props.account.id, auth)
      if (!active || !document.hasFocus()) {
        close()
        return
      }
      if (reply.result !== 'ok' || !reply.password) {
        error.value = t(reply.result === 'ok' ? 'desktop.browser.pwError' : passwordError(reply.result))
        return
      }
      secret.value = reply.password
      unlocked.value = true
      timeout.start()
      return
    }
    let command: PasswordChange
    if (props.mode === 'rotate')
      command = { action: 'rotate', passphrase: auth, next: next.value }
    else if (props.mode === 'remove' && props.account)
      command = { action: 'remove', id: props.account.id, passphrase: auth }
    else if (editing.value && origin.value)
      command = { action: 'save', id: props.account?.id, origin: origin.value, username: username.value, password: secret.value, passphrase: props.configured ? auth : next.value }
    else
      return
    const result = await props.api.change(command)
    if (result === 'ok') {
      clear()
      emit('changed')
    }
    else {
      error.value = t(passwordError(result))
    }
  }
  catch {
    error.value = t('desktop.browser.pwError')
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="grid gap-3 text-[0.82rem]" autocomplete="off" @submit.prevent="submit">
    <strong v-if="mode === 'remove'">{{ t('desktop.browser.pwRemove') }}</strong>
    <bdi v-if="account" class="break-all">{{ account.origin }} · {{ account.username }}</bdi>
    <template v-if="editing">
      <label v-if="mode === 'add'">
        {{ t('desktop.browser.pwDomain') }}
        <NInput v-model:value="site" :disabled="busy" :maxlength="512" :input-props="passwordInputProps" data-testid="password-origin" placeholder="https://example.com" />
        <span v-if="origin && site !== origin" class="text-muted break-all">{{ origin }}</span>
      </label>
      <label>{{ t('desktop.browser.pwUser') }}
        <NInput v-model:value="username" :disabled="busy" :maxlength="320" :input-props="passwordInputProps" data-testid="password-username" placeholder="" />
      </label>
      <label>{{ t('desktop.browser.pwSecret') }}
        <NInput v-model:value="secret" :disabled="busy" type="password" show-password-on="click" :maxlength="4096" :input-props="passwordInputProps" data-testid="password-value" placeholder="" />
      </label>
      <span v-if="unlocked" class="text-muted">{{ t('desktop.browser.pwShowTime') }}</span>
    </template>
    <label v-if="configured && !unlocked">{{ t('desktop.browser.pwLock') }}
      <NInput v-model:value="passphrase" :disabled="busy" type="password" :maxlength="256" :input-props="passwordInputProps" data-testid="password-auth" placeholder="" />
    </label>
    <template v-if="newLock">
      <label>{{ t('desktop.browser.pwCreateLock') }}
        <NInput v-model:value="next" :disabled="busy" type="password" :maxlength="256" :input-props="passwordInputProps" data-testid="password-new-auth" placeholder="" />
      </label>
      <label>{{ t('desktop.browser.pwConfirm') }}
        <NInput v-model:value="confirm" :disabled="busy" type="password" :maxlength="256" :input-props="passwordInputProps" data-testid="password-confirm" placeholder="" />
      </label>
      <span class="text-muted">{{ t(confirm && confirm !== next ? 'desktop.browser.pwMismatch' : 'desktop.browser.pwLockHint') }}</span>
    </template>
    <span v-if="error" role="alert" class="text-danger">{{ error }}</span>
    <div class="flex justify-end gap-2">
      <NButton :disabled="busy" @click="close">
        {{ t('common.cancel') }}
      </NButton>
      <NButton attr-type="submit" :type="mode === 'remove' ? 'error' : 'primary'" data-testid="password-confirm-action" :disabled="!ready" :loading="busy">
        {{ t(mode === 'remove' ? 'desktop.browser.pwDelete' : mode === 'edit' && !unlocked ? 'desktop.browser.pwUnlock' : 'desktop.browser.save') }}
      </NButton>
    </div>
  </form>
</template>
