<script setup lang="ts">
import type { LocalModelSnapshot } from '@buddy-shared/providers/providerApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowSync20Regular, FolderOpen20Regular, MoreHorizontal20Regular } from '@vicons/fluent'
import { NButton, NDropdown, NSwitch, NTooltip } from 'naive-ui'
import { computed, h, shallowRef, useId } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'

const props = defineProps<{
  autoSync: boolean | undefined
  language: BuddyLocale
  refreshing: boolean
  saving: boolean
  snapshot: LocalModelSnapshot | null
}>()
const emit = defineEmits<{
  'openDirectory': []
  'refresh': []
  'update:autoSync': [enabled: boolean]
}>()
const { t } = useBuddyI18n(() => props.language)
const labelId = useId()
const menuOpen = shallowRef(false)
const syncing = computed(() => props.refreshing || !!props.snapshot?.refreshing)
const disabled = computed(() => props.saving || props.autoSync === undefined)
const actions = computed(() => [
  { key: 'refresh', label: t('desktop.providers.refreshModelSnapshot'), disabled: syncing.value, icon: () => h(DesktopIcon, { component: ArrowSync20Regular }) },
  { key: 'directory', label: t('desktop.providers.openModelSnapshotDirectory'), icon: () => h(DesktopIcon, { component: FolderOpen20Regular }) },
])
const summary = computed(() => {
  const format = new Intl.NumberFormat(props.language)
  return props.snapshot && t('desktop.providers.snapshotSummary', {
    models: format.format(props.snapshot.modelCount),
    providers: format.format(props.snapshot.providerCount),
  })
})
const status = computed(() => {
  const snapshot = props.snapshot
  if (syncing.value)
    return t('desktop.providers.snapshotSyncing')
  if (!snapshot)
    return t('desktop.providers.snapshotUnavailable')
  if (snapshot.errorCount)
    return t('desktop.providers.snapshotRefreshPartial')
  const builtin = snapshot.source === 'builtin'
  const updatedAt = snapshot.updatedAt
    ? new Intl.DateTimeFormat(props.language, { dateStyle: 'medium', timeStyle: builtin ? undefined : 'short' }).format(new Date(snapshot.updatedAt))
    : t('desktop.providers.snapshotUnknownTime')
  return t(builtin ? 'desktop.providers.snapshotBuiltin' : 'desktop.providers.snapshotUpdatedAt', { updatedAt })
})

function selectAction(key: string) {
  if (key === 'refresh' && !syncing.value)
    emit('refresh')
  if (key === 'directory')
    emit('openDirectory')
}
</script>

<template>
  <section class="desktop-models-settings__snapshot-section grid min-w-0 gap-[0.8rem] [container-type:inline-size]">
    <h2 class="m-0 text-[0.92rem]">
      {{ t('desktop.providers.modelSnapshot') }}
    </h2>
    <div class="desktop-model-snapshot-status flex min-h-[4.2rem] items-center gap-4 border border-solid border-border rounded-[0.65rem] bg-surface py-3 px-[0.9rem]">
      <div class="grid min-w-0 flex-1 gap-[0.24rem] text-muted text-[0.68rem] leading-[1.45]">
        <span v-if="summary">
          <a class="text-inherit underline underline-offset-[0.16em] hover:text-accent-text focus-visible:rounded-micro focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]" href="https://models.dev" target="_blank" rel="noopener noreferrer">Models.dev</a>
          · {{ summary }}
        </span>
        <span role="status" :class="{ 'text-warning': !syncing && snapshot?.errorCount }">{{ status }}</span>
      </div>
      <div class="flex flex-none items-center gap-3">
        <NDropdown
          v-model:show="menuOpen" trigger="click" placement="bottom-end" :options="actions"
          :menu-props="() => ({ role: 'menu' })"
          :node-props="option => ({ 'role': 'menuitem', 'aria-disabled': option.disabled ? 'true' : 'false' })"
          @select="selectAction"
        >
          <NTooltip :delay="300">
            <template #trigger>
              <NButton size="small" quaternary class="buddy-icon-button" :aria-label="t('desktop.providers.snapshotActions')" aria-haspopup="menu" :aria-expanded="menuOpen">
                <DesktopIcon :component="MoreHorizontal20Regular" :size="18" />
              </NButton>
            </template>
            {{ t('desktop.providers.snapshotActions') }}
          </NTooltip>
        </NDropdown>
        <span aria-hidden="true" class="h-4 border-l border-l-solid border-l-border" />
        <span :id="labelId" class="text-[0.78rem]">{{ t('desktop.providers.snapshotAutoSync') }}</span>
        <NSwitch
          :aria-labelledby="labelId" :round="false" :value="autoSync" :loading="saving"
          :disabled="disabled" :aria-disabled="disabled" @update:value="emit('update:autoSync', $event)"
        />
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
@container (max-width: 34rem) {
  .desktop-model-snapshot-status {
    flex-direction: column;
    align-items: stretch;
    gap: 0.5rem;

    > :last-child {
      justify-content: flex-end;
    }
  }
}
</style>
