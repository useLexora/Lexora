<script setup lang="ts">
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { findNetworkPermissionRule, NETWORK_OPERATIONS, networkPermissionsSchema, normalizeNetworkHost, resolveNetworkPermission } from '@buddy-shared/permissions/networkPermissions'
import { NButton } from 'naive-ui'
import { computed } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useSettingsContext } from '@/modules/settings'

const props = defineProps<{ language: BuddyLocale, host: string }>()
const emit = defineEmits<{ settings: [] }>()
const { t } = useBuddyI18n(() => props.language)
const { applicationSettings } = useSettingsContext()
const rules = computed(() => {
  const host = normalizeNetworkHost(props.host)
  const settings = networkPermissionsSchema.safeParse(applicationSettings.config.value?.browser.networkPermissions)
  if (!host || !settings.success)
    return null
  return {
    matched: findNetworkPermissionRule(settings.data, host),
    decisions: NETWORK_OPERATIONS.map(operation => ({ operation, value: resolveNetworkPermission(settings.data, host, operation) })),
  }
})
</script>

<template>
  <section class="grid min-w-0 gap-1 border-t border-t-solid border-border pt-2">
    <header class="flex flex-wrap items-center justify-between gap-1">
      <strong>{{ t('desktop.browser.networkPermissions') }}</strong>
      <NButton text type="primary" size="small" @click="emit('settings')">
        {{ t('desktop.browser.siteNetworkRules') }}
      </NButton>
    </header>
    <template v-if="rules">
      <span class="break-all text-muted">{{ rules.matched ? t('desktop.browser.matchedRule', { pattern: rules.matched.pattern }) : t('desktop.browser.matchedDefaults') }}</span>
      <dl class="m-0 grid grid-cols-3 gap-2">
        <div v-for="item in rules.decisions" :key="item.operation">
          <dt class="text-muted">
            {{ t(`desktop.browser.operation.${item.operation}`) }}
          </dt>
          <dd class="m-0">
            {{ t(`desktop.browser.permission.${item.value}`) }}
          </dd>
        </div>
      </dl>
    </template>
    <p v-else class="m-0 text-muted">
      {{ t('desktop.browser.siteRulesUnavailable') }}
    </p>
    <p class="m-0 text-[0.75rem] text-muted">
      {{ t('desktop.browser.permissionScope') }}
    </p>
  </section>
</template>
