<script setup lang="ts">
import type { InputInst } from 'naive-ui'
import type { ConnectionNode } from '../model/connectionGraph'
import { Add16Regular, PhoneDesktopAdd20Regular, Search20Regular, Server20Regular, WindowConsole20Regular } from '@vicons/fluent'
import { useEventListener } from '@vueuse/core'
import { NButton, NInput, NSwitch, NTooltip } from 'naive-ui'
import { computed, shallowRef, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { useDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopIcon from '@/shared/ui/icon/DesktopIcon.vue'
import DesktopExperimentalTag from '@/shared/ui/tag/DesktopExperimentalTag.vue'
import { useConnections } from '../connectionsContext'
import ConnectionTabs from './ConnectionTabs.vue'

const props = defineProps<{
  nodes: ConnectionNode[]
  disabled: boolean
  busy: boolean
  wslSupported: boolean
  active: boolean
}>()
const emit = defineEmits<{
  configure: [value: boolean]
  pair: []
  add: [kind: 'ssh' | 'wsl']
  preview: [id?: string]
  select: [id?: string]
}>()
const { language } = useDesktopUi()
const { t } = useBuddyI18n(language)
const { incomingAllowed, platform } = useConnections()
const search = useTemplateRef<InputInst>('search')
const query = shallowRef('')
const index = shallowRef(0)
const term = computed(() => query.value.trim().toLowerCase())
const hits = computed(() => term.value
  ? props.nodes.filter((item) => {
      const extra = item.kind === 'mobile' ? [item.device.name, t('desktop.settings.devices.title')] : []
      return [item.name, item.kind, item.description, ...extra].join(' ').toLowerCase().includes(term.value)
    })
  : [])
const current = computed(() => hits.value[index.value] ?? hits.value[0])
const targets = computed(() => [
  { kind: 'ssh' as const, icon: Server20Regular, label: 'SSH', action: t('connections.addSsh') },
  ...props.wslSupported ? [{ kind: 'wsl' as const, icon: WindowConsole20Regular, label: 'WSL', action: t('connections.addWsl') }] : [],
])

watch(term, () => {
  index.value = 0
})
watch(() => current.value?.id, id => emit('preview', id))
watch(() => props.active, (active) => {
  if (!active)
    query.value = ''
})

function keydown(event: KeyboardEvent) {
  if (event.isComposing)
    return
  const count = hits.value.length
  if (event.key === 'Escape') {
    query.value = ''
    search.value?.blur()
  }
  else if (event.key === 'Enter' && current.value) {
    emit('select', current.value.id)
    query.value = ''
    search.value?.blur()
  }
  else if (count && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    index.value = (index.value + (event.key === 'ArrowUp' ? -1 : 1) + count) % count
  }
  else {
    return
  }
  event.preventDefault()
  event.stopPropagation()
}

useEventListener('keydown', (event) => {
  if (!props.active || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k' || document.querySelector('[aria-modal="true"]'))
    return
  event.preventDefault()
  emit('select')
  search.value?.focus()
  search.value?.select()
})

function clear() {
  query.value = ''
}

defineExpose({ clear })
</script>

<template>
  <header class="toolbar flex flex-none items-center bg-surface border-b border-b-solid border-b-border" :lang="language">
    <h1 class="sr-only">
      {{ t('desktop.navigation.connections') }}
    </h1>
    <ConnectionTabs />
    <div class="targets flex items-center" role="group" :aria-label="t('connections.add')">
      <NButton type="primary" :disabled="disabled" :aria-label="t('connections.pair')" data-testid="pair-mobile-device" @click="emit('pair')">
        <template #icon>
          <DesktopIcon :component="PhoneDesktopAdd20Regular" :size="20" />
        </template>
        {{ t('desktop.settings.devices.title') }}
      </NButton>
      <NButton v-for="target in targets" :key="target.kind" :aria-label="`${target.action} · ${t('desktop.settings.experimental')}`" @click="emit('add', target.kind)">
        <template #icon>
          <span class="target-icon relative inline-flex text-accent-text">
            <DesktopIcon :component="target.icon" :size="20" />
            <DesktopIcon :component="Add16Regular" :size="12" class="absolute -bottom-0.5 -right-0.5 rounded-full bg-accent text-on-accent" />
          </span>
        </template>
        <span class="mr-2">{{ target.label }}</span>
        <DesktopExperimentalTag :language="language" />
      </NButton>
    </div>
    <div class="actions min-w-0 ml-auto flex items-center">
      <div class="search relative min-w-0">
        <NInput ref="search" v-model:value="query" :clearable="!!term" :placeholder="t('connections.search')" :input-props="{ 'aria-label': t('connections.search'), 'autocomplete': 'off' }" @keydown="keydown" @focus="emit('select')">
          <template #prefix>
            <DesktopIcon :component="Search20Regular" :size="16" class="text-muted" />
          </template>
          <template #suffix>
            <kbd v-if="!term" class="self-center text-[11px] leading-[18px] text-muted border border-solid border-border rounded-1 px-1">{{ platform === 'darwin' ? '⌘ K' : 'Ctrl K' }}</kbd>
            <span v-else class="text-xs text-muted whitespace-nowrap">{{ current ? `${hits.indexOf(current) + 1}/${hits.length}` : '0' }}</span>
          </template>
        </NInput>
        <div v-if="term" role="status" class="search-feedback absolute right-0 top-full z-3 mt-2 bg-raised border border-solid border-border rounded-menu text-xs p-2.5 text-muted shadow-sm">
          <template v-if="current">
            <strong class="text-fg break-all">{{ current.name }}</strong> · {{ t(hits.length > 1 ? 'connections.matches' : 'connections.match') }}
          </template>
          <template v-else>
            {{ t('connections.noMatch') }}
          </template>
        </div>
      </div>
      <NTooltip :delay="400" placement="bottom-end">
        <template #trigger>
          <div class="incoming flex flex-none items-center gap-3 text-[13px] whitespace-nowrap">
            <span id="incoming-label">{{ t('desktop.settings.devices.enable') }}</span>
            <NSwitch :round="false" :value="incomingAllowed" :loading="busy" :disabled="disabled" :aria-disabled="disabled" aria-labelledby="incoming-label" @update:value="emit('configure', $event)" />
          </div>
        </template>
        {{ t('connections.incomingHint') }}
      </NTooltip>
    </div>
  </header>
</template>

<style scoped lang="scss">
.toolbar {
  padding: 0 clamp(14px, 2cqw, 26px);
  min-height: 72px;
  gap: clamp(12px, 1.5cqw, 22px);
}

.targets,
.incoming {
  position: relative;
  padding-left: clamp(12px, 1.5cqw, 21px);

  &::before {
    content: '';
    position: absolute;
    left: 0;
    width: 1px;
    height: 21px;
    background: var(--buddy-border-subtle);
  }
}

.targets {
  gap: clamp(6px, 0.8cqw, 10px);

  :deep(.n-button) {
    height: 37px;
    font-weight: 500;
    padding-inline: clamp(9px, 1cqw, 14px);
  }
}

.actions {
  gap: clamp(10px, 1.3cqw, 18px);
}

.search {
  width: clamp(155px, 18cqw, 210px);
}

.search-feedback {
  width: max-content;
  max-width: min(65cqw, 320px);
}

@container (max-width: 1090px) {
  .search kbd {
    display: none;
  }
}

@mixin stacked {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  row-gap: 8px;
  padding-block: 10px;

  .actions {
    grid-area: 1 / 2;
  }

  .targets {
    grid-column: 1 / -1;
    padding-left: 0;
  }

  .targets::before {
    display: none;
  }
}

@container (max-width: 1400px) {
  .toolbar:where(:lang(en):has(.targets > :nth-child(3))) {
    @include stacked;
  }
}

@container (max-width: 1220px) {
  .toolbar:where(:lang(en)) {
    @include stacked;
  }
}

@container (max-width: 1080px) {
  .toolbar {
    @include stacked;
  }
}

@container (max-width: 736px) {
  .toolbar {
    grid-template-columns: minmax(0, 1fr);
    justify-items: start;
  }

  .actions {
    grid-area: auto;
    width: 100%;
    margin-left: 0;
    flex-wrap: wrap;
  }

  .search {
    flex: 1 1 132px;
  }

  .targets {
    flex-wrap: wrap;
  }
}

@container (max-width: 520px) {
  .toolbar {
    padding-inline: 9px;
    column-gap: 6px;
  }

  .actions {
    gap: 6px;
    max-width: 100%;
  }

  .incoming {
    font-size: 12px;
    gap: 5px;
    padding: 0;
  }

  .incoming::before {
    display: none;
  }

  .targets :deep(.n-button) {
    font-size: 12px;
    padding-inline: 7px;
  }

  .search-feedback {
    right: auto;
    left: 0;
  }
}
</style>
