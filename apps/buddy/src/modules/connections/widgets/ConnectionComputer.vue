<script setup lang="ts">
import desktop from '../assets/desktop.webp'
import { useConnections } from '../connectionsContext'

const { incomingAllowed } = useConnections()
</script>

<template>
  <svg viewBox="0 0 485 356" aria-hidden="true" focusable="false">
    <image :href="desktop" width="485" height="356" />
    <circle cx="443" cy="273.5" r="11" class="fill-current" :class="incomingAllowed ? 'lit text-success' : 'text-disabled'" />
  </svg>
</template>

<style scoped lang="scss">
.lit {
  filter: drop-shadow(0 0 9px var(--buddy-status-success-text));
}
</style>
