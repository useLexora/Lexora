<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserCertificateInteraction } from '@buddy-shared/browser/browserInteraction'
import type { BrowserPasswordSettings, PasswordReply, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NCheckbox, NInput, NScrollbar, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, onMounted, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { passwordError, passwordInputProps } from '@/shared/ui/browser/passwordActions'
import { browserPasswordTitle } from './useBrowserPasswordPanels'

const props = defineProps<{
  api?: Pick<DesktopBrowserApi, 'respondToPassword' | 'passwords'>
  certificate?: BrowserCertificateInteraction
  privateMode?: boolean
  sessionId: string
  request: NonNullable<DesktopBrowserState['passwordRequest']>
  language: BuddyLocale
}>()
const api = props.api ?? useTaskEnvironment().browser
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const input = useTemplateRef<InputInst>('input')
const confirmButton = useTemplateRef<InstanceType<typeof NButton>>('confirmButton')
const inputId = useId()
const login = computed(() => props.request.mode === 'login')
const otp = computed(() => props.request.mode === 'otp')
const inputLabel = computed(() => t(otp.value ? 'desktop.context.browserOtp' : 'desktop.browser.pwSecret'))
const usernameProps = computed(() => ({
  ...passwordInputProps,
  'aria-label': t('desktop.browser.pwUser'),
  'data-testid': 'browser-password-username',
}))
const inputProps = computed(() => ({
  ...passwordInputProps,
  'id': inputId,
  'aria-describedby': `${inputId}-hint`,
  'aria-label': inputLabel.value,
  'data-testid': 'browser-password-input',
  'maxlength': otp.value ? 128 : 4096,
}))
const hasPassword = shallowRef(false)
const action = shallowRef<'submit' | 'cancel' | 'closed'>()
const settings = shallowRef<BrowserPasswordSettings>()
const accounts = shallowRef<SavedAccount[]>([])
const username = shallowRef('')
const passphrase = shallowRef('')
const confirm = shallowRef('')
const save = shallowRef(false)
const reuse = shallowRef(false)
const existing = computed(() => accounts.value.find(item => item.username === username.value.trim()))
const canSave = computed(() => !otp.value && settings.value?.enabled)
const canReuse = computed(() => login.value && props.request.allowReuse && accounts.value.length > 0)
const ready = computed(() => hasPassword.value && (!login.value || !!username.value.trim()) && (!save.value
  || (!!username.value.trim() && passphrase.value.length >= 8 && (settings.value?.configured || passphrase.value === confirm.value))))
const submitLabel = computed(() => {
  if (!save.value)
    return t(props.request.submit ? 'desktop.context.browserAuthSubmit' : 'desktop.context.browserPasswordSubmit')
  if (props.request.submit)
    return t(existing.value ? 'desktop.context.browserAuthUpdateSubmit' : 'desktop.context.browserAuthSaveSubmit')
  return t(existing.value ? 'desktop.browser.pwUpdateFill' : 'desktop.browser.pwSaveFill')
})
const target = computed(() => ({ sessionId: props.sessionId, requestId: props.request.id }))
const intent = computed(() => ({
  ...(login.value ? { mode: 'login' as const } : {}),
  ...(props.request.submit ? { submit: true } : {}),
}))
onMounted(async () => {
  if (otp.value || props.privateMode || props.certificate || !props.request.origin.startsWith('https:') || !api.passwords)
    return
  try {
    const [preferences, entries] = await Promise.all([
      api.passwords.settings(),
      api.passwords.list(props.request.origin),
    ])
    if (input.value) {
      settings.value = preferences
      accounts.value = entries.slice(0, 100)
    }
  }
  catch {
    settings.value = undefined
  }
})

function useSaved(id: string) {
  const grant = canReuse.value && reuse.value ? { reuse: true } : {}
  return submitPrivate({ ...target.value, ...intent.value, ...grant, choice: 'use', id })
}

async function submitPrivate(reply: PasswordReply) {
  if (action.value)
    return
  action.value = 'submit'
  try {
    const result = await api.passwords.respond(reply)
    if (!input.value)
      return
    if (result !== 'ok')
      message.warning(t(passwordError(result)))
    if (result === 'ok' || result === 'expired' || result === 'not-saved') {
      clearInput()
      action.value = 'closed'
    }
    else {
      action.value = undefined
    }
  }
  catch {
    if (!input.value)
      return
    action.value = undefined
    message.error(t('desktop.browser.pwError'))
  }
}

function clearInput() {
  username.value = passphrase.value = confirm.value = ''
  hasPassword.value = reuse.value = false
  if (input.value?.inputElRef)
    input.value.inputElRef.value = ''
  input.value?.clear()
}
onBeforeUnmount(clearInput)

async function respond(choice: 'submit' | 'cancel') {
  const field = input.value?.inputElRef
  if (!field || action.value || (choice === 'submit' && (!field.value || !ready.value)))
    return
  if (choice === 'submit') {
    const password = field.value
    if (canSave.value && save.value)
      return submitPrivate({ ...target.value, ...intent.value, choice: 'save', username: username.value, password, passphrase: passphrase.value, id: existing.value?.id })
    if (login.value || otp.value || props.request.submit) {
      const submit = !!props.request.submit
      const reply = login.value
        ? { kind: 'login' as const, username: username.value.trim(), password, submit }
        : otp.value ? { kind: 'otp' as const, code: password, submit } : { kind: 'password' as const, password, submit }
      return submitPrivate({ ...target.value, choice: 'input', reply })
    }
  }
  action.value = choice
  const password = choice === 'submit' ? field.value : null
  clearInput()
  try {
    const accepted = await api.respondToPassword(props.sessionId, props.request.id, password)
    if (!input.value)
      return
    action.value = 'closed'
    if (!accepted)
      message.warning(t('desktop.context.browserPasswordExpired'))
  }
  catch {
    if (!input.value)
      return
    action.value = undefined
    message.error(t(choice === 'cancel' ? 'desktop.context.browserPasswordCancelFailed' : 'desktop.context.browserPasswordFailed'))
  }
}

function handlePaste(event: ClipboardEvent) {
  const field = event.target as HTMLInputElement
  if (field.value && field.selectionStart === field.selectionEnd && event.clipboardData?.getData('text/plain') === field.value)
    event.preventDefault()
  event.stopPropagation()
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented || event.repeat)
    return
  if (event.key !== 'Escape' && !(event.key === 'Enter' && event.target === input.value?.inputElRef))
    return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Enter' && (props.request.submit || save.value)) {
    confirmButton.value?.$el.focus()
    return
  }
  void respond(event.key === 'Escape' ? 'cancel' : 'submit')
}
</script>

<template>
  <div
    v-if="action !== 'closed'"
    class="desktop-browser-password-request grid w-full min-w-0 flex-none gap-1 text-fg text-[0.75rem] leading-normal px-3 pt-1 pb-3"
    data-testid="browser-password-request"
    role="group" :aria-labelledby="`${inputId}-label`" :aria-busy="!!action"
    @keydown.exact="handleKeydown" @paste="handlePaste"
  >
    <label :id="`${inputId}-label`" :for="inputId" class="min-w-0 font-600">
      <span class="sr-only">{{ t(browserPasswordTitle(request.mode)) }} · </span>
      {{ t('desktop.context.browserPasswordFor') }}
      <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ request.origin }}</bdi>
    </label>
    <span :id="`${inputId}-hint`" class="text-muted">
      {{ t(request.submit ? 'desktop.context.browserAuthSubmitHint' : 'desktop.context.browserPasswordHint') }}
      <span v-if="certificate" class="font-600 text-warning">{{ t('desktop.context.browserPasswordCertificate') }} <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ certificate.error }} · SHA-256 {{ certificate.fingerprint }}</bdi></span>
      <span v-else-if="request.origin.startsWith('http:')" class="font-600 text-warning">{{ t('desktop.context.browserPasswordHttp') }}</span>
    </span>
    <div v-if="accounts.length" class="grid min-w-0 gap-1.5 border-b border-b-solid border-border py-2 mb-1">
      <span>{{ t(login ? 'desktop.context.browserAuthUseLogin' : 'desktop.browser.pwSelect') }}</span>
      <NCheckbox v-if="canReuse" v-model:checked="reuse" :disabled="!!action" size="small" data-testid="browser-password-reuse">
        {{ t(request.submit ? 'desktop.context.browserAuthReuseSubmit' : 'desktop.context.browserAuthReuse') }}
      </NCheckbox>
      <span v-if="canReuse && reuse" class="text-muted">{{ t('desktop.context.browserAuthReuseHint') }}</span>
      <NScrollbar style="max-height: 8rem" content-class="flex flex-wrap gap-1.5">
        <NButton v-for="item in accounts" :key="item.id" :disabled="!!action" size="small" class="max-w-full !h-auto min-h-7 py-1" data-testid="browser-password-use" @click="useSaved(item.id)">
          <span class="whitespace-normal break-all">
            <bdi>{{ item.username }}</bdi>
            <span v-if="request.submit"> · {{ t('desktop.context.browserAuthSubmit') }}</span>
          </span>
        </NButton>
      </NScrollbar>
    </div>
    <NInput
      v-if="login || save" v-model:value="username" size="small" :disabled="!!action" :maxlength="320" :placeholder="t('desktop.browser.pwUser')"
      :input-props="usernameProps"
    />
    <NInput
      ref="input" type="password" show-password-on="click" size="small" class="min-w-0" :placeholder="inputLabel"
      :input-props="inputProps" :disabled="!!action"
      @update:value="hasPassword = !!$event"
    />
    <NCheckbox v-if="canSave" v-model:checked="save" :disabled="!!action" size="small">
      {{ t(existing ? 'desktop.browser.pwUpdate' : 'desktop.browser.pwSave') }}
    </NCheckbox>
    <template v-if="canSave && save">
      <div class="flex flex-wrap gap-2">
        <NInput v-model:value="passphrase" type="password" class="min-w-0 flex-[1_1_10rem]" size="small" :disabled="!!action" :maxlength="256" :placeholder="t(settings?.configured ? 'desktop.browser.pwLock' : 'desktop.browser.pwCreateLock')" :input-props="{ ...passwordInputProps, 'aria-label': t('desktop.browser.pwLock') }" />
        <NInput v-if="!settings?.configured" v-model:value="confirm" type="password" class="min-w-0 flex-[1_1_9rem]" size="small" :maxlength="256" :disabled="!!action" :placeholder="t('desktop.browser.pwConfirm')" :input-props="{ ...passwordInputProps, 'aria-label': t('desktop.browser.pwConfirm') }" />
      </div>
      <span v-if="!settings?.configured" class="text-muted">{{ t(confirm && passphrase !== confirm ? 'desktop.browser.pwMismatch' : 'desktop.browser.pwLockHint') }}</span>
    </template>
    <div class="flex flex-wrap justify-end gap-2 mt-1">
      <NButton size="small" data-testid="browser-password-cancel" :disabled="!!action" :loading="action === 'cancel'" @click="respond('cancel')">
        {{ t('common.cancel') }}
      </NButton>
      <NButton ref="confirmButton" size="small" type="primary" data-testid="browser-password-submit" :disabled="!!action || !ready" :loading="action === 'submit'" @click="respond('submit')">
        {{ submitLabel }}
      </NButton>
    </div>
  </div>
</template>
