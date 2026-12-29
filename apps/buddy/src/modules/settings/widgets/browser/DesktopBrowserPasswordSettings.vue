<script setup lang="ts">
import type { BrowserPasswordsApi, BrowserPasswordSettings, SavedAccount } from '@buddy-shared/browser/browserPasswords'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { passwordOriginSchema } from '@buddy-shared/browser/browserPasswords'
import { NButton, NInput, NModal, NScrollbar, NSwitch, useMessage } from 'naive-ui'
import { computed, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'
import DesktopPasswordEditor from './DesktopPasswordEditor.vue'

const props = defineProps<{ language: BuddyLocale, api: BrowserPasswordsApi }>()
const { t } = useBuddyI18n(() => props.language)
const route = useRoute()
const router = useRouter()
const message = useMessage()
const open = shallowRef(false)
const edit = shallowRef<{ mode: 'edit' | 'add' | 'remove' | 'rotate', account?: SavedAccount }>()
const busy = shallowRef(false)
const loading = shallowRef(false)
const query = shallowRef('')
const settings = shallowRef<BrowserPasswordSettings>()
const saved = shallowRef<SavedAccount[]>([])
const matches = (text: string) => text.toLowerCase().includes(query.value.trim().toLowerCase())
const visible = computed(() => saved.value.filter(item => matches(item.origin) || matches(item.username)))
const refresh = shallowRef(0)
watch(open, (show, _, cleanup) => {
  if (!show)
    return
  cleanup(props.api.onAutofillChanged(() => refresh.value++))
  refresh.value++
})
watch(() => route?.query, (value) => {
  if (value?.passwords !== '1')
    return
  query.value = passwordOriginSchema.safeParse(value.origin).data ?? ''
  open.value = true
  void router.replace({ ...route, query: {} })
}, { immediate: true })
watch(refresh, async (_, __, cleanup) => {
  let current = true
  cleanup(() => current = false)
  loading.value = true
  try {
    const [data, entries] = await Promise.all([props.api.settings(), props.api.list()])
    if (current) {
      settings.value = data
      saved.value = entries
    }
  }
  catch {
    if (current) {
      settings.value = undefined
      saved.value = []
    }
  }
  finally {
    if (current)
      loading.value = false
  }
}, { immediate: true })

function close() {
  open.value = false
  edit.value = undefined
  query.value = ''
}
async function update(change: { action: 'enable', enabled: boolean } | { action: 'revoke', id: string }) {
  busy.value = true
  try {
    const result = await props.api.change(change)
    if (result !== 'ok')
      message.error(t('desktop.browser.pwError'))
    else if (change.action === 'revoke')
      message.success(t('desktop.context.browserAuthStopped'))
    else
      refresh.value++
  }
  catch {
    message.error(t('desktop.browser.pwError'))
  }
  finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="grid gap-[0.8rem]" data-testid="browser-password-settings">
    <h2 class="m-0 text-[0.92rem]">
      {{ t('desktop.browser.pwTitle') }}
    </h2>
    <DesktopSettingsGroup>
      <DesktopSettingRow v-if="!settings" :label="t(loading ? 'desktop.browser.calculating' : 'desktop.browser.pwUnavailable')" toggle>
        <NButton :loading="loading" @click="refresh++">
          {{ t('desktop.context.retry') }}
        </NButton>
      </DesktopSettingRow>
      <template v-else>
        <DesktopSettingRow v-slot="{ controlAttrs }" :label="t('desktop.browser.pwAsk')" toggle>
          <NSwitch v-bind="controlAttrs" :round="false" :value="settings.enabled" :disabled="busy" @update:value="enabled => update({ action: 'enable', enabled })" />
        </DesktopSettingRow>
        <DesktopSettingRow :label="t('desktop.browser.pwSaved')" :description="t('desktop.browser.pwDevice')" toggle>
          <NButton data-testid="browser-password-manage" :disabled="busy" @click="open = true">
            {{ t('desktop.browser.pwCount', { count: saved.length }) }} ›
          </NButton>
        </DesktopSettingRow>
      </template>
    </DesktopSettingsGroup>
    <NModal v-if="open" show preset="card" :title="t('desktop.browser.pwSaved')" :style="{ width: 'min(560px, calc(100vw - 32px))' }" :mask-closable="!busy" :close-on-esc="!busy" :closable="!busy" @update:show="show => !show && !busy && close()">
      <DesktopPasswordEditor v-if="edit && settings" v-model:busy="busy" :mode="edit.mode" :account="edit.account" :origin="passwordOriginSchema.safeParse(query).data" :configured="settings.configured" :api="api" :language="language" @close="edit = undefined" @changed="edit = undefined; refresh++" />
      <div v-else class="grid min-w-0 gap-3 text-[0.82rem]">
        <NInput v-model:value="query" clearable :placeholder="t('desktop.browser.pwSearch')" :input-props="{ 'aria-label': t('desktop.browser.pwSearch') }" />
        <p v-if="!settings" role="status">
          {{ t(loading ? 'desktop.browser.calculating' : 'desktop.browser.pwUnavailable') }}
        </p>
        <template v-else>
          <span v-if="visible.some(item => settings?.authorized?.includes(item.id))" class="text-muted">
            {{ t('desktop.context.browserAuthStopHint') }}
          </span>
          <NScrollbar style="max-height: 45vh" content-class="grid gap-3 pr-2">
            <span v-if="!visible.length" class="text-muted">{{ t('desktop.browser.pwEmpty') }}</span>
            <div v-for="item in visible" :key="item.id" class="flex min-w-0 flex-wrap items-center gap-2">
              <div class="grid min-w-0 flex-[1_1_10rem] break-all">
                <bdi>{{ item.origin }}</bdi>
                <bdi class="text-muted">{{ item.username }}</bdi>
              </div>
              <div class="ml-auto flex flex-wrap justify-end gap-2">
                <NButton v-if="settings.authorized?.includes(item.id)" :disabled="busy" size="small" data-testid="browser-password-revoke" @click="update({ action: 'revoke', id: item.id })">
                  {{ t('desktop.context.browserAuthRevoke') }}
                </NButton>
                <NButton size="small" :disabled="busy" @click="edit = { mode: 'edit', account: item }">
                  {{ t('desktop.browser.pwEdit') }}
                </NButton>
                <NButton size="small" :disabled="busy" @click="edit = { mode: 'remove', account: item }">
                  {{ t('desktop.browser.pwDelete') }}
                </NButton>
              </div>
            </div>
          </NScrollbar>
          <div class="flex flex-wrap justify-end gap-2">
            <NButton v-if="settings.configured" @click="edit = { mode: 'rotate' }">
              {{ t('desktop.browser.pwChange') }}
            </NButton>
            <NButton type="primary" data-testid="browser-password-add" @click="edit = { mode: 'add' }">
              {{ t('desktop.browser.pwAdd') }}
            </NButton>
          </div>
        </template>
      </div>
    </NModal>
  </section>
</template>
