<script setup lang="ts">
import type { LocalProvider, LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { UsageModelTotals } from '../../model/usageAnalytics'
import type { UsageChartOption } from '../../model/usageCharts'
import type { UsageChartPointer, UsageChartSelection } from './useUsageChart'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { useEventListener } from '@vueuse/core'
import { NModal, useThemeVars } from 'naive-ui'
import { computed, nextTick, onScopeDispose, shallowRef, useId, useTemplateRef, watch } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { createUsageModelDistribution, usageModelKey } from '../../model/usageAnalytics'
import { createUsagePieChart } from '../../model/usageCharts'
import { useUsageChart } from './useUsageChart'

const props = defineProps<{
  models: readonly UsageModelTotals[]
  providers: readonly LocalProvider[]
  catalog: readonly LocalRuntimeModelOption[]
  language: BuddyLocale
}>()
const { t } = useBuddyI18n(() => props.language)
const headingId = useId()
const helpId = useId()
const detailsId = useId()
const detailsTitleId = useId()
const chart = useTemplateRef<HTMLDivElement>('chart')
const membersEl = useTemplateRef<HTMLElement>('members')
const tooltipEl = useTemplateRef<HTMLElement>('tooltip')
const theme = useThemeVars()
const activeIndex = shallowRef<number | null>(null)
const detailsOpen = shallowRef(false)
const pointerDown = shallowRef(false)
const tooltipPoint = shallowRef<(UsageChartPointer & { source: 'pointer' | 'keys' }) | null>(null)
const tooltipBox = shallowRef({ left: 0, top: 0 })
const tooltipReady = shallowRef(false)
let returnFocus: HTMLElement | null = null
let restoringFocus = false
let pointerSerial = 0
let alive = true
onScopeDispose(() => {
  alive = false
})
const modelColors = ['#5479B5', '#D69B4C', '#439B8C', '#9472B7', '#CE788C', '#889CA6']
const rows = computed(() => {
  const providers = new Map(props.providers.map(provider => [provider.id, provider.displayName]))
  const catalog = new Map(props.catalog.map(model => [usageModelKey(model), model.displayName]))
  const number = new Intl.NumberFormat(props.language)
  const percent = new Intl.NumberFormat(props.language, { style: 'percent', maximumFractionDigits: 1 })
  return createUsageModelDistribution(props.models).map((group) => {
    const members = group.members.map(model => ({
      ...model,
      name: catalog.get(usageModelKey(model)) ?? model.modelId,
      provider: providers.get(model.providerId) ?? model.providerId,
      tokens: number.format(model.totalTokens),
      calls: t('usageAnalytics.modelCalls', { count: number.format(model.recordCount) }),
    })).sort((a, b) => b.totalTokens - a.totalTokens || a.name.localeCompare(b.name, props.language) || a.provider.localeCompare(b.provider, props.language))
    const aggregate = members.length > 1
    const name = aggregate ? t('usageAnalytics.otherModels', { count: members.length }) : members[0]!.name
    const provider = aggregate ? '' : members[0]!.provider
    const share = percent.format(group.share)
    const recordCount = members.reduce((sum, member) => sum + member.recordCount, 0)
    const tokens = number.format(group.totalTokens)
    const calls = t('usageAnalytics.modelCalls', { count: number.format(recordCount) })
    return {
      ...group,
      name,
      provider,
      aggregate,
      members,
      share,
      tokens,
      calls,
      label: `${name}\n${share}${aggregate ? '' : ` · ${provider}`}`,
      summary: aggregate
        ? `${name} · ${t('usageAnalytics.modelShare', { share })} · ${t('usageAnalytics.modelTokens', { count: tokens })} · ${calls}`
        : `${name} · ${provider} · ${t('usageAnalytics.modelShare', { share })} · ${t('usageAnalytics.modelTokens', { count: tokens })} · ${calls}`,
    }
  }).filter(row => row.totalTokens > 0)
})
const otherRow = computed(() => rows.value.find(row => row.aggregate) ?? null)
const activeRow = computed(() => activeIndex.value == null ? null : rows.value[activeIndex.value] ?? null)
const tooltipRow = computed(() => detailsOpen.value ? null : activeRow.value)
const option = computed<UsageChartOption>(() => {
  const base = createUsagePieChart(rows.value)
  const colors = theme.value
  return {
    ...base,
    series: base.series.map(series => ({
      ...series,
      label: { ...series.label, color: colors.textColor2 },
      labelLine: { ...series.labelLine, lineStyle: { color: colors.textColorDisabled, width: 1 } },
      emptyCircleStyle: { color: colors.actionColor },
      data: series.data.map((item, index) => ({
        ...item,
        itemStyle: { color: modelColors[index % modelColors.length] },
        labelLine: { lineStyle: { color: modelColors[index % modelColors.length] } },
      })),
    })),
  }
})
const tooltipStyle = computed(() => ({
  left: `${tooltipBox.value.left}px`,
  top: `${tooltipBox.value.top}px`,
  visibility: tooltipReady.value ? 'visible' as const : 'hidden' as const,
  background: theme.value.popoverColor,
  borderColor: theme.value.borderColor,
  color: theme.value.textColor2,
}))
const { showTip, hideTip } = useUsageChart(chart, option, {
  tooltip: false,
  onPointer: handlePointer,
  onSelect: handleSelect,
})
watch(rows, () => {
  activeIndex.value = null
  detailsOpen.value = false
  tooltipPoint.value = null
  tooltipReady.value = false
})
watch(tooltipRow, () => {
  tooltipReady.value = false
  if (tooltipRow.value)
    void measureTooltip()
})
watch(tooltipPoint, () => {
  if (!tooltipPoint.value) {
    tooltipReady.value = false
    return
  }
  if (tooltipReady.value)
    moveTooltip()
  else
    void measureTooltip()
})
useEventListener(window, 'resize', () => {
  if (tooltipPoint.value?.source === 'keys')
    placeKeyboardTooltip()
  void measureTooltip()
})
useEventListener(window, 'scroll', () => {
  if (tooltipPoint.value?.source === 'pointer')
    dismiss()
  else if (tooltipPoint.value?.source === 'keys')
    placeKeyboardTooltip()
}, { capture: true, passive: true })

function viewportSize() {
  return {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  }
}
function moveTooltip() {
  const point = tooltipPoint.value
  const element = tooltipEl.value
  if (!point || !element)
    return
  const rect = element.getBoundingClientRect()
  tooltipBox.value = placeUsageTooltip(
    { x: point.clientX, y: point.clientY },
    { width: rect.width, height: rect.height },
    viewportSize(),
  )
}
async function measureTooltip() {
  await nextTick()
  if (!tooltipEl.value || !tooltipPoint.value || !tooltipRow.value)
    return
  moveTooltip()
  tooltipReady.value = true
}
function chartAnchor(): { clientX: number, clientY: number } | null {
  const element = chart.value
  if (!element)
    return null
  const rect = element.getBoundingClientRect()
  return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }
}
function placeKeyboardTooltip() {
  if (activeIndex.value == null || detailsOpen.value)
    return
  const anchor = chartAnchor()
  tooltipPoint.value = anchor ? { source: 'keys', dataIndex: activeIndex.value, ...anchor } : null
}
function inspect(index: number) {
  if (!rows.value.length)
    return
  activeIndex.value = Math.max(0, Math.min(rows.value.length - 1, index))
  showTip(activeIndex.value)
  if (detailsOpen.value) {
    tooltipPoint.value = null
    return
  }
  placeKeyboardTooltip()
}
function dismiss() {
  activeIndex.value = null
  tooltipPoint.value = null
  tooltipReady.value = false
  hideTip()
}
function handlePointer(pointer: UsageChartPointer | null) {
  if (!alive || detailsOpen.value)
    return
  if (!pointer) {
    const serial = ++pointerSerial
    queueMicrotask(() => {
      if (!alive || serial !== pointerSerial || tooltipPoint.value?.source !== 'pointer')
        return
      dismiss()
    })
    return
  }
  pointerSerial += 1
  const changed = activeIndex.value !== pointer.dataIndex || tooltipPoint.value?.source !== 'pointer'
  activeIndex.value = pointer.dataIndex
  tooltipPoint.value = { source: 'pointer', ...pointer }
  if (changed)
    showTip(pointer.dataIndex)
}
function handleSelect(selection: UsageChartSelection) {
  const row = rows.value[selection.dataIndex]
  if (!row?.aggregate)
    return
  activeIndex.value = selection.dataIndex
  openDetails(chart.value)
}
function openDetails(target?: EventTarget | null) {
  if (detailsOpen.value || !otherRow.value)
    return
  returnFocus = target instanceof HTMLElement ? target : chart.value
  detailsOpen.value = true
  tooltipPoint.value = null
  tooltipReady.value = false
  hideTip()
}
function closeDetails() {
  detailsOpen.value = false
}
function restoreDetailsFocus() {
  restoringFocus = true
  const target = returnFocus?.isConnected ? returnFocus : chart.value
  returnFocus = null
  target?.focus({ preventScroll: true })
  restoringFocus = false
}
function onChartFocus() {
  if (pointerDown.value)
    return
  if (restoringFocus) {
    if (activeIndex.value != null)
      inspect(activeIndex.value)
    return
  }
  if (!detailsOpen.value)
    inspect(activeIndex.value ?? 0)
}
function onChartBlur() {
  if (!detailsOpen.value)
    dismiss()
}
function onChartPointerLeave() {
  pointerDown.value = false
  if (tooltipPoint.value?.source === 'pointer')
    dismiss()
}
function navigate(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    dismiss()
    return
  }
  if (event.key === 'Enter') {
    if (activeRow.value?.aggregate) {
      event.preventDefault()
      openDetails(chart.value)
    }
    return
  }
  const current = activeIndex.value ?? 0
  const next = { ArrowLeft: current - 1, ArrowUp: current - 1, ArrowRight: current + 1, ArrowDown: current + 1, Home: 0, End: rows.value.length - 1 }[event.key]
  if (next === undefined)
    return
  event.preventDefault()
  inspect(next)
}
function placeUsageTooltip(
  anchor: { x: number, y: number },
  size: { width: number, height: number },
  viewport: { width: number, height: number },
) {
  const margin = 8
  const gap = 14
  const width = Math.min(size.width, Math.max(0, viewport.width - margin * 2))
  const height = Math.min(size.height, Math.max(0, viewport.height - margin * 2))
  let left = anchor.x + gap
  let top = anchor.y + gap
  if (left + width > viewport.width - margin)
    left = anchor.x - gap - width
  if (top + height > viewport.height - margin)
    top = anchor.y - gap - height
  const maxLeft = Math.max(margin, viewport.width - margin - width)
  const maxTop = Math.max(margin, viewport.height - margin - height)
  return {
    left: Math.min(Math.max(left, margin), maxLeft),
    top: Math.min(Math.max(top, margin), maxTop),
  }
}
</script>

<template>
  <section data-settings-target="usage.models" class="usage-models relative flex min-w-0 flex-col gap-[12px] border border-solid border-border rounded-[8px] p-[18px]">
    <header class="usage-models__heading flex flex-wrap items-center justify-between gap-[12px]">
      <h3 :id="headingId">
        {{ t('usageAnalytics.models') }}
      </h3>
      <div class="usage-models__actions">
        <button
          v-if="otherRow" data-settings-target="usage.otherModels" type="button" class="usage-models__text-button" aria-haspopup="dialog"
          :aria-controls="detailsOpen ? detailsId : undefined" @click="openDetails($event.currentTarget)"
        >
          {{ t('usageAnalytics.viewOtherModels') }}
        </button>
        <span class="usage-models__count">{{ t('usageAnalytics.modelsCount', { count: models.length }) }}</span>
      </div>
    </header>
    <div
      ref="chart" class="usage-models__chart relative w-full h-[300px] min-h-[280px] flex-1 overflow-hidden rounded-[4px] focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-[2px]" role="group" tabindex="0" :aria-labelledby="headingId" :aria-describedby="helpId"
      @focus="onChartFocus" @blur="onChartBlur" @keydown="navigate" @pointerdown="pointerDown = true" @pointerup="pointerDown = false" @pointercancel="pointerDown = false" @pointerleave="onChartPointerLeave"
    />
    <span :id="helpId" class="usage-models__accessible absolute top-0 left-0 w-[1px] h-[1px] overflow-hidden whitespace-nowrap">{{ t('usageAnalytics.modelsKeyboard') }}</span>
    <span class="usage-models__accessible absolute top-0 left-0 w-[1px] h-[1px] overflow-hidden whitespace-nowrap" aria-live="polite">{{ detailsOpen ? '' : activeRow?.summary ?? '' }}</span>
    <span v-if="!rows.length" class="absolute inset-[calc(50%_+_16px)_0_auto] text-muted text-[13px] text-center pointer-events-none">0 tokens</span>
    <NModal
      :id="detailsId" :show="detailsOpen" preset="card" transform-origin="center"
      :aria-labelledby="detailsTitleId" :closable="false"
      :style="{ width: 'min(520px, calc(100% - 32px))', maxHeight: 'min(500px, calc(100dvh - 32px))' }"
      :content-style="{ display: 'flex', flexDirection: 'column', minHeight: 0, gap: '8px' }"
      @update:show="value => !value && closeDetails()"
      @after-enter="membersEl?.focus({ preventScroll: true })" @after-leave="restoreDetailsFocus"
    >
      <template #header>
        <span :id="detailsTitleId">{{ otherRow?.name }}</span>
      </template>
      <template #header-extra>
        <button type="button" class="usage-models__text-button" @click="closeDetails">
          {{ t('usageAnalytics.closeModelDetails') }}
        </button>
      </template>
      <template v-if="otherRow">
        <p class="usage-models__details-summary">
          {{ t('usageAnalytics.modelShare', { share: otherRow.share }) }} · {{ t('usageAnalytics.modelTokens', { count: otherRow.tokens }) }} · {{ otherRow.calls }}
        </p>
        <ul ref="members" class="usage-models__members" tabindex="0" :aria-labelledby="detailsTitleId">
          <li v-for="member in otherRow.members" :key="usageModelKey(member)" class="usage-models__member">
            <span>
              <span class="usage-models__member-name">{{ member.name }}</span>
              <span class="usage-models__member-provider">{{ member.provider }}</span>
            </span>
            <span class="usage-models__member-stats">
              <span>{{ t('usageAnalytics.modelTokens', { count: member.tokens }) }}</span>
              <span>{{ member.calls }}</span>
            </span>
          </li>
        </ul>
      </template>
    </NModal>
    <Teleport to=".buddy-app">
      <div v-if="tooltipRow && tooltipPoint" ref="tooltip" class="usage-models__tooltip" aria-hidden="true" :style="tooltipStyle">
        <strong>{{ tooltipRow.name }}</strong>
        <span v-if="!tooltipRow.aggregate">{{ tooltipRow.provider }}</span>
        <span>{{ t('usageAnalytics.modelShare', { share: tooltipRow.share }) }}</span>
        <span>{{ t('usageAnalytics.modelTokens', { count: tooltipRow.tokens }) }}</span>
        <span>{{ tooltipRow.calls }}</span>
      </div>
    </Teleport>
  </section>
</template>

<style scoped lang="scss">
.usage-models__heading h3 { margin: 0; color: var(--buddy-text-strong); font-size: 14px; font-weight: 600; }
.usage-models__actions { display: flex; min-width: 0; align-items: center; gap: 10px; }
.usage-models__count { color: var(--buddy-text-secondary); font-size: 11px; white-space: nowrap; }
.usage-models__text-button { border: 0; border-radius: 4px; background: transparent; padding: 0; color: var(--buddy-accent-text); cursor: pointer; font: inherit; font-size: 11px; }
.usage-models__text-button:focus-visible { outline: 2px solid var(--buddy-focus-ring); outline-offset: 2px; }
.usage-models__accessible { clip-path: inset(50%); }
.usage-models__details-summary { margin: 0; color: var(--buddy-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.usage-models__members { min-height: 0; margin: 0; padding: 0; overflow: auto; list-style: none; overscroll-behavior: contain; }
.usage-models__members:focus-visible { outline: 2px solid var(--buddy-focus-ring); outline-offset: 2px; }
.usage-models__member { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; align-items: start; border-bottom: 1px solid var(--buddy-border-subtle); padding: 7px 0; }
.usage-models__member-name { display: block; overflow-wrap: anywhere; color: var(--buddy-text-primary); font-size: 12px; font-weight: 550; }
.usage-models__member-provider { display: block; overflow-wrap: anywhere; color: var(--buddy-text-secondary); font-size: 11px; }
.usage-models__member-stats { display: grid; justify-items: end; color: var(--buddy-text-secondary); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.usage-models__tooltip { position: fixed; z-index: 40; box-sizing: border-box; max-width: min(280px, calc(100vw - 16px)); max-height: calc(100vh - 16px); overflow: hidden; border: 1px solid transparent; border-radius: 6px; box-shadow: var(--buddy-shadow-overlay); padding: 9px 12px; pointer-events: none; font-size: 12px; line-height: 1.45; }
.usage-models__tooltip strong, .usage-models__tooltip span { display: block; overflow-wrap: anywhere; }
.usage-models__tooltip strong { margin-bottom: 2px; color: var(--buddy-text-strong); font-weight: 600; }
</style>
