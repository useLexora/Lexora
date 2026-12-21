<script setup lang="ts">
import { PhoneDesktop20Regular } from '@vicons/fluent'
import { useConnections } from '../connectionsContext'

const { incomingAllowed } = useConnections()
</script>

<template>
  <span class="relative inline-flex size-[1em]">
    <PhoneDesktop20Regular />
    <span v-if="incomingAllowed" class="indicator absolute rounded-full bg-current text-success" data-testid="incoming-indicator" />
  </span>
</template>

<style scoped lang="scss">
.indicator {
  top: -0.06em;
  right: -0.06em;
  width: 0.34em;
  height: 0.34em;
  box-shadow: 0 0 0 1.5px var(--buddy-surface-app-sidebar), 0 0 6px var(--buddy-status-success-text);
}
</style>
