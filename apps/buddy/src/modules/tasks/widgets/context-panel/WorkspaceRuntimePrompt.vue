<script setup lang="ts">
import type { RuntimeGate } from '../../state/context-panel/useWorkspaceRuntimeGate'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { ArrowDownload16Regular, ArrowUp16Regular, Box24Regular } from '@vicons/fluent'
import { NButton, NProgress, NSpin } from 'naive-ui'
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { desktopRouteLocations } from '@/shared/navigation/desktopRoutes'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import { useDelayedLoading } from '@/shared/ui/loading/useDelayedLoading'

const props = defineProps<{ gate: RuntimeGate, terminal?: boolean, returnToTerminal?: boolean, compact?: boolean, language: BuddyLocale }>()
defineEmits<{ run: [local: boolean], dismiss: [] }>()
const { t } = useBuddyI18n(() => props.language)
const router = useRouter()
const showCheck = useDelayedLoading(() => props.gate.stage === 'check', 300)
const action = computed(() => props.gate.action ?? 'install')
const surface = computed(() => props.gate.feature ? 'feature' : props.terminal ? 'terminal' : 'files')
const description = computed(() => {
  const { name, requiredFeature, optionalUpdate } = props.gate
  if (optionalUpdate)
    return t('connectionRuntime.prompt.optional', { version: optionalUpdate.version, recommended: optionalUpdate.recommended })
  return t(`connectionRuntime.prompt.${requiredFeature ?? surface.value}`, { name })
})
const canImport = computed(() => !!props.gate.target && !!props.gate.error && ['release', 'verification', 'localPackage', 'download'].includes(props.gate.error))
function manage() {
  void router.push({ ...router.resolve(desktopRouteLocations.connections()), query: { runtime: '1' } })
}
</script>

<template>
  <section v-if="gate.stage !== 'check' || showCheck" class="flex flex-1 min-h-0 min-w-0 overflow-auto bg-surface text-fg" :class="{ 'runtime-compact': compact }" data-testid="workspace-runtime-prompt">
    <div class="m-auto min-w-0 flex flex-col items-center gap-3 py-6 text-center text-[13px] leading-relaxed [overflow-wrap:anywhere] max-w-90" :class="compact ? 'px-2' : 'px-5'">
      <span class="text-muted">{{ gate.name }}</span>
      <template v-if="gate.stage === 'blocked'">
        <div v-if="!compact" class="relative grid place-items-center size-12 text-muted" aria-hidden="true">
          <DesktopIcon :component="Box24Regular" :size="44" />
          <span v-if="gate.action" class="absolute bottom-0 right-0 grid place-items-center size-5 rounded-full bg-accent text-on-accent">
            <DesktopIcon :component="gate.action === 'update' ? ArrowUp16Regular : ArrowDownload16Regular" :size="14" />
          </span>
        </div>
        <p v-if="gate.error" class="m-0 text-danger" role="alert">
          {{ t(gate.feature && gate.error === 'unsupported' ? 'connectionRuntime.feature.unsupported' : `connectionRuntime.error.${gate.error}`) }}
        </p>
        <template v-else>
          <h3 class="m-0 font-600" :class="compact ? 'text-[14px]' : 'text-[16px]'">
            {{ gate.optionalUpdate ? t('connectionRuntime.target') : t(`connectionRuntime.prompt.${action}`) }}
          </h3>
          <p class="m-0 text-muted">
            {{ description }}
          </p>
        </template>
        <NButton type="primary" :size="compact ? 'small' : 'medium'" @click="$emit('run', false)">
          {{ gate.error ? t('desktop.context.retry') : gate.optionalUpdate ? t('connectionRuntime.updateTarget') : t(`connectionRuntime.${surface}.${action}`) }}
        </NButton>
        <NButton v-if="canImport" text type="primary" @click="$emit('run', true)">
          {{ t('connectionRuntime.import') }}
        </NButton>
        <NButton v-if="compact || returnToTerminal" text @click="$emit('dismiss')">
          {{ t(returnToTerminal ? 'desktop.terminal.return' : 'connectionRuntime.returnToFiles') }}
        </NButton>
        <NButton text type="primary" @click="manage">
          {{ t('connectionRuntime.manage') }}
        </NButton>
      </template>
      <div v-else class="grid w-full min-w-0 grid-cols-1 justify-items-center gap-3" role="status">
        <NProgress v-if="gate.progress !== undefined" type="line" :percentage="gate.progress" :height="4" class="w-48 max-w-full" />
        <NSpin v-else :size="24" />
        {{ t(`connectionRuntime.busy.${gate.stage}`) }}
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.runtime-compact :deep(.n-button) {
  max-width: 100%;
  height: auto;
  white-space: normal;
  line-height: 1.4;
  padding-block: 5px;
}
</style>
