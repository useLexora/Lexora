<script setup lang="ts">
import type { SshHostOption } from '@buddy-shared/spaces/linuxWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { Search16Regular, ShieldCheckmark20Regular } from '@vicons/fluent'
import { NButton, NInput, NRadio, NSpin } from 'naive-ui'
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import ssh from '../../assets/ssh.webp'

const props = defineProps<{ language: BuddyLocale }>()
const selected = defineModel<SshHostOption>()
const { t } = useBuddyI18n(() => props.language)
const query = shallowRef('')
const candidates = shallowRef<SshHostOption[]>([])
const loading = shallowRef(false)
const failed = shallowRef(false)
const matches = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return candidates.value.filter(host => host.alias.toLowerCase().includes(keyword) || host.address?.toLowerCase().includes(keyword))
})
watch(matches, (items) => {
  selected.value = items.find(host => host.alias === selected.value?.alias)
})
async function load() {
  loading.value = true
  failed.value = false
  try {
    candidates.value = await requireDesktopApi().app.ssh.candidates()
  }
  catch {
    failed.value = true
  }
  finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<template>
  <div class="grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-3">
    <NInput v-model:value="query" clearable :placeholder="t('desktop.ssh.search')" :input-props="{ 'aria-label': t('desktop.ssh.search'), 'spellcheck': false, 'autocomplete': 'off' }">
      <template #prefix>
        <DesktopIcon :component="Search16Regular" class="text-muted" :size="16" />
      </template>
    </NInput>
    <div role="radiogroup" :aria-label="t('connectionSsh.import')" :aria-busy="loading" class="flex min-h-0 flex-col gap-1.5 overflow-y-auto overscroll-contain p-px">
      <NSpin v-if="loading" :size="18" class="m-auto" />
      <div v-else-if="failed" class="m-auto grid gap-3 text-center text-[13px] text-danger" role="alert">
        {{ t('desktop.ssh.listFailed') }}
        <NButton text type="primary" @click="load">
          {{ t('desktop.wsl.retry') }}
        </NButton>
      </div>
      <p v-else-if="!matches.length" role="status" class="m-auto text-center text-[13px] text-muted">
        {{ t(candidates.length ? 'desktop.ssh.noMatches' : 'desktop.ssh.noCandidates') }}
      </p>
      <NRadio
        v-for="host in matches" :key="host.alias" name="ssh-host" :value="host.alias" :checked="selected?.alias === host.alias"
        class="ssh-option min-h-[64px] flex-none items-center rounded-control border border-solid px-3 hover:bg-hover"
        :class="selected?.alias === host.alias ? 'border-accent bg-accent-subtle' : 'border-border'" @update:checked="selected = host"
      >
        <span class="grid min-w-0 grid-cols-[44px_minmax(0,1fr)] items-center gap-3">
          <img :src="ssh" alt="" draggable="false" class="h-10 w-11 object-contain">
          <span class="grid min-w-0 gap-0.5">
            <strong class="truncate text-sm font-600 text-strong">{{ host.alias }}</strong>
            <span v-if="host.address" class="truncate text-xs text-muted">{{ host.address }}</span>
          </span>
        </span>
      </NRadio>
    </div>
    <p class="m-0 flex items-start gap-2 text-xs leading-5 text-muted">
      <DesktopIcon class="mt-0.5 shrink-0 text-accent-text" :component="ShieldCheckmark20Regular" :size="16" />
      {{ t('connectionSsh.importHelp') }}
    </p>
  </div>
</template>

<style scoped lang="scss">
.ssh-option {
  :deep(.n-radio__label) {
    min-width: 0;
    flex: 1;
  }
}
</style>
