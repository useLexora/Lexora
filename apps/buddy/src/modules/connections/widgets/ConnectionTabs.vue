<script setup lang="ts">
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import { messageChannelsLocation } from '../routes'

defineProps<{ channels?: boolean }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
</script>

<template>
  <nav class="connection-tabs flex flex-none max-w-full gap-0.5 rounded-[6px] bg-subtle p-0.5" :aria-label="t('desktop.navigation.connections')">
    <RouterLink :to="desktopRouteLocations.connections()" :aria-current="!channels ? 'page' : undefined">
      {{ t('connections.devices') }}
    </RouterLink>
    <RouterLink :to="messageChannelsLocation()" :aria-current="channels ? 'page' : undefined">
      {{ t('connections.channels') }}
    </RouterLink>
  </nav>
</template>

<style scoped lang="scss">
.connection-tabs > a {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--buddy-radius-micro, 4px);
  color: var(--buddy-text-secondary);
  font-size: 13px;
  font-weight: 580;
  line-height: 1.15;
  text-align: center;
  text-decoration: none;
  padding: 7px clamp(6px, 2cqw, 12px);

  &:hover { color: var(--buddy-text-strong); }

  &:focus-visible {
    outline: 2px solid var(--buddy-focus-ring);
    outline-offset: 1px;
  }

  &[aria-current] {
    background: var(--buddy-surface-base);
    box-shadow: var(--buddy-shadow-soft);
    color: var(--buddy-text-strong);
  }
}
</style>
