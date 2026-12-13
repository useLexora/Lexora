<script setup lang="ts">
import type { WslDistribution, WslPreparationResult } from '@buddy-shared/releases/workspaceRuntime'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NButton } from 'naive-ui'
import { onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopSettingRow from '../shared/DesktopSettingRow.vue'
import DesktopSettingsGroup from '../shared/DesktopSettingsGroup.vue'

const props = defineProps<{ language: BuddyLocale }>()
const { t } = useBuddyI18n(() => props.language)
const distributions = shallowRef<WslDistribution[]>([])
const listing = shallowRef(false)
const listFailed = shallowRef(false)
const preparing = shallowRef<string | null>(null)
const results = shallowRef<Record<string, WslPreparationResult>>({})

async function refresh() {
  listing.value = true
  listFailed.value = false
  try {
    distributions.value = await window.lexoraDesktop!.app.wsl.listDistributions()
    results.value = {}
  }
  catch {
    listFailed.value = true
    distributions.value = []
  }
  finally {
    listing.value = false
  }
}

async function prepare(id: string) {
  preparing.value = id
  try {
    const result = await window.lexoraDesktop!.app.wsl.prepare(id)
    results.value = { ...results.value, [id]: result }
  }
  catch {
    results.value = { ...results.value, [id]: { status: 'failed', reason: 'distribution' } }
  }
  finally {
    preparing.value = null
  }
}

function status(id: string) {
  const result = results.value[id]
  if (!result)
    return ''
  return result.status === 'ready' ? t('desktop.wsl.ready', { version: result.version, target: result.target }) : t(`desktop.wsl.error.${result.reason}`)
}

onMounted(refresh)
</script>

<template>
  <section class="mt-6 grid gap-[0.8rem] [container-type:inline-size]">
    <div class="flex items-center justify-between gap-3">
      <h2 class="m-0 text-[0.92rem]">
        {{ t('desktop.wsl.title') }}
      </h2>
      <NButton size="small" :loading="listing" :disabled="!!preparing" @click="refresh">
        {{ t('desktop.wsl.refresh') }}
      </NButton>
    </div>
    <p v-if="listFailed" class="m-0 text-sm text-danger" role="alert">
      {{ t('desktop.wsl.listFailed') }}
    </p>
    <p v-else-if="!listing && !distributions.length" class="m-0 text-sm text-muted" role="status">
      {{ t('desktop.wsl.empty') }}
    </p>
    <DesktopSettingsGroup v-if="distributions.length">
      <DesktopSettingRow v-for="distro in distributions" :key="distro.id" :label="distro.name" :description="t('desktop.wsl.description')" toggle>
        <template #default>
          <NButton size="small" :loading="preparing === distro.id" :disabled="listing || !!preparing" :aria-label="t('desktop.wsl.prepareNamed', { name: distro.name })" @click="prepare(distro.id)">
            {{ t('desktop.wsl.prepare') }}
          </NButton>
        </template>
        <template #hint>
          <small role="status" :class="results[distro.id]?.status === 'failed' ? 'text-danger' : 'text-muted'">{{ status(distro.id) }}</small>
        </template>
      </DesktopSettingRow>
    </DesktopSettingsGroup>
  </section>
</template>
