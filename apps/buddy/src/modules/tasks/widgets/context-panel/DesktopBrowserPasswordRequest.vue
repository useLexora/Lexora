<script setup lang="ts">
import type { DesktopBrowserApi, DesktopBrowserState } from '@buddy-electron/shared/desktopApi'
import type { BrowserCertificateInteraction } from '@buddy-shared/browser/browserInteraction'
import type { PasswordReply, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { InputInst } from 'naive-ui'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton, NCheckbox, NInput, useMessage } from 'naive-ui'
import { computed, nextTick, onBeforeUnmount, onMounted, shallowRef, useId, useTemplateRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useTaskEnvironment } from '@/modules/tasks/taskContext'
import { passwordError, passwordInputProps } from '@/shared/ui/browser/passwordActions'
import DesktopBrowserAccountPicker from './DesktopBrowserAccountPicker.vue'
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
const panel = useTemplateRef('panel')
const usernameInput = useTemplateRef<InputInst>('usernameInput')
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
const canList = !otp.value && !props.privateMode && !props.certificate && props.request.origin.startsWith('https:') && !!api.passwords
const view = shallowRef<'loading' | 'accounts' | 'manual'>(canList ? 'loading' : 'manual')
const accounts = shallowRef<SavedAccount[]>([])
const canSave = shallowRef(false)
const username = shallowRef('')
const save = shallowRef(false)
const existing = computed(() => accounts.value.find(item => item.username === username.value.trim()))
const switchLabel = computed(() => {
  if (view.value === 'manual')
    return t('desktop.context.browserAuthBack')
  return t(login.value ? 'desktop.context.browserAuthOtherAccount' : 'desktop.context.browserAuthManualPassword')
})
const ready = computed(() => hasPassword.value && (!(login.value || save.value) || !!username.value.trim()))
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
  if (!canList)
    return
  try {
    const [preferences, entries] = await Promise.all([
      api.passwords.settings(),
      api.passwords.list(props.request.origin),
    ])
    if (!panel.value)
      return
    canSave.value = preferences.enabled
    accounts.value = entries.slice(0, 100)
    view.value = accounts.value.length ? 'accounts' : 'manual'
  }
  catch {
    view.value = 'manual'
  }
})

function switchView() {
  if (view.value === 'manual') {
    clearInput()
    view.value = 'accounts'
    return
  }
  view.value = 'manual'
  void nextTick(() => (usernameInput.value ?? input.value)?.focus())
}

function useSaved(id: string, reuse: boolean) {
  return submitPrivate({ ...target.value, ...intent.value, choice: 'use', id, ...(reuse && { reuse }) })
}

async function submitPrivate(reply: PasswordReply) {
  if (action.value)
    return
  action.value = 'submit'
  try {
    const result = await api.passwords.respond(reply)
    if (!panel.value)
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
    if (!panel.value)
      return
    action.value = undefined
    message.error(t('desktop.browser.pwError'))
  }
}

function clearInput() {
  username.value = ''
  hasPassword.value = save.value = false
  if (input.value?.inputElRef)
    input.value.inputElRef.value = ''
  input.value?.clear()
}
onBeforeUnmount(clearInput)

function submitManual() {
  const password = input.value?.inputElRef?.value
  if (!password || !ready.value || action.value)
    return
  if (canSave.value && save.value)
    return submitPrivate({ ...target.value, ...intent.value, choice: 'save', username: username.value, password, id: existing.value?.id })
  const submit = !!props.request.submit
  if (!login.value && !otp.value && !submit)
    return respond(password)
  const reply = login.value
    ? { kind: 'login' as const, username: username.value.trim(), password, submit }
    : otp.value ? { kind: 'otp' as const, code: password, submit } : { kind: 'password' as const, password, submit }
  return submitPrivate({ ...target.value, choice: 'input', reply })
}

async function respond(password: string | null) {
  if (action.value)
    return
  action.value = password === null ? 'cancel' : 'submit'
  clearInput()
  try {
    const accepted = await api.respondToPassword(props.sessionId, props.request.id, password)
    if (!panel.value)
      return
    action.value = 'closed'
    if (!accepted)
      message.warning(t('desktop.context.browserPasswordExpired'))
  }
  catch {
    if (!panel.value)
      return
    action.value = undefined
    message.error(t(password === null ? 'desktop.context.browserPasswordCancelFailed' : 'desktop.context.browserPasswordFailed'))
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
  if (event.key === 'Escape')
    void respond(null)
  else
    void submitManual()
}
</script>

<template>
  <div
    v-if="action !== 'closed'" ref="panel"
    class="desktop-browser-password-request grid w-full min-w-0 flex-none gap-1.5 text-fg text-[0.75rem] leading-normal px-3 pt-1 pb-3"
    data-testid="browser-password-request"
    role="group" :aria-labelledby="`${inputId}-label`" :aria-describedby="`${inputId}-hint`" :aria-busy="!!action || view === 'loading'"
    @keydown.exact="handleKeydown" @paste="handlePaste"
  >
    <div :id="`${inputId}-label`" class="min-w-0 font-600">
      <span class="sr-only">{{ t(browserPasswordTitle(request.mode)) }} · {{ t('desktop.context.browserPasswordFor') }}</span>
      <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ request.origin }}</bdi>
    </div>
    <span :id="`${inputId}-hint`" class="text-muted">
      {{ t(request.submit ? 'desktop.context.browserAuthSubmitHint' : 'desktop.context.browserPasswordHint') }}
      <span v-if="certificate" class="font-600 text-warning">{{ t('desktop.context.browserPasswordCertificate') }} <bdi dir="ltr" class="font-mono [overflow-wrap:anywhere]">{{ certificate.error }} · SHA-256 {{ certificate.fingerprint }}</bdi></span>
      <span v-else-if="request.origin.startsWith('http:')" class="font-600 text-warning">{{ t('desktop.context.browserPasswordHttp') }}</span>
    </span>
    <span v-if="view === 'loading'" role="status" class="text-muted">{{ t('common.loading') }}</span>
    <DesktopBrowserAccountPicker
      v-else-if="view === 'accounts'" :accounts="accounts" :language="language" :busy="!!action"
      :submit="request.submit" :allow-reuse="login && request.allowReuse" @select="useSaved"
    />
    <template v-else>
      <NInput
        v-if="login || save" ref="usernameInput" v-model:value="username" size="small" :disabled="!!action" :maxlength="320" :placeholder="t('desktop.browser.pwUser')"
        :input-props="usernameProps"
      />
      <NInput
        ref="input" type="password" show-password-on="click" size="small" class="min-w-0" :placeholder="inputLabel"
        :input-props="inputProps" :disabled="!!action"
        @update:value="hasPassword = !!$event"
      />
      <NCheckbox v-if="canSave" v-model:checked="save" :disabled="!!action" size="small" data-testid="browser-password-save">
        {{ t(existing ? 'desktop.browser.pwUpdate' : 'desktop.browser.pwSave') }}
      </NCheckbox>
    </template>
    <div class="flex flex-wrap items-center justify-end gap-2">
      <NButton v-if="accounts.length" size="small" text type="primary" class="mr-auto" data-testid="browser-password-switch" :disabled="!!action" @click="switchView">
        {{ switchLabel }}
      </NButton>
      <NButton size="small" data-testid="browser-password-cancel" :disabled="!!action" :loading="action === 'cancel'" @click="respond(null)">
        {{ t('common.cancel') }}
      </NButton>
      <NButton v-if="view === 'manual'" ref="confirmButton" size="small" type="primary" data-testid="browser-password-submit" :disabled="!!action || !ready" :loading="action === 'submit'" @click="submitManual">
        {{ submitLabel }}
      </NButton>
    </div>
  </div>
</template>
