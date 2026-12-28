// @vitest-environment jsdom
import type { ContextPanelSource } from '@buddy-shared/context-panel/contextPanel'
import type { LocalMessage } from '@buddy-shared/conversation/conversationApi'
import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { createWebLinkMenu } from '@/modules/tasks/state/context-panel/createWebLinkMenu'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import BuddyQuestionPrompt from '../../questions/BuddyQuestionPrompt.vue'
import BuddyChatMessageContent from '../BuddyChatMessageContent.vue'
import BuddyChatNarrationBody from '../BuddyChatNarrationBody.vue'
import { useProvideChatContent } from '../chatContentContext'

vi.mock('naive-ui', () => vi.importActual('naive-ui/es/index.mjs'))
vi.mock('@/modules/buddies', () => ({ useBuddyIdentity: () => shallowRef(null) }))

beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }))
})

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

async function settle() {
  await Promise.resolve()
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

async function mount(kind: 'message' | 'narration' | 'question', language: 'zh-CN' | 'en-US' = 'zh-CN') {
  const root = document.createElement('div')
  document.body.append(root)
  const content = 'Check [Docs](https://docs.example.test/guide)'
  const activeConversationId = shallowRef<string | null>('conversation-1')
  const message = shallowRef({
    attachments: [],
    branchId: 'branch-1',
    content,
    conversationId: 'conversation-1',
    createdAt: '2026-08-28T00:00:00.000Z',
    id: 'assistant-message',
    role: 'assistant',
    runId: 'run-1',
  } as LocalMessage)
  const openWebLink = vi.fn()
  const writeClipboardText = vi.fn(async () => {})
  const webLinkMenu = createWebLinkMenu({
    resources: { openWebLink },
    conversationId: () => activeConversationId.value,
    language: () => language,
    writeClipboardText,
  })

  const app = createApp({
    setup() {
      useProvideDesktopUi({
        userName: shallowRef(''),
        language: shallowRef(language),
        isDark: shallowRef(false),
        appSidebarCollapsed: shallowRef(false),
        chat: shallowRef(DEFAULT_DESKTOP_CHAT_PREFERENCES),
      })
      useProvideChatContent({
        openWebLink: (url, mode, source) => {
          openWebLink(url, source, mode)
        },
        canPreviewFile: () => false,
        previewFile: () => {},
        webLinkMenu,
        writeClipboardText,
      })
      return () => {
        if (kind === 'narration')
          return h(BuddyChatNarrationBody, { language, text: content })
        if (kind === 'question')
          return h(BuddyQuestionPrompt, { content, language, position: 1, total: 1 })
        return h(BuddyChatMessageContent, { message: message.value, language, writeClipboardText })
      }
    },
  })
  app.mount(root)
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  await vi.waitFor(() => expect(root.querySelector('a')).not.toBeNull())

  return {
    openWebLink,
    writeClipboardText,
    link: () => root.querySelector<HTMLAnchorElement>('a')!,
    openMenu: async () => {
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      root.querySelector('a')!.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      await settle()
    },
    choose: async (text: string) => {
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find(entry => entry.textContent === text)!
      item.querySelector<HTMLElement>('.n-dropdown-option-body__label')!.click()
      await settle()
    },
  }
}

it('wires web link routing, shortcuts, context menu, and clipboard copy in chat messages with task source', async () => {
  const f = await mount('message', 'zh-CN')
  const expectedSource: ContextPanelSource = { conversationId: 'conversation-1', runId: 'run-1' }

  f.link().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
  expect(f.openWebLink).toHaveBeenLastCalledWith('https://docs.example.test/guide', expectedSource, 'default')

  f.link().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
  await settle()
  expect(f.openWebLink).toHaveBeenLastCalledWith('https://docs.example.test/guide', expectedSource, 'in-app-new-tab')

  f.link().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }))
  await settle()
  expect(f.openWebLink).toHaveBeenLastCalledWith('https://docs.example.test/guide', expectedSource, 'system')

  await f.openMenu()
  expect([...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent)).toEqual(['在浏览器中打开', '复制链接'])
  await f.choose('在浏览器中打开')
  expect(f.openWebLink).toHaveBeenLastCalledWith('https://docs.example.test/guide', expectedSource, 'default')

  await f.openMenu()
  await f.choose('复制链接')
  expect(f.writeClipboardText).toHaveBeenLastCalledWith('https://docs.example.test/guide')
})

it.each(['narration', 'question'] as const)('uses the same configured open action in %s', async (kind) => {
  const f = await mount(kind, 'en-US')
  await f.openMenu()
  await f.choose('Open in browser')
  expect(f.openWebLink).toHaveBeenLastCalledWith('https://docs.example.test/guide', undefined, 'default')
})

it('ignores a stale web link menu action if the active conversation changed', async () => {
  const openWebLink = vi.fn()
  const writeClipboardText = vi.fn(async () => {})
  const menu = createWebLinkMenu({
    resources: { openWebLink },
    conversationId: () => 'conversation-2',
    language: () => 'en-US',
    writeClipboardText,
  })
  const items = await menu('https://docs.example.test/guide', { conversationId: 'conversation-1', runId: 'run-1' })
  await items[0]!.run?.()
  await items[1]!.run?.()
  expect(openWebLink).not.toHaveBeenCalled()
  expect(writeClipboardText).not.toHaveBeenCalled()
})
