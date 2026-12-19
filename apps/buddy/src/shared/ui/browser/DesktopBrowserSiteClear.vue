<script setup lang="ts">
import type { BrowserClearSiteDataInput } from '@buddy-shared/browser/browserData'
import type { DesktopBrowserApi } from '@buddy-shared/browser/browserDesktopApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NAlert, NButton, useMessage } from 'naive-ui'
import { computed, onBeforeUnmount, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{
  browser: Pick<DesktopBrowserApi, 'clearSiteData'>
  language: BuddyLocale
  target: BrowserClearSiteDataInput
}>()
const emit = defineEmits<{ close: [], refresh: [] }>()
const busy = defineModel<boolean>('busy', { required: true })
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const error = shallowRef<'BROWSER_IN_USE' | 'BROWSER_CLEAR_FAILED'>()
const notice = computed(() => {
  if (props.target.kind === 'domainCookies')
    return t('desktop.browser.siteClearDomainNotice')
  if (props.target.kind === 'hostCookies')
    return t('desktop.browser.siteClearHostNotice')
  return t('desktop.browser.siteClearOriginNotice')
})
let mounted = true
onBeforeUnmount(() => {
  mounted = false
})

function cancel() {
  if (busy.value)
    return
  emit('close')
  if (error.value === 'BROWSER_CLEAR_FAILED')
    emit('refresh')
}

async function clear() {
  if (busy.value)
    return
  busy.value = true
  error.value = undefined
  try {
    const result = await props.browser.clearSiteData(props.target)
    if (!mounted)
      return
    if (!result.ok) {
      error.value = result.code
      return
    }
    message.success(t('desktop.browser.siteCleared'))
    emit('close')
    emit('refresh')
  }
  catch {
    if (mounted)
      error.value = 'BROWSER_CLEAR_FAILED'
  }
  finally {
    if (mounted)
      busy.value = false
  }
}
</script>

<template>
  <section class="grid min-w-0 gap-3 text-[0.8rem] leading-relaxed" data-testid="browser-site-confirm">
    <strong class="break-all text-strong" dir="ltr">{{ 'origin' in target ? target.origin : target.host }}</strong>
    <p class="m-0">
      {{ notice }}
    </p>
    <NAlert type="warning" :show-icon="false">
      {{ t('desktop.browser.siteClearWarning') }}
    </NAlert>
    <p v-if="error" class="m-0 text-danger" role="alert">
      {{ t(error === 'BROWSER_IN_USE' ? 'desktop.browser.clearInUse' : 'desktop.browser.clearFailed') }}
    </p>
    <footer class="flex justify-end gap-2">
      <NButton :disabled="busy" @click="cancel">
        {{ t('desktop.browser.cancel') }}
      </NButton>
      <NButton type="error" :loading="busy" @click="clear">
        {{ t('desktop.browser.deleteData') }}
      </NButton>
    </footer>
  </section>
</template>
