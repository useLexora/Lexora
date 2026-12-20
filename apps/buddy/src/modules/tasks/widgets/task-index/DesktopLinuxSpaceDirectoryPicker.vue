<script setup lang="ts">
import type { LinuxWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import type { LinuxTarget } from '../space/spaceLocationHints'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { parseWslNetworkPath } from '@buddy-shared/spaces/linuxWorkspace'
import { WindowConsole20Regular } from '@vicons/fluent'
import { NButton, NSpin } from 'naive-ui'
import { computed, onMounted, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import SshHostIcon from '@/shared/ui/icon/SshHostIcon.vue'
import SshSessionDialog from '@/shared/ui/ssh/SshSessionDialog.vue'
import DesktopLinuxDirectoryBrowser from './DesktopLinuxDirectoryBrowser.vue'
import { useLinuxSpaceBrowser } from './useLinuxSpaceBrowser'

const props = defineProps<{
  language: BuddyLocale
  targets: readonly LinuxTarget[]
  target: LinuxTarget
  expected?: LinuxWorkspace
  initialPath: string
  initialSelection?: string
  fromFile?: boolean
  allowTargetChange: boolean
  excluded: readonly string[]
  disabled: boolean
}>()
const emit = defineEmits<{ cancel: [], choose: [workspace: LinuxWorkspace, path: string] }>()
const { t } = useBuddyI18n(() => props.language)
const { page, busy, slow, choosingPackage, error, browse } = useLinuxSpaceBrowser()
const target = shallowRef(props.target)
const ssh = computed(() => target.value.kind === 'ssh')
const expected = shallowRef(props.expected)
const picked = shallowRef('')
const badAddress = shallowRef(false)
const requestPassword = shallowRef(false)
const canChoosePackage = computed(() => !ssh.value && !page.value && ((!error.value && (slow.value || choosingPackage.value)) || error.value === 'download' || error.value === 'release' || error.value === 'localPackage'))
const errorText = computed(() => {
  const reason = error.value
  if (!reason)
    return t(ssh.value ? 'desktop.ssh.wrongHost' : 'desktop.wsl.wrongDistribution')
  if (ssh.value || reason === 'disabled' || reason === 'connection' || reason === 'unsupported' || reason === 'passwordRequired' || reason === 'hostKey' || reason === 'authentication' || reason === 'vault')
    return t(`desktop.ssh.error.${reason}`)
  return t(`desktop.wsl.error.${reason}`)
})
const selected = computed(() => picked.value || page.value?.path || '')
let lastPath = props.initialPath

async function visit(path: string, more = false, fromFile = false) {
  badAddress.value = false
  lastPath = path
  const next = await browse(target.value, expected.value, path, more, fromFile)
  requestPassword.value = error.value === 'passwordRequired'
  if (next && next !== 'canceled') {
    expected.value = next.workspace
    if (!more)
      picked.value = ''
  }
  return next
}
async function address(path: string) {
  const network = parseWslNetworkPath(path)
  if (network && ssh.value) {
    badAddress.value = true
    return
  }
  if (network && network.name.toLowerCase() !== target.value.name.toLowerCase()) {
    const next = props.targets.find(item => item.kind === 'wsl' && item.name.toLowerCase() === network.name.toLowerCase())
    if (!props.allowTargetChange || !next) {
      badAddress.value = true
      return
    }
    target.value = next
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
  const result = await visit(props.initialPath, false, props.fromFile)
  if (result === 'canceled')
    emit('cancel')
  else if (result)
    picked.value = props.initialSelection ?? ''
})
</script>

<template>
  <div class="desktop-space-picker flex min-h-0 flex-col">
    <SshSessionDialog v-if="requestPassword" :key="target.id" :language="language" :alias="target.id" :name="target.name" @close="requestPassword = false" @connected="requestPassword = false; visit(lastPath)" />
    <div class="desktop-space-dialog__body grid min-h-0 gap-3 overflow-y-auto">
      <div class="flex min-w-0 items-center gap-2 text-[13px] text-muted">
        <DesktopIcon :component="ssh ? SshHostIcon : WindowConsole20Regular" :size="17" />
        <strong class="truncate font-550 text-strong">{{ target.name }}</strong>
        <span v-if="page">· {{ page.workspace.user }}</span>
      </div>
      <DesktopLinuxDirectoryBrowser v-if="page" :page="page" :selected="selected" :language="language" :busy="busy" :slow="slow" :disabled="disabled" @browse="visit($event)" @addressed="address" @select="selectPath" @more="visit(page.path, true)" />
      <div v-if="!page || error || badAddress" class="grid content-center gap-2 text-[13px] text-muted" :class="page ? 'justify-items-start' : 'min-h-[148px] justify-items-center rounded-menu border border-border px-4 text-center'">
        <span v-if="error || badAddress" class="text-danger" role="alert">{{ errorText }}</span>
        <span v-else-if="slow || choosingPackage" role="status" class="inline-flex items-center gap-2"><NSpin :size="16" /> {{ t(ssh ? 'desktop.ssh.preparing' : 'desktop.wsl.preparing') }}</span>
        <div v-if="error || canChoosePackage" class="flex flex-wrap items-center justify-center gap-3">
          <NButton v-if="canChoosePackage" text type="primary" size="small" :disabled="choosingPackage" @click="visit(lastPath, false, true)">
            {{ t('desktop.wsl.installLocal') }}
          </NButton>
          <NButton v-if="!ssh && error === 'release'" tag="a" role="link" text type="primary" size="small" href="https://github.com/useLexora/Lexora/releases" target="_blank" rel="noreferrer">
            {{ t('desktop.wsl.versions') }}
          </NButton>
          <NButton v-else-if="error === 'directory'" text type="primary" size="small" @click="visit('~')">
            {{ t('desktop.wsl.home') }}
          </NButton>
          <NButton v-else-if="!ssh && error === 'identity' && allowTargetChange" text type="primary" size="small" @click="reselect">
            {{ t('desktop.wsl.chooseAgain', { name: target.name }) }}
          </NButton>
          <NButton v-else-if="error" text type="primary" size="small" :disabled="choosingPackage" @click="visit(lastPath)">
            {{ t('desktop.wsl.retry') }}
          </NButton>
        </div>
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
