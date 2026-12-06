<script setup lang="ts">
import type { TaskChatWorkspace, TaskExecution } from '../../contracts'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import BuddyUserQuestions from '../questions/BuddyUserQuestions.vue'
import DesktopApprovalCard from './DesktopApprovalCard.vue'

defineProps<{
  execution: Pick<TaskExecution, 'approvalViews' | 'resolvingApprovalActions' | 'resolveApproval'>
  questions: TaskChatWorkspace['questions']
  language: BuddyLocale
  initiallyCollapsed: boolean
}>()
</script>

<template>
  <div class="flex max-h-[clamp(6rem,calc(var(--task-pane-height)_-_12rem),calc(var(--task-pane-height)/2))] min-h-0 min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
    <DesktopApprovalCard
      v-for="approval in execution.approvalViews.value" :key="approval.id" class="shrink-0"
      :approval="approval" :language="language" :resolving-action="execution.resolvingApprovalActions.value.get(approval.id) ?? null"
      @approve="execution.resolveApproval(approval.id, $event)" @deny="execution.resolveApproval(approval.id, 'deny')"
    />
    <BuddyUserQuestions class="max-h-[inherit] shrink-0" :controller="questions" :language="language" :initially-collapsed="initiallyCollapsed" />
  </div>
</template>
