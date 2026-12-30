<script setup lang="ts">
import type { ExtensionReview } from '@buddy-shared/extensions/extensionApi'
import type { FileOpeningChoice } from '@buddy-shared/files/fileOpening'
import type { MessageChannelProvider } from '@buddy-shared/messageChannels/messageChannelApi'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'
import { NAlert, NButton, NTooltip } from 'naive-ui'
import { computed, onScopeDispose, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useExtensionContext } from '@/modules/extensions'
import { DesktopExtensionInstallReview } from '@/modules/extensions/ui'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import ChannelDialog from './ChannelDialog.vue'

const props = defineProps<{ providers: MessageChannelProvider[], restore: boolean }>()
const emit = defineEmits<{ close: [], choose: [provider: MessageChannelProvider], changed: [] }>()
const { state } = useExtensionContext()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const available = computed(() => props.restore ? [] : props.providers)
const disabled = computed(() => state.installed.value.filter(item => !item.enabled && item.compatible && item.manifest.contributes.messageChannels?.length))
const repeatedNames = computed(() => {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const name of [...available.value.map(item => item.name), ...disabled.value.map(item => item.manifest.name)]) {
    if (seen.has(name))
      repeated.add(name)
    seen.add(name)
  }
  return repeated
})
const review = shallowRef<ExtensionReview>()
const busy = shallowRef(false)
const issue = shallowRef<BuddyI18nKey>()
let disposed = false

function cancelReview() {
  if (review.value)
    void state.api.cancelInstall(review.value.token).catch(() => {})
  review.value = undefined
}
onScopeDispose(() => {
  disposed = true
  cancelReview()
})

async function run(action: () => Promise<void>) {
  if (busy.value)
    return
  issue.value = undefined
  busy.value = true
  try {
    await action()
  }
  catch {
    issue.value = 'channels.pluginFailed'
  }
  finally {
    busy.value = false
  }
}

function selectPackage() {
  void run(async () => {
    const selected = await state.api.selectPackage(false)
    if (!selected)
      return
    if (!('token' in selected)) {
      issue.value = 'channels.incompatible'
      return
    }
    if (disposed || !selected.manifest.contributes.messageChannels?.length) {
      void state.api.cancelInstall(selected.token).catch(() => {})
      issue.value = 'channels.notChannel'
      return
    }
    review.value = selected
  })
}

function install(applyUpdate: boolean, choices: FileOpeningChoice[], acceptUnverified: boolean) {
  const selected = review.value
  if (!selected || state.busyIds.has(selected.manifest.id))
    return
  review.value = undefined
  void run(async () => {
    if (await state.install(selected, applyUpdate, choices, acceptUnverified) && !disposed)
      emit('changed')
  })
}

function enable(id: string) {
  void run(async () => {
    if (await state.runOperation(id, () => state.api.enable(id, true)) && !disposed)
      emit('changed')
  })
}
</script>

<template>
  <DesktopExtensionInstallReview
    v-if="review" :review="review" :language="language" :busy="state.busyIds.has(review.manifest.id)"
    @cancel="cancelReview" @install="install"
  />
  <ChannelDialog v-else :title="t(restore ? 'channels.findPlugin' : 'channels.add')" :busy="busy" @close="emit('close')">
    <div v-if="available.length || disabled.length" class="grid min-w-0 grid-cols-1 gap-1">
      <NTooltip v-for="provider in available" :key="provider.providerId" trigger="focus" placement="top-start">
        <template #trigger>
          <button
            type="button" :disabled="busy" :title="`${provider.name} · ${provider.extensionId}`" :aria-description="provider.extensionId"
            class="ui-focus-ring flex items-center gap-3 min-w-0 min-h-11 bg-transparent hover:bg-subtle text-fg rounded-control border-0 text-left cursor-pointer p-2.5"
            @click="emit('choose', provider)"
          >
            <span class="grid min-w-0 flex-1 gap-0.5">
              <strong class="truncate font-600">{{ provider.name }}</strong>
              <span v-if="repeatedNames.has(provider.name)" class="truncate text-muted text-xs">{{ provider.extensionId }}</span>
            </span>
            <span class="max-w-[48%] flex-none truncate text-muted text-[13px]">{{ t(`channels.protocol.${provider.protocol}`) }}</span>
          </button>
        </template>
        <div class="max-w-[min(20rem,75vw)] [overflow-wrap:anywhere]">
          {{ provider.name }} · {{ t(`channels.protocol.${provider.protocol}`) }}<br>{{ provider.extensionId }}
        </div>
      </NTooltip>
      <div v-for="item in disabled" :key="item.manifest.id" class="flex min-w-0 gap-3 items-center p-2.5">
        <NTooltip trigger="focus" placement="top-start">
          <template #trigger>
            <span tabindex="0" class="ui-focus-ring grid min-w-0 flex-1 gap-0.5" :title="`${item.manifest.name} · ${item.manifest.id}`" :aria-description="item.manifest.id">
              <strong class="truncate font-600">{{ item.manifest.name }}</strong>
              <span v-if="repeatedNames.has(item.manifest.name)" class="truncate text-muted text-xs">{{ item.manifest.id }}</span>
            </span>
          </template>
          <div class="max-w-[min(20rem,75vw)] [overflow-wrap:anywhere]">
            {{ item.manifest.name }}<br>{{ item.manifest.id }}
          </div>
        </NTooltip>
        <NButton size="small" :disabled="busy || state.busyIds.has(item.manifest.id)" @click="enable(item.manifest.id)">
          {{ t('channels.enablePlugin') }}
        </NButton>
      </div>
    </div>
    <p v-else class="m-0 text-muted">
      {{ t(restore ? 'channels.restorePlugin' : 'channels.noProviders') }}
    </p>
    <div class="flex flex-wrap items-center gap-3">
      <NButton :loading="busy" :disabled="busy" @click="selectPackage">
        {{ t('channels.install') }}
      </NButton>
      <RouterLink :to="desktopRouteLocations.extensions()" class="ui-focus-ring text-accent-text hover:underline">
        {{ t('channels.plugins') }}
      </RouterLink>
    </div>
    <NAlert v-if="issue || state.error.value" type="error" role="alert" :show-icon="false">
      {{ t(issue ?? 'channels.pluginFailed') }}
    </NAlert>
  </ChannelDialog>
</template>
