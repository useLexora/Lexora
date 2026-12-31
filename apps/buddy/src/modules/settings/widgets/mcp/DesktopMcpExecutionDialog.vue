<script setup lang="ts">
import type { LocalConnector } from '@buddy-shared/connectors/connectorApi'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { NAlert, NButton } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { ContentWindowModal } from '@/platform/desktop/contentWindowOverlays'

const props = defineProps<{ connector: LocalConnector, language: BuddyLocale, busy: boolean, changed: boolean }>()
const emit = defineEmits<{ close: [], confirm: [] }>()
const { t } = useBuddyI18n(() => props.language)
const target = computed(() => props.connector.transport === 'stdio'
  ? JSON.stringify({ command: props.connector.command, args: props.connector.args, ...(props.connector.cwd ? { cwd: props.connector.cwd } : {}) }, null, 2)
  : '')
</script>

<template>
  <ContentWindowModal show preset="dialog" type="warning" :title="t(connector.managed ? 'desktop.mcp.managed.programTitle' : 'desktop.mcp.confirmExecutionTitle')" :close-on-esc="!busy" :closable="!busy" :mask-closable="!busy" @close="emit('close')" @update:show="value => !value && emit('close')">
    <template v-if="connector.managed">
      <p class="[overflow-wrap:anywhere]">
        {{ t('desktop.mcp.managed.source', { name: connector.managed.extensionName }) }} ({{ connector.managed.extensionId }})
      </p>
      <p>{{ t('desktop.mcp.managed.programRisk') }}</p>
      <p>{{ t('desktop.mcp.managed.programConsent') }}</p>
    </template>
    <p v-else>
      {{ t('desktop.mcp.confirmExecutionDescription') }}
    </p>
    <pre class="[overflow-wrap:anywhere] whitespace-pre-wrap p-[0.8rem] bg-subtle rounded-2">{{ target }}</pre>
    <NAlert v-if="changed" type="warning" :show-icon="false">
      {{ t('desktop.mcp.error.MCP_CONNECTOR_CHANGED') }}
    </NAlert>
    <template #action>
      <NButton :disabled="busy" @click="emit('close')">
        {{ t('common.cancel') }}
      </NButton>
      <NButton type="primary" :loading="busy" :disabled="changed" @click="emit('confirm')">
        {{ t('desktop.mcp.confirmExecution') }}
      </NButton>
    </template>
  </ContentWindowModal>
</template>
