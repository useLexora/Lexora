<script setup lang="ts">
import type { WorkbenchMenuActions, WorkbenchMenuProps } from './workbenchUiContext'
import { useOptionalWorkbenchUi } from './workbenchUiContext'

withDefaults(defineProps<WorkbenchMenuProps & { enabled?: boolean }>(), { enabled: true })
defineSlots<{ default?: (props: { menu?: WorkbenchMenuActions }) => unknown }>()
const host = useOptionalWorkbenchUi()
</script>

<template>
  <component :is="host.menuRenderer" v-if="host && enabled" :target="target" :task-id="taskId" :disabled="disabled" :values="values" :capture="capture">
    <template v-if="$slots.default" #default="{ menu }">
      <slot :menu="menu" />
    </template>
  </component>
  <slot v-else />
</template>
