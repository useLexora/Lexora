<script setup lang="ts">
import type { ChannelBinding } from '../../model/channelBindings'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useAutomationContext } from '@/modules/automations'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'

defineProps<{ bindings: ChannelBinding[] }>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { automations } = useAutomationContext()
const names = computed(() => new Map(automations.automations.value.items.map(item => [item.id, item.name])))
</script>

<template>
  <section class="grid gap-2 [overflow-wrap:anywhere]">
    <h3 class="m-0 text-sm text-strong font-600">
      {{ t('channels.bindings') }}
    </h3>
    <p v-if="!bindings.length" class="m-0 text-muted text-[13px]">
      {{ t('channels.noBindings') }}
    </p>
    <ul v-else class="grid list-none p-0 m-0 gap-2 text-[13px]">
      <li v-for="{ rule, target, stale } in bindings" :key="`${rule.ruleId}:${target.targetId}`" class="flex flex-wrap gap-x-2 gap-y-1 items-baseline">
        <RouterLink v-if="rule.scope === 'automation'" :to="desktopRouteLocations.automationEdit(rule.automationId)" class="ui-focus-ring text-accent-text hover:underline">
          {{ names.get(rule.automationId) ?? t('channels.automation', { id: rule.automationId.slice(0, 8) }) }}
        </RouterLink>
        <span v-else>{{ rule.scope === 'run' ? t('channels.run', { id: rule.runId.slice(0, 8) }) : t('channels.global') }}</span>
        <span class="text-muted">{{ t(`channels.trigger.${rule.trigger}`) }} → {{ target.name }}</span>
        <span v-if="stale" class="font-500">{{ t('channels.stale') }}</span>
        <span v-else-if="!rule.enabled" class="text-muted">{{ t('connections.disabled') }}</span>
      </li>
    </ul>
  </section>
</template>
