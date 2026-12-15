<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import { Dismiss16Regular } from '@vicons/fluent'
import { NButton, NPopconfirm, NSwitch } from 'naive-ui'
import { onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'
import DesktopSettingsModuleLayout from '../layouts/DesktopSettingsModuleLayout.vue'
import { useSettingsContext } from '../settingsContext'
import { useSshHosts } from '../state/useSshHosts'
import DesktopSettingRow from '../widgets/shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../widgets/shared/DesktopSettingsGroup.vue'
import DesktopSshHostPicker from '../widgets/ssh/DesktopSshHostPicker.vue'
import DesktopSshImportDialog from '../widgets/ssh/DesktopSshImportDialog.vue'

const { applicationSettings: { language } } = useSettingsContext()
const { t } = useBuddyI18n(language)
const { hosts, listing, listFailed, pending, results, refresh, update, test } = useSshHosts()
const importing = shallowRef<SshHostOption>()

function hostError(alias: string) {
  const result = results.get(alias)
  if (!result || result === 'connected')
    return
  return t(result === 'saveFailed' ? 'desktop.ssh.saveFailed' : `desktop.ssh.error.${result}`)
}

function finishImport(added: boolean) {
  importing.value = undefined
  if (added)
    void refresh()
}

onMounted(refresh)
</script>

<template>
  <DesktopSettingsModuleLayout :loading="listing && !hosts.length">
    <template #actions>
      <DesktopSshHostPicker :language="language" :disabled="listing || !!pending.size || !!importing" @select="importing = $event" />
    </template>
    <div v-if="listFailed" class="flex items-center gap-2 text-sm text-danger" role="alert">
      {{ t('desktop.ssh.listFailed') }}
      <NButton text type="primary" @click="refresh">
        {{ t('desktop.wsl.retry') }}
      </NButton>
    </div>
    <DesktopSettingsGroup v-else-if="hosts.length" :aria-busy="listing">
      <DesktopSettingRow
        v-for="host in hosts" :key="host.alias" class="[overflow-wrap:anywhere]" toggle :label="host.alias" :error="hostError(host.alias)"
        :description="host.available ? host.address : t('desktop.ssh.missing')"
      >
        <template #labelExtra>
          <small v-if="results.get(host.alias) === 'connected'" role="status" class="text-xs text-success">{{ t('desktop.ssh.connected') }}</small>
        </template>
        <template #default="{ controlAttrs }">
          <NButton size="small" :aria-label="t('desktop.ssh.testNamed', { name: host.alias })" :disabled="listing || !host.available || pending.has(host.alias)" :loading="pending.get(host.alias) === 'test'" @click="test(host)">
            {{ t('desktop.ssh.test') }}
          </NButton>
          <NPopconfirm :positive-text="t('desktop.ssh.remove')" :negative-text="t('common.cancel')" @positive-click="update(host, 'remove')">
            <template #trigger>
              <NButton quaternary size="small" :disabled="listing || pending.has(host.alias)" :aria-label="t('desktop.ssh.removeNamed', { name: host.alias })" :title="t('desktop.ssh.remove')">
                <DesktopIcon :component="Dismiss16Regular" />
              </NButton>
            </template>
            <div class="max-w-64">
              {{ t('desktop.ssh.removeHint', { name: host.alias }) }}
            </div>
          </NPopconfirm>
          <NSwitch
            v-bind="controlAttrs" :round="false" :value="host.enabled" :loading="pending.get(host.alias) === 'save'"
            :disabled="listing || pending.has(host.alias) || (!host.available && !host.enabled)"
            :aria-disabled="listing || pending.has(host.alias) || (!host.available && !host.enabled)"
            @update:value="update(host, $event ? 'enable' : 'disable')"
          />
        </template>
      </DesktopSettingRow>
    </DesktopSettingsGroup>
    <div v-else-if="!listing" class="grid justify-items-center gap-2 py-[clamp(4rem,16vh,10rem)] text-center text-muted" role="status">
      <DesktopIcon :component="SshHostIcon" :size="36" class="mb-1 text-accent-text" />
      <strong class="text-[15px] font-600 text-fg">{{ t('desktop.ssh.empty') }}</strong>
      <span class="text-[13px]">{{ t('desktop.ssh.emptyHint') }}</span>
    </div>
    <DesktopSshImportDialog v-if="importing" :host="importing" :language="language" @finish="finishImport" />
  </DesktopSettingsModuleLayout>
</template>
