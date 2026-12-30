<script setup lang="ts">
import type { MessageChannelProvider } from '@buddy-shared/messageChannels/messageChannelApi'
import { Add20Regular, ArrowLeft20Regular } from '@vicons/fluent'
import { NAlert, NButton } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { messageChannelsLocation } from '../routes'
import { useChannelSnapshot } from '../state/useChannelSnapshot'
import ChannelDetails from '../widgets/channels/ChannelDetails.vue'
import ChannelProviderPicker from '../widgets/channels/ChannelProviderPicker.vue'
import ChannelSetupDialog from '../widgets/channels/ChannelSetupDialog.vue'
import ConnectionTabs from '../widgets/ConnectionTabs.vue'

const props = defineProps<{ connectionId?: string }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const router = useRouter()
const { messageChannels: api, delivery } = requireDesktopApi().localChat
const { snapshot, loading, failed, refresh } = useChannelSnapshot(() => api.list(), listener => api.onChanged(listener))
const connections = computed(() => snapshot.value?.connections ?? [])
const selected = computed(() => props.connectionId ? connections.value.find(item => item.connectionId === props.connectionId) : connections.value[0])
const provider = computed(() => snapshot.value?.providers.find(item => item.providerId === selected.value?.providerId && item.protocol === selected.value.protocol))
const targets = computed(() => snapshot.value?.targets.filter(item => item.connectionId === selected.value?.connectionId) ?? [])
const picker = shallowRef<'add' | 'restore'>()
const setup = shallowRef<MessageChannelProvider>()
const list = useTemplateRef<HTMLElement>('list')
const details = useTemplateRef<HTMLElement>('details')

function choose(item: MessageChannelProvider) {
  picker.value = undefined
  setup.value = item
}
function saved(connectionId: string) {
  setup.value = undefined
  void refresh()
  void router.push(messageChannelsLocation(connectionId))
}
function removed() {
  void refresh()
  void router.replace(messageChannelsLocation())
}

watch([snapshot, failed], ([next, error]) => {
  const active = setup.value
  if (error || (active && !next?.providers.some(item => item.providerId === active.providerId && item.protocol === active.protocol)))
    setup.value = undefined
  if (error || (picker.value === 'restore' && provider.value))
    picker.value = undefined
})
watch(() => props.connectionId, (id, previous) => {
  picker.value = undefined
  setup.value = undefined
  if (id) {
    details.value?.scrollTo?.(0, 0)
    if (!list.value?.offsetWidth)
      details.value?.focus()
  }
  else {
    const index = connections.value.findIndex(item => item.connectionId === previous)
    list.value?.querySelectorAll('a')[Math.max(0, index)]?.focus()
  }
}, { flush: 'post' })
</script>

<template>
  <section class="channels flex min-h-0 min-w-0 flex-1 flex-col bg-surface text-fg" data-theme-surface="layout">
    <header class="flex flex-none items-center flex-wrap gap-2 justify-between min-h-[72px] px-[clamp(14px,2cqw,26px)] py-1.5 border-b border-b-solid border-b-border" data-theme-surface="header">
      <h1 class="sr-only">
        {{ t('connections.channels') }}
      </h1>
      <ConnectionTabs channels />
      <NButton v-if="connections.length && !failed" size="small" type="primary" @click="picker = 'add'">
        <template #icon>
          <DesktopIcon :component="Add20Regular" :size="16" />
        </template>
        {{ t('channels.add') }}
      </NButton>
    </header>
    <NAlert v-if="failed" class="m-4" type="warning" :show-icon="false" role="alert">
      {{ t('channels.loadFailed') }}
      <NButton size="small" :loading="loading" @click="refresh()">
        {{ t('channels.retry') }}
      </NButton>
    </NAlert>
    <p v-else-if="!snapshot" role="status" class="m-auto text-muted">
      {{ t('common.loading') }}
    </p>
    <div v-else-if="!connections.length" class="flex flex-col gap-3 p-4 m-auto items-center text-center">
      <h2 class="text-base text-strong font-600 m-0">
        {{ t('channels.empty') }}
      </h2>
      <p v-if="!snapshot.providers.length" class="m-0 text-muted text-[13px]">
        {{ t('channels.noProviders') }}
      </p>
      <NButton type="primary" @click="picker = 'add'">
        {{ t('channels.add') }}
      </NButton>
    </div>
    <div v-else class="channels-layout grid flex-1 min-h-0 min-w-0" :class="{ 'has-selection': connectionId }">
      <nav ref="list" :aria-label="t('channels.list')" class="channel-list p-2 overflow-y-auto border-r border-r-solid border-r-border min-w-0">
        <RouterLink
          v-for="connection in connections" :key="connection.connectionId" :to="messageChannelsLocation(connection.connectionId)"
          class="ui-focus-ring flex flex-col gap-1 rounded-control text-fg no-underline p-3 min-w-0 [overflow-wrap:anywhere]"
          :class="selected === connection ? 'bg-subtle' : 'hover:bg-subtle'" :aria-current="selected === connection ? 'page' : undefined"
        >
          <strong class="font-600">{{ connection.name }}</strong>
          <span class="flex flex-wrap justify-between text-xs gap-x-2 text-muted">
            {{ t(`channels.protocol.${connection.protocol}`) }}
            <span :class="connection.status === 'ready' ? 'text-accent-text' : ''">{{ t(`channels.status.${connection.status}`) }}</span>
          </span>
        </RouterLink>
      </nav>
      <section ref="details" class="channel-details ui-focus-ring overflow-y-auto min-w-0 p-5" tabindex="-1" :aria-label="selected?.name ?? t('channels.list')">
        <RouterLink :to="messageChannelsLocation()" class="channel-back ui-focus-ring items-center gap-1 text-accent-text no-underline mb-4">
          <DesktopIcon :component="ArrowLeft20Regular" :size="16" />{{ t('channels.list') }}
        </RouterLink>
        <ChannelDetails
          v-if="selected" :key="selected.connectionId" :api="api" :delivery="delivery" :connection="selected" :provider="provider" :targets="targets"
          @plugins="picker = 'restore'" @refresh="refresh()" @removed="removed"
        />
        <p v-else class="text-muted" role="status">
          {{ t('channels.missing') }}
        </p>
      </section>
    </div>
    <ChannelProviderPicker v-if="picker && snapshot" :restore="picker === 'restore'" :providers="snapshot.providers" @close="picker = undefined" @choose="choose" @changed="refresh()" />
    <ChannelSetupDialog v-if="setup" :api="api" :provider="setup" @close="setup = undefined" @saved="saved" />
  </section>
</template>

<style scoped lang="scss">
.channels {
  container-type: inline-size;
}

.channels-layout {
  grid-template-columns: clamp(220px, 28%, 320px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}

.channel-back {
  display: none;
}

@container (max-width: 700px) {
  .channels-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .channels-layout:not(.has-selection) .channel-details,
  .has-selection .channel-list {
    display: none;
  }

  .channel-list {
    border-right: 0;
  }

  .channel-back {
    display: inline-flex;
  }

  .channel-details {
    padding: 14px;
  }
}
</style>
