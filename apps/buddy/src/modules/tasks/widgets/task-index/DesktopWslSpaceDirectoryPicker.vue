<script setup lang="ts">
import type { WslDistribution } from '@buddy-shared/releases/workspaceRuntime'
import type { WslWorkspace } from '@buddy-shared/spaces/wslWorkspace'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { parseWslNetworkPath } from '@buddy-shared/spaces/wslWorkspace'
import { WindowConsole20Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopWslDirectoryBrowser from './DesktopWslDirectoryBrowser.vue'
import { useWslSpaceBrowser } from './useWslSpaceBrowser'

const props = defineProps<{
  language: BuddyLocale
  distributions: readonly WslDistribution[]
  distribution: string
  expected?: WslWorkspace
  initialPath: string
  initialSelection?: string
  allowTargetChange: boolean
  excluded: readonly string[]
  disabled: boolean
}>()
const emit = defineEmits<{ cancel: [], choose: [workspace: WslWorkspace, path: string] }>()
const { t } = useBuddyI18n(() => props.language)
const { page, busy, slow, error, browse } = useWslSpaceBrowser()
const id = shallowRef(props.distribution)
const expected = shallowRef(props.expected)
const picked = shallowRef('')
const badAddress = shallowRef(false)
const name = computed(() => props.distributions.find(item => item.id === id.value)?.name ?? expected.value?.distributionName ?? id.value)
const selected = computed(() => picked.value || page.value?.path || '')
let lastPath = props.initialPath

async function visit(path: string, more = false) {
  badAddress.value = false
  lastPath = path
  const next = await browse(id.value, expected.value, path, more)
  if (next) {
    expected.value = next.workspace
    if (!more)
      picked.value = ''
  }
  return next
}
async function address(path: string) {
  const network = parseWslNetworkPath(path)
  if (network && network.name.toLowerCase() !== name.value?.toLowerCase()) {
    const target = props.distributions.find(item => item.name.toLowerCase() === network.name.toLowerCase())
    if (!props.allowTargetChange || !target) {
      badAddress.value = true
      return
    }
    id.value = target.id
    expected.value = undefined
  }
  await visit(network?.path ?? path)
}
function selectPath(path: string) {
  picked.value = path
  badAddress.value = false
}
function reselect() {
  expected.value = undefined
  void visit('~')
}
function confirm() {
  if (page.value && selected.value && !busy.value && !props.disabled && !error.value && !badAddress.value && !props.excluded.includes(selected.value))
    emit('choose', page.value.workspace, selected.value)
}
onMounted(async () => {
  if (await visit(props.initialPath))
    picked.value = props.initialSelection ?? ''
})
</script>

<template>
  <div class="desktop-space-picker flex min-h-0 flex-col">
    <div class="desktop-space-dialog__body grid min-h-0 gap-3 overflow-y-auto">
      <div class="flex min-w-0 items-center gap-2 text-[13px] text-muted">
        <DesktopIcon :component="WindowConsole20Regular" :size="17" />
        <strong class="truncate font-550 text-strong">{{ name }}</strong>
        <span v-if="page">· {{ page.workspace.user }}</span>
      </div>
      <DesktopWslDirectoryBrowser v-if="page" :page="page" :selected="selected" :language="language" :busy="busy" :slow="slow" :disabled="disabled" @browse="visit($event)" @addressed="address" @select="selectPath" @more="visit(page.path, true)" />
      <div v-else-if="!error" class="grid min-h-[148px] place-items-center rounded-menu border border-border text-muted" role="status" aria-live="polite">
        <span v-if="slow" class="inline-flex items-center gap-2"><NSpin :size="16" /> {{ t('desktop.wsl.connecting') }}</span>
      </div>
      <div v-if="error || badAddress" class="grid justify-items-start gap-2 text-[13px] text-muted" role="alert">
        <span>{{ t(error ? `desktop.wsl.error.${error}` : 'desktop.wsl.wrongDistribution') }}</span>
        <a v-if="error === 'release'" href="https://github.com/useLexora/Lexora/releases" target="_blank" rel="noreferrer">{{ t('desktop.wsl.versions') }}</a>
        <NButton v-else-if="error === 'directory'" size="small" @click="visit('~')">
          {{ t('desktop.wsl.home') }}
        </NButton>
        <NButton v-else-if="error === 'identity' && allowTargetChange" size="small" @click="reselect">
          {{ t('desktop.wsl.chooseAgain', { name }) }}
        </NButton>
        <NButton v-else-if="error" size="small" @click="visit(lastPath)">
          {{ t('desktop.wsl.retry') }}
        </NButton>
      </div>
    </div>
    <div class="desktop-space-dialog__footer flex-wrap">
      <div v-if="page && !error" class="mr-auto grid min-w-0 flex-1 gap-0.5">
        <span class="text-xs text-muted">{{ t('desktop.wsl.selectedDirectory') }}</span><code class="break-all text-[13px]">{{ selected }}</code>
      </div>
      <NButton @click="emit('cancel')">
        {{ t('common.cancel') }}
      </NButton>
      <NButton type="primary" :disabled="disabled || busy || !!error || badAddress || !selected || excluded.includes(selected)" @click="confirm">
        {{ t('desktop.wsl.useDirectory') }}
      </NButton>
    </div>
  </div>
</template>
