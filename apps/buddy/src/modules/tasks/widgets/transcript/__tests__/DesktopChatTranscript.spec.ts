// @vitest-environment jsdom
import type { LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'
import type { LocalRun } from '@buddy-shared/runs/runApi'
import type { PropType } from 'vue'
import type { ChatOutlineItem } from '../../../model/transcript/chatOutline'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopChatTranscript from '../DesktopChatTranscript.vue'

vi.mock('@/modules/delivery/ui', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    DesktopDeliveryRuleDialog: defineComponent({
      props: { subject: { type: Object as PropType<{ runId: string }>, required: true } },
      setup: props => () => h('div', { role: 'dialog' }, props.subject.runId),
    }),
  }
})

vi.mock('../BuddyChatMessageList.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      props: {
        outlineItems: { type: Array as PropType<readonly ChatOutlineItem[]>, default: () => [] },
        outlineLoading: Boolean,
      },
      emits: ['prepareOutline'],
      setup(props, { emit, slots }) {
        return () => h('section', [
          h('output', { 'onClick': () => emit('prepareOutline'), 'data-loading': String(props.outlineLoading) }, props.outlineItems.map(item => item.text).join('|')),
          ...['one', 'two', 'child', 'automated', 'other-branch', 'finished'].map(runId => h('div', { 'data-run': runId }, slots.activityAction?.({ runId }))),
        ])
      },
    }),
  }
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

describe('desktopChatTranscript activity actions', () => {
  it('binds reminders to the clicked manual root and never follows a parallel turn', async () => {
    const fixture = mountTranscript(async () => [])
    const run: LocalRun = {
      id: 'one',
      approvalPolicy: 'policy',
      buddyId: 'buddy',
      branchId: 'branch-1',
      conversationId: 'conversation-1',
      completedAt: null,
      errorCode: null,
      executionProfile: 'workspace_write',
      modelId: 'model',
      providerId: 'provider',
      purpose: 'chat',
      reasoningLevel: null,
      startedAt: '2026-09-01T00:00:00.000Z',
      status: 'running',
      triggeringMessageId: 'input',
    }
    fixture.props.value = { ...fixture.props.value, runs: [
      run,
      { ...run, id: 'two', rootRunId: 'two' },
      { ...run, id: 'child', rootRunId: 'one' },
      { ...run, id: 'automated', purpose: 'automation' },
      { ...run, id: 'other-branch', branchId: 'fork' },
      { ...run, id: 'finished', status: 'completed' },
    ] }
    await nextTick()
    expect(document.querySelectorAll('[data-run] button')).toHaveLength(2)
    document.querySelector<HTMLButtonElement>('[data-run="one"] button')!.click()
    await nextTick()
    expect(document.querySelector('[role="dialog"]')?.textContent).toBe('one')
    fixture.props.value = { ...fixture.props.value, runs: [{ ...run, id: 'two' }] }
    await nextTick()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
})

describe('desktopChatTranscript outline inputs', () => {
  it('updates outline refs after task props change and ignores the old task response', async () => {
    const first = deferred<readonly LocalOutlineMessage[]>()
    const second = deferred<readonly LocalOutlineMessage[]>()
    const fixture = mountTranscript(() => first.promise)
    await nextTick()
    expect(fixture.loading()).toBe(true)
    fixture.props.value = {
      ...fixture.props.value,
      activeBranchId: 'branch-2',
      conversationId: 'conversation-2',
      loadOutlineMessages: () => second.promise,
    }
    await nextTick()
    expect(fixture.loading()).toBe(true)

    first.resolve([message('old', 'late old task')])
    await nextTick()
    expect(fixture.output()).toBe('')
    expect(fixture.loading()).toBe(true)
    second.resolve([message('new', 'current task')])

    await vi.waitFor(() => expect(fixture.output()).toBe('current task'))
    expect(fixture.loading()).toBe(false)
  })
})

function mountTranscript(loadOutlineMessages: () => Promise<readonly LocalOutlineMessage[]>) {
  const props = shallowRef({
    activeBranchId: 'branch-1',
    actionsDisabled: false,
    branches: [],
    changeSets: [],
    conversationId: 'conversation-1',
    editingMessageId: null,
    hasOlderMessages: false,
    isLoadingOlderMessages: false,
    language: 'zh-CN' as const,
    loadOutlineMessages,
    runEventBuckets: new Map(),
    runOutputs: [],
    runs: [] as LocalRun[],
    showReturnToLatest: false,
    timelineItems: [],
  })
  const root = document.createElement('div')
  document.body.append(root)
  const app = createApp({
    setup() {
      useProvideDesktopUi({
        userName: shallowRef(''),
        language: shallowRef('zh-CN'),
        isDark: shallowRef(false),
        appSidebarCollapsed: shallowRef(false),
        chat: shallowRef({ ...DEFAULT_DESKTOP_CHAT_PREFERENCES, permissionMode: 'policy_approval' }),
      })
      return () => h(DesktopChatTranscript, props.value)
    },
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  return {
    props,
    prepare: () => root.querySelector('output')?.click(),
    loading: () => root.querySelector('output')?.getAttribute('data-loading') === 'true',
    output: () => root.querySelector('output')?.textContent,
  }
}

function message(id: string, text: string): LocalOutlineMessage {
  return { id, text, triggeringMessageId: null, sender: { kind: 'user', deviceId: null, source: 'unknown' } }
}
