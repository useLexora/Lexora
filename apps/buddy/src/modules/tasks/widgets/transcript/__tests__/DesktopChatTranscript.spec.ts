// @vitest-environment jsdom
import type { LocalOutlineMessage } from '@buddy-shared/conversation/conversationApi'
import type { PropType } from 'vue'
import type { ChatOutlineItem } from '../../../model/transcript/chatOutline'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { deferred } from '@buddy-tests/deferred'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import DesktopChatTranscript from '../DesktopChatTranscript.vue'

vi.mock('../BuddyChatMessageList.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      props: {
        outlineItems: { type: Array as PropType<readonly ChatOutlineItem[]>, default: () => [] },
        outlineLoading: Boolean,
      },
      emits: ['prepareOutline'],
      setup(props, { emit }) {
        return () => h('output', { 'onClick': () => emit('prepareOutline'), 'data-loading': String(props.outlineLoading) }, props.outlineItems.map(item => item.text).join('|'))
      },
    }),
  }
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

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
    runs: [],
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
