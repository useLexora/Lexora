<script setup lang="ts">
import type { ManagedCapabilitySource } from '@buddy-shared/extensions/managedCapability'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useBuddyI18n } from '@/i18n/buddyI18n'

const props = defineProps<{ source: ManagedCapabilitySource, language: BuddyLocale, localProgram?: boolean }>()
const { t } = useBuddyI18n(() => props.language)
</script>

<template>
  <div class="text-muted text-[0.78rem] mt-2 [overflow-wrap:anywhere]">
    <p class="m-0">
      <template v-if="localProgram">
        {{ t('desktop.mcp.managed.program') }} ·
      </template>
      {{ t('desktop.mcp.managed.source', { name: source.extensionName }) }}
      · {{ t(`desktop.mcp.managed.state.${source.state}`) }}
    </p>
    <p v-if="source.unavailableReason" class="m-0 mt-1 text-warning">
      {{ t(localProgram && source.unavailableReason === 'dependency_unavailable' ? 'desktop.mcp.managed.programUnsupported' : `desktop.mcp.managed.reason.${source.unavailableReason}`) }}
    </p>
  </div>
</template>
