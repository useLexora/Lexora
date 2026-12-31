<script setup lang="ts">
import type { OperationRecoveryProps } from './useOperationRecovery'
import { buddyUserContentToText, getBuddyUserContentResourceIds } from '@buddy-shared/conversation/buddyUserContent'
import { NButton, NDrawer, NDrawerContent, NSpin } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { DesktopDraftConflictDialog } from '@/modules/tasks/ui'
import { useOperationRecovery } from './useOperationRecovery'

const props = defineProps<OperationRecoveryProps>()
const { t } = useBuddyI18n(() => props.language)
const { selectedId, item, description, busy, loading, loadError, actionError, match, reviewing, close, perform, resolveConflict } = useOperationRecovery(props)
const files = computed(() => item.value?.content ? getBuddyUserContentResourceIds(item.value.content).length : 0)
</script>

<template>
  <DesktopDraftConflictDialog
    v-if="reviewing && match" :conflict="match" :language="language"
    :resolve-conflict="resolveConflict" @close="reviewing = false"
  />
  <NDrawer :show="!!selectedId && !reviewing" placement="right" width="min(420px, 100vw)" @update:show="!$event && close()">
    <NDrawerContent :title="t('desktop.recovery.title')" closable>
      <div v-if="loading" role="status" class="flex items-center gap-2">
        <NSpin size="small" /> {{ t('desktop.recovery.checking') }}
      </div>
      <p v-else-if="loadError" role="alert">
        {{ loadError }}
      </p>
      <section v-else-if="item && description" class="grid gap-3">
        <span v-if="description.heading" class="text-sm text-muted">{{ t(description.heading) }}</span>
        <strong role="status">{{ t(description.status) }}</strong>
        <span v-if="item.sourceTitle || item.sourceKind === 'draft'" class="text-sm text-muted">{{ item.sourceTitle || t('desktop.tasks.newTask') }}</span>
        <time class="text-xs text-muted" :datetime="item.createdAt">{{ new Date(item.createdAt).toLocaleString(language) }}</time>
        <pre v-if="item.content" class="m-0 max-h-60 overflow-auto whitespace-pre-wrap font-inherit text-sm [overflow-wrap:anywhere]">{{ buddyUserContentToText(item.content) }}</pre>
        <span v-if="files" class="text-sm text-muted">{{ t('desktop.chat.draftRestoration.resources', { count: files }) }}</span>
        <div class="flex flex-wrap gap-2">
          <NButton v-for="action in description.actions" :key="action.kind" size="small" :disabled="busy" @click="perform(action)">
            {{ t(action.label) }}
          </NButton>
        </div>
        <p v-if="actionError" role="alert" class="m-0 text-sm">
          {{ actionError }}
        </p>
      </section>
    </NDrawerContent>
  </NDrawer>
</template>
