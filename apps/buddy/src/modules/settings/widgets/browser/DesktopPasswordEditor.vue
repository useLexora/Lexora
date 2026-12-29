<script setup lang="ts">
import type { BrowserPasswordsApi, PasswordChange, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { passwordOriginSchema } from '@buddy-shared/browser/browserPasswords'
import { Eye20Regular, EyeOff20Regular } from '@vicons/fluent'
import { useEventListener, useTimeoutFn } from '@vueuse/core'
import { NButton, NInput } from 'naive-ui'
import { computed, onBeforeUnmount, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { passwordError, passwordInputProps } from '@/shared/ui/browser/passwordActions'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  language: BuddyLocale
  api: BrowserPasswordsApi
  account?: SavedAccount
  mode: 'add' | 'edit' | 'remove'
  origin?: string
}>()
const emit = defineEmits<{ close: [], changed: [] }>()
const busy = defineModel<boolean>('busy', { required: true })
const { t } = useBuddyI18n(() => props.language)
const passwordId = useId()
const site = shallowRef(props.account?.origin ?? props.origin ?? '')
const username = shallowRef(props.account?.username ?? '')
const draft = shallowRef('')
const revealed = shallowRef('')
const visible = shallowRef(false)
const reading = shallowRef(false)
const error = shallowRef('')
const origin = computed(() => {
  const url = URL.parse(site.value.trim())
  return url && !url.username && !url.password && passwordOriginSchema.safeParse(url.origin).success ? url.origin : undefined
})
const ready = computed(() => {
  if (busy.value || reading.value)
    return false
  if (props.mode === 'remove')
    return !!props.account
  return !!origin.value && !!username.value.trim() && (!!draft.value || (!!props.account && username.value.trim() !== props.account.username))
})

let active = true
const timeout = useTimeoutFn(hide, 60_000, { immediate: false })
function hide() {
  timeout.stop()
  visible.value = false
  revealed.value = ''
}
function clear() {
  active = false
  hide()
  draft.value = ''
}
function close() {
  clear()
  emit('close')
}
onBeforeUnmount(clear)
useEventListener(window, 'blur', () => reading.value ? close() : hide())

function updatePassword(value: string) {
  revealed.value = ''
  draft.value = value
  if (!value)
    hide()
}

async function toggleVisibility() {
  if (busy.value || reading.value)
    return
  if (visible.value)
    return hide()
  if (!draft.value && props.account) {
    reading.value = true
    error.value = ''
    try {
      const reply = await props.api.reveal(props.account.id)
      if (!active || !document.hasFocus())
        return
      if (reply.result !== 'ok') {
        error.value = t(passwordError(reply.result))
        return
      }
      revealed.value = reply.password
    }
    catch {
      error.value = t('desktop.browser.pwError')
      return
    }
    finally {
      reading.value = false
    }
  }
  visible.value = true
  timeout.start()
}

async function submit() {
  if (!ready.value)
    return
  let command: PasswordChange
  if (props.mode === 'remove' && props.account)
    command = { action: 'remove', id: props.account.id }
  else if (origin.value)
    command = { action: 'save', id: props.account?.id, origin: origin.value, username: username.value, password: draft.value || undefined }
  else
    return
  hide()
  busy.value = true
  error.value = ''
  try {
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
    <template v-if="mode !== 'remove'">
      <label v-if="mode === 'add'">
        {{ t('desktop.browser.pwDomain') }}
        <NInput v-model:value="site" :disabled="busy" :maxlength="512" :input-props="passwordInputProps" data-testid="password-origin" placeholder="https://example.com" />
        <span v-if="origin && site !== origin" class="text-muted break-all">{{ origin }}</span>
      </label>
      <label>{{ t('desktop.browser.pwUser') }}
        <NInput v-model:value="username" :disabled="busy" :maxlength="320" :input-props="passwordInputProps" data-testid="password-username" placeholder="" />
      </label>
      <div>
        <label :for="passwordId">{{ t('desktop.browser.pwSecret') }}</label>
        <NInput
          :value="draft || revealed" :disabled="busy || reading" :type="visible ? 'text' : 'password'" :maxlength="4096"
          :input-props="{ ...passwordInputProps, id: passwordId }" data-testid="password-value" :placeholder="account ? '••••••••' : ''"
          @update:value="updatePassword"
        >
          <template #suffix>
            <NButton
              class="buddy-icon-button" quaternary size="small" :aria-label="t(visible ? 'desktop.browser.pwHide' : 'desktop.browser.pwShow')"
              :aria-pressed="visible" :disabled="busy || reading || (!draft && !account)" :loading="reading" @mousedown.prevent @click="toggleVisibility"
            >
              <DesktopIcon :component="visible ? Eye20Regular : EyeOff20Regular" :size="17" />
            </NButton>
          </template>
        </NInput>
        <span v-if="visible" class="text-muted">{{ t('desktop.browser.pwShowTime') }}</span>
      </div>
    </template>
    <span v-if="error" role="alert" class="text-danger">{{ error }}</span>
    <div class="flex justify-end gap-2">
      <NButton :disabled="busy" @click="close">
        {{ t('common.cancel') }}
      </NButton>
      <NButton attr-type="submit" :type="mode === 'remove' ? 'error' : 'primary'" data-testid="password-confirm-action" :disabled="!ready" :loading="busy">
        {{ t(mode === 'remove' ? 'desktop.browser.pwDelete' : 'desktop.browser.save') }}
      </NButton>
    </div>
  </form>
</template>
