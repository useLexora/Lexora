// @vitest-environment jsdom
import type { DeliveryApi, DeliveryChangeKind, DeliveryRecord, DeliveryRule, RetryDelivery, SaveDeliveryRule } from '@buddy-shared/delivery/deliveryApi'
import type { MessageChannelApi, MessageChannelSnapshot } from '@buddy-shared/messageChannels/messageChannelApi'
import type { VNode } from 'vue'
import { deliveryRuleSchema, retryDeliverySchema, saveDeliveryRuleSchema } from '@buddy-shared/delivery/deliveryApi'
import { NMessageProvider } from 'naive-ui'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import DesktopDeliveryHistoryDialog from '../DesktopDeliveryHistoryDialog.vue'
import DesktopDeliveryRuleDialog from '../DesktopDeliveryRuleDialog.vue'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.innerHTML = ''
})
const subject = { scope: 'automation', automationId: 'daily', automationRevision: 3 } as const
const target = { targetId: 'recipient', bindingId: 'alice' }
const baseRule = {
  ...subject,
  trigger: 'completed',
  enabled: true,
  ruleId: 'rule',
  revision: 2,
  content: 'status',
  targets: [target],
} satisfies DeliveryRule

function fixture(render: () => VNode, rules: DeliveryRule[] = []) {
  const snapshot: MessageChannelSnapshot = {
    providers: [],
    connections: [{ connectionId: 'channel', name: 'WeChat', protocol: 'weixin-ilink', providerId: 'provider', enabled: true, status: 'ready' }],
    targets: [{ ...target, connectionId: 'channel', name: 'Alice' }],
  }
  const saved: SaveDeliveryRule[] = []
  const retries: RetryDelivery[] = []
  const records: DeliveryRecord[] = []
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const deliveryListeners = new Set<(kind: DeliveryChangeKind) => void>()
  const delivery: DeliveryApi = {
    onChanged(listener) {
      deliveryListeners.add(listener)
      return () => deliveryListeners.delete(listener)
    },
    listRules: vi.fn<DeliveryApi['listRules']>(async query => rules.filter(rule => rule.scope === query?.scope)),
    saveRule: async (input) => {
      const { expectedRevision, ...payload } = saveDeliveryRuleSchema.parse(input)
      const rule = deliveryRuleSchema.parse({ ...payload, ruleId: input.ruleId ?? 'new', revision: (expectedRevision ?? 0) + 1 })
      saved.push(input)
      rules = [rule]
      return rule
    },
    removeRule: async ({ ruleId, expectedRevision }) => {
      const current = rules.find(rule => rule.ruleId === ruleId && rule.revision === expectedRevision)
      if (!current)
        return false
      rules = rules.filter(rule => rule !== current)
      return true
    },
    listDeliveries: vi.fn<DeliveryApi['listDeliveries']>(async () => ({ items: records, nextCursor: null })),
    retry: async (input) => {
      retries.push(retryDeliverySchema.parse(input))
      return records[0]!
    },
  }
  const messageChannels: Pick<MessageChannelApi, 'list' | 'onChanged'> = { onChanged: subscribe, list: vi.fn(async () => snapshot) }
  vi.stubGlobal('lexoraDesktop', { localChat: { delivery, messageChannels } })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({ render: () => h(NMessageProvider, null, { default: render }) })
  app.use(createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: {} },
    { path: '/connections/channels/:connectionId?', name: 'desktop.connections.channels', component: {} },
  ] }))
  app.mount(root)
  cleanups.push(() => app.unmount())
  return {
    snapshot,
    saved,
    retries,
    records,
    delivery,
    messageChannels,
    changed: () => listeners.forEach(listener => listener()),
    deliveryChanged: (kind: DeliveryChangeKind) => deliveryListeners.forEach(listener => listener(kind)),
  }
}

function control(label: string, selector = 'button') {
  const el = [...document.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent?.includes(label))
  if (!el)
    throw new Error(`Missing ${label}: ${document.body.textContent}`)
  return el
}

async function click(label: string, selector = 'button') {
  control(label, selector).click()
  await nextTick()
}

const checkbox = '[role="checkbox"]'
const dialog = () => h(DesktopDeliveryRuleDialog, { subject, language: 'zh-CN', label: 'Daily', planSaved: true })

it('requires new consent after a plan revision or content change and retries only the rule after a conflict', async () => {
  const f = fixture(dialog, [{ ...baseRule, automationRevision: 2, includeManual: true, content: 'result' }])
  await vi.waitFor(() => expect(document.body.textContent).toContain('待重新授权'))
  expect(document.body.textContent).toContain('计划已保存')
  expect(control('立即运行', checkbox).getAttribute('aria-checked')).toBe('false')
  expect(control('确认并开启').hasAttribute('disabled')).toBe(true)
  await click('Alice', checkbox)
  expect(document.body.textContent).toContain('不保证长期主动推送')
  await click('我同意外发', checkbox)
  await click('回复预览', 'label')
  expect(control('确认并开启').hasAttribute('disabled')).toBe(true)
  await click('立即运行', checkbox)
  await click('我同意外发', checkbox)
  vi.spyOn(f.delivery, 'saveRule').mockRejectedValueOnce(new Error('sensitive failure details'))
  await click('确认并开启')
  await vi.waitFor(() => expect(document.body.textContent).toContain('未能确认外发授权'))
  expect(document.body.textContent).not.toContain('sensitive failure details')
  expect(f.saved).toHaveLength(0)
  expect(control('确认并开启').hasAttribute('disabled')).toBe(true)
  await click('我同意外发', checkbox)
  await click('确认并开启')
  await vi.waitFor(() => expect(f.saved).toEqual([{
    ...subject,
    expectedRevision: 2,
    ruleId: 'rule',
    enabled: true,
    includeManual: true,
    content: 'preview',
    trigger: 'completed',
    targets: [target],
  }]))
})

it('never carries consent across a changed binding, including a new recipient with the same target ID', async () => {
  const f = fixture(dialog)
  await vi.waitFor(() => expect(document.body.textContent).toContain('Alice'))
  await click('Alice', checkbox)
  await click('我同意外发', checkbox)
  f.snapshot.targets = [{ ...f.snapshot.targets[0]!, name: 'Bob', bindingId: 'bob' }]
  f.changed()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Bob'))
  expect(control('确认并开启').hasAttribute('disabled')).toBe(true)
  await click('Bob', checkbox)
  expect(control('我同意外发', checkbox).getAttribute('aria-checked')).toBe('false')
  await click('我同意外发', checkbox)
  await click('确认并开启')
  await vi.waitFor(() => expect(f.saved).toEqual([{
    ...subject,
    expectedRevision: null,
    enabled: true,
    includeManual: false,
    content: 'status',
    trigger: 'completed',
    targets: [{ targetId: 'recipient', bindingId: 'bob' }],
  }]))
})

it('does not retire unchanged rules and allows revision-checked revocation even with a broken connection', async () => {
  const f = fixture(dialog, [baseRule])
  await vi.waitFor(() => expect(document.body.textContent).toContain('已开启'))
  expect(control('确认更新授权').hasAttribute('disabled')).toBe(true)
  f.snapshot.connections[0]!.status = 'expired'
  f.changed()
  await vi.waitFor(() => expect(document.body.textContent).toContain('目标不可用'))
  await click('撤销授权')
  await vi.waitFor(() => expect(document.body.textContent).toContain('撤销“成功完成”'))
  await click('撤销授权', '.n-popconfirm button')
  await vi.waitFor(() => expect(document.body.textContent).toContain('已撤销外发授权'))
  expect(await f.delivery.listRules({ scope: 'automation', automationId: 'daily' })).toEqual([])
  expect(f.saved).toEqual([])
})

it('keeps external approval reminders status-only and links to channels when there is no eligible recipient', async () => {
  const f = fixture(() => h(DesktopDeliveryRuleDialog, { subject: { scope: 'global' }, language: 'zh-CN' }))
  f.snapshot.connections[0]!.enabled = false
  await vi.waitFor(() => expect(document.querySelector('a')?.getAttribute('href')).toBe('/connections/channels'))
  f.snapshot.connections[0]!.enabled = true
  f.changed()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Alice'))
  await click('待审批')
  expect(document.body.textContent).not.toContain('完整回复')
  await click('Alice', checkbox)
  expect(control('我同意外发', checkbox).textContent).toContain('含自动化')
  await click('我同意外发', checkbox)
  await click('确认并开启')
  expect(f.saved).toEqual([{ scope: 'global', trigger: 'approval', content: 'status', expectedRevision: null, enabled: true, targets: [target] }])
})

it('ignores receipt bursts in rule views and refreshes the displayed rule without re-reading channels', async () => {
  const f = fixture(dialog, [baseRule])
  await vi.waitFor(() => expect(document.body.textContent).toContain('已开启'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    for (let i = 0; i < 20; i++) f.deliveryChanged('records')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.delivery.listRules).toHaveBeenCalledTimes(1)
    vi.mocked(f.delivery.listRules).mockResolvedValueOnce([{ ...baseRule, automationRevision: 1 }])
    f.deliveryChanged('rules')
    await vi.advanceTimersByTimeAsync(500)
    expect(document.body.textContent).toContain('待重新授权')
    expect(f.messageChannels.list).toHaveBeenCalledTimes(1)
  }
  finally {
    vi.useRealTimers()
  }
})

it('refreshes only the open history cursor once per burst and drops pending reads on close', async () => {
  const open = shallowRef(false)
  const f = fixture(() => open.value ? h(DesktopDeliveryHistoryDialog, { language: 'zh-CN' }) : h('span'))
  f.deliveryChanged('records')
  expect(f.delivery.listDeliveries).not.toHaveBeenCalled()
  vi.mocked(f.delivery.listDeliveries).mockResolvedValueOnce({ items: [], nextCursor: 'next' })
  open.value = true
  await vi.waitFor(() => expect(document.body.textContent).toContain('下一页'))
  await click('下一页')
  await vi.waitFor(() => expect(document.body.textContent).toContain('返回第一页'))
  const channelReads = vi.mocked(f.messageChannels.list).mock.calls.length
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    f.deliveryChanged('rules')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.delivery.listDeliveries).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 20; i++) f.deliveryChanged('records')
    await vi.advanceTimersByTimeAsync(500)
    expect(f.delivery.listDeliveries).toHaveBeenCalledTimes(3)
    expect(f.delivery.listDeliveries).toHaveBeenLastCalledWith({ cursor: 'next' })
    expect(f.messageChannels.list).toHaveBeenCalledTimes(channelReads)
    f.deliveryChanged('records')
    open.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(500)
    expect(f.delivery.listDeliveries).toHaveBeenCalledTimes(3)
  }
  finally {
    vi.useRealTimers()
  }
})

it('uses one unfiltered page for every source, including a consumed grant and a plan blocked before an occurrence', async () => {
  const f = fixture(() => h(DesktopDeliveryHistoryDialog, { language: 'zh-CN' }))
  const time = '2026-02-01T12:00:00.000Z'
  const run: DeliveryRecord = {
    scope: 'run',
    trigger: 'completed',
    content: 'status',
    ruleId: 'consumed',
    attempt: 1,
    deliveryId: 'one-shot',
    status: 'failed',
    retryable: true,
    target,
    createdAt: time,
    updatedAt: time,
  }
  f.records.push(
    { ...run, runId: 'task' },
    { ...run, scope: 'global', trigger: 'approval', deliveryId: 'resolved', status: 'unknown', retryable: false },
    { ...run, scope: 'automation', automationId: 'daily', deliveryId: 'blocked', trigger: 'failed', retryable: false },
    { ...run, deliveryId: 'oversized', content: 'result', code: 'RESULT_TOO_LONG', retryable: false },
  )
  await vi.waitFor(() => expect(document.body.textContent).toContain('本轮提醒'))
  expect(f.delivery.listDeliveries).toHaveBeenCalledExactlyOnceWith({})
  expect(f.delivery.listRules).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('全局提醒 · 待审批')
  expect(document.body.textContent).toContain('自动化未能启动')
  expect(document.body.textContent).toContain('完整回复超过 4096 个 UTF-16 码元，未发送')
  expect(document.querySelector('time')?.dateTime).toBe(time)
  expect([...document.querySelectorAll('button')].filter(el => el.textContent?.includes('重新发送'))).toHaveLength(1)
  await click('重新发送')
  await vi.waitFor(() => expect(document.body.textContent).toContain('不会重新执行任务'))
  expect(document.querySelector('.n-popconfirm')?.textContent).toContain('仅状态')
  expect(f.retries).toHaveLength(0)
  await click('重新发送', '.n-popconfirm button')
  await vi.waitFor(() => expect(f.retries).toEqual([{ deliveryId: 'one-shot', expectedAttempt: 1 }]))
  expect(f.delivery.listRules).not.toHaveBeenCalled()
})

it('filters by occurrence, suppresses revoked and blocked retries, and requires explicit duplicate-risk consent for unknown attempts', async () => {
  const time = '2026-02-01T12:00:00.000Z'
  const f = fixture(() => h(DesktopDeliveryHistoryDialog, {
    occurrence: { id: 'occurrence', automationName: 'Daily', scheduledFor: time },
    language: 'zh-CN',
  }), [baseRule])
  const record: DeliveryRecord = {
    scope: 'automation',
    automationId: 'daily',
    occurrenceId: 'occurrence',
    trigger: 'completed',
    content: 'status',
    ruleId: 'rule',
    attempt: 2,
    deliveryId: 'entry',
    status: 'unknown',
    retryable: true,
    target,
    createdAt: time,
    updatedAt: time,
  }
  f.records.push(
    record,
    { ...record, deliveryId: 'blocked', status: 'blocked', retryable: false },
    { ...record, deliveryId: 'revoked', status: 'failed', target: { ...target, bindingId: 'old' } },
    { ...record, deliveryId: 'other', occurrenceId: 'elsewhere', code: 'OTHER_RECORD' },
  )
  await vi.waitFor(() => expect(document.body.textContent).toContain('发送结果未知'))
  expect(f.delivery.listDeliveries).toHaveBeenCalledExactlyOnceWith({ occurrenceId: 'occurrence' })
  expect(f.delivery.listRules).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain('OTHER_RECORD')
  expect(document.body.textContent).toContain('已阻止')
  expect([...document.querySelectorAll('button')].filter(el => el.textContent?.includes('重新发送'))).toHaveLength(1)
  await click('重新发送')
  await vi.waitFor(() => expect(document.body.textContent).toContain('我了解对方可能已收到消息'))
  const confirm = control('重新发送', '.desktop-risk-confirmation button')
  expect(confirm.hasAttribute('disabled')).toBe(true)
  expect(f.retries).toHaveLength(0)
  await click('我了解对方可能已收到消息', checkbox)
  confirm.click()
  await vi.waitFor(() => expect(f.retries).toEqual([{ deliveryId: 'entry', expectedAttempt: 2, confirmDuplicateRisk: true }]))
})
