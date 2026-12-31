<script setup lang="ts">
import type { DesktopBrowserApi } from '@buddy-electron/shared/desktopApi'
import type { BrowserSource } from '@buddy-shared/browser/session'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { browserSourceSchema } from '@buddy-shared/browser/session'
import { NButton, NDropdown, NSelect, useMessage } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'

const props = defineProps<{
  language: BuddyLocale
  browser: Pick<DesktopBrowserApi, 'revokeSource'>
  value: BrowserSource
  pending: boolean
  save: (source: BrowserSource) => Promise<boolean>
}>()
const { t } = useBuddyI18n(() => props.language)
const message = useMessage()
const sources = computed(() => browserSourceSchema.options.map(value => ({ value, label: t(`desktop.chat.browserSource.${value}`) })))
const revokeOptions = computed(() => sources.value.map(({ value, label }) => ({ key: value, label: t('desktop.browser.revokeSourceAction', { source: label }) })))
const revoking = shallowRef(false)
let disposed = false
onScopeDispose(() => {
  disposed = true
})

async function revoke(key: string | number) {
  const source = sources.value.find(option => option.value === key)
  if (!source || revoking.value || disposed)
    return
  revoking.value = true
  try {
    await props.browser.revokeSource(source.value)
    if (!disposed)
      message.success(t('desktop.browser.revokeSourceDone', { source: source.label }))
  }
  catch {
    if (!disposed)
      message.error(t('desktop.browser.revokeSourceFailed', { source: source.label }))
  }
  finally {
    revoking.value = false
  }
}
</script>

<template>
  <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.browser.preferredSource')" :description="t('desktop.browser.preferredSourceDescription')">
    <NSelect v-bind="controlAttrs" :value="value" :options="sources" :virtual-scroll="false" :disabled="pending" @update:value="save" />
  </DesktopSettingRow>
  <DesktopSettingRow v-slot="{ labelId, controlAttrs }" :label="t('desktop.browser.revokeSource')" :description="t('desktop.browser.revokeSourceDescription')" toggle>
    <NDropdown trigger="click" :options="revokeOptions" :disabled="revoking" :menu-props="() => ({ role: 'menu' })" :node-props="() => ({ role: 'menuitem' })" @select="revoke">
      <NButton size="small" aria-haspopup="menu" :aria-describedby="`${labelId} ${controlAttrs['aria-describedby']}`" :loading="revoking" :disabled="revoking">
        {{ t('desktop.browser.chooseSource') }}
      </NButton>
    </NDropdown>
  </DesktopSettingRow>
</template>
