import type { BuddyUserMessageContentV1 } from '@buddy-shared/conversation/buddyUserContent'
import type { LocalMessage } from '@buddy-shared/conversation/conversationApi'
import type { MaybeRefOrGetter } from 'vue'
// @vitest-environment jsdom

import { DEFAULT_DESKTOP_CHAT_PREFERENCES } from '@buddy-electron/shared/desktopApi'
import { spaceFileMediaUrl, taskFileMediaUrl } from '@buddy-shared/files/mediaPreview'
import { describe, expect, it, vi } from 'vitest'
import { computed, createApp, createSSRApp, h, shallowRef, toValue } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { useProvideDesktopUi } from '@/shared/ui/desktopUiContext'
import ChatMessageQueue from '../../composer/ChatMessageQueue.vue'
import BuddyChatMessageContent from '../BuddyChatMessageContent.vue'
import { provideChatBuddyIdentity } from '../chatBuddyIdentity'

vi.mock('@/modules/buddies', () => ({
  useBuddyIdentity: (id: MaybeRefOrGetter<string>) => computed(() => toValue(id) === 'actor-1' ? { id: 'actor-1', name: '审查员' } : null),
}))

describe('buddyChatMessageContent', () => {
  it('renders user messages as literal plain text', async () => {
    const text = '升级 @earendil-works/pi-ai@0.84.1，参考 **说明** 和 [版本](https://example.com)'
    const document = parseHtml(await renderMessage('user', text))

    expect(document.body.textContent).toBe(text)
    expect(document.querySelector('.buddy-chat-user-bubble__body')?.textContent?.trim()).toBe(text)
    expect(document.querySelector('a, strong')).toBeNull()
  })

  it('only enables grouped image layout in assistant replies', async () => {
    const text = '![a](https://example.com/a.png)\n\n![b](https://example.com/b.png)'
    const reply = parseHtml(await renderMessage('assistant', text))
    expect(reply.querySelectorAll('.assistant-image-layout .paragraph-node')).toHaveLength(1)
    expect(await renderMessage('user', text)).not.toContain('assistant-image-layout')
  })

  it('renders assistant Markdown links and substitutes alt text for remote HTML images', async () => {
    const message = createMessage('assistant', '参考 **说明** 和 [版本](https://example.com)，不要加载 <img src="https://example.com/pixel.png" alt="像素">')
    const root = document.createElement('div')
    const app = createApp(messageComponent(message))
    app.mount(root)
    try {
      await vi.waitFor(() => expect(root.querySelector('[role="status"]')?.textContent).toBe('像素'))
      const link = root.querySelector('a')
      expect(root.querySelector('strong')?.textContent).toBe('说明')
      expect(link?.textContent).toBe('版本')
      expect(link?.getAttribute('href')).toBe('https://example.com')
      expect(root.querySelector('img')).toBeNull()
      expect(root.querySelector('.buddy-chat-user-bubble')).toBeNull()
    }
    finally {
      app.unmount()
    }
  })

  it.each([
    ['assistant', 'run-1', { buddyId: 'actor-1', name: '审查员' }],
    ['assistant', 'unknown-run', undefined],
    ['user', 'run-1', undefined],
  ] as const)('attributes quote sources to the original author for %s / %s', async (role, runId, author) => {
    const document = parseHtml(await renderMessage(role, 'Quoted text', runId))
    const source = JSON.parse(document.querySelector('[data-quote-source]')!.getAttribute('data-quote-source')!)
    expect(source).toEqual({ conversationId: 'conversation-1', branchId: 'branch-1', messageId: `${role}-message`, role, runId, ...(author ? { author } : {}) })
  })

  it.each([
    ['history', 'desktop'],
    ['queue', 'desktop'],
    ['history', 'local'],
    ['queue', 'local'],
    ['history', 'workspace'],
    ['queue', 'workspace'],
  ] as const)('keeps %s cards and tooltips scoped to the %s file origin', async (surface, origin) => {
    const desktop = origin === 'desktop'
    const name = desktop ? 'photo.png' : 'notes.txt'
    const path = origin === 'workspace' ? `/home/dev/${name}` : `/private/host/${name}`
    const file = { kind: 'file' as const, name, mimeType: desktop ? 'image/png' : 'text/plain', path, sizeBytes: 2048 }
    const reference = origin === 'workspace'
      ? { workspaceReference: { ...file, target: { spaceId: 'space', directoryId: 'root', path: name, revision: 1 } } }
      : { localReference: file, desktopVersion: desktop ? 'a'.repeat(64) : undefined }
    const content: BuddyUserMessageContentV1 = {
      userContent: { version: 1, body: [{ type: 'paragraph', content: [{ type: 'resource_ref', resourceId: 'file' }] }], panelResourceIds: ['file'] },
      resourceSnapshots: [{ resourceId: 'file', ...reference }],
    }
    const message = { ...createMessage('user', ''), content }
    const root = document.createElement('div')
    document.body.append(root)
    const queue = {
      render: () => h(ChatMessageQueue, {
        items: [{ id: 'pending', buddyId: 'actor', branchId: 'branch', conversationId: 'task', content, state: 'waiting', createdAt: message.createdAt, attachments: [] }],
        pending: new Set<string>(),
        language: 'zh-CN',
      }),
    }
    const app = createApp(surface === 'history' ? messageComponent(message) : queue)
    try {
      app.mount(root)
      const card = root.querySelector('[data-resource-card="file"]')!
      expect(card.textContent).toContain(file.name)
      expect(card.querySelector('img[src^="lexora-file:"]')).toBeNull()
      if (surface === 'history')
        expect(root.querySelector('[data-resource-id="file"]')?.textContent).toBe(`@${name}`)
      card.querySelector<HTMLButtonElement>('.chat-input-material-card__trigger')!.click()
      const tooltip = () => document.querySelector('.resource-quote-preview')?.textContent
      await vi.waitFor(() => expect(tooltip()).toContain(name))
      if (desktop) {
        expect(tooltip()).not.toContain(path)
        expect(card.innerHTML).not.toContain(encodeURIComponent(path))
      }
      else {
        expect(tooltip()).toContain(path)
      }
    }
    finally {
      app.unmount()
      root.remove()
    }
  })

  it.each([false, true])('resolves a photo through its own task or workspace without a caption or empty text bubble (workspace: %s)', async (workspace) => {
    const photo = { kind: 'file' as const, name: 'summer #1.jpg', mimeType: 'image/jpeg', path: '/photos/summer #1.jpg', sizeBytes: 2000 }
    const target = { spaceId: 'space', directoryId: 'root', path: photo.name, revision: 1 }
    const content: BuddyUserMessageContentV1 = {
      userContent: { version: 1, body: [{ type: 'paragraph', content: [] }], panelResourceIds: ['photo'] },
      resourceSnapshots: [workspace ? { resourceId: 'photo', workspaceReference: { ...photo, target } } : { resourceId: 'photo', localReference: photo }],
    }
    const document = parseHtml(await renderContent({
      attachments: [],
      branchId: 'branch',
      conversationId: 'task',
      id: 'input',
      runId: null,
      createdAt: '2026-08-28T00:00:00.000Z',
      role: 'user',
      content,
    }))
    const card = document.querySelector('[data-resource-card="photo"]')!
    expect(card.querySelector('img')?.getAttribute('src')).toBe(workspace ? spaceFileMediaUrl(target) : taskFileMediaUrl({ conversationId: 'task', path: photo.path }))
    expect(card.textContent).not.toContain(photo.name)
    expect(document.querySelector('.buddy-chat-user-bubble')).toBeNull()
  })

  it.each([false, true])('renders inline-only snapshots once above the body and keeps named references readable (independent attachment: %s)', async (panel) => {
    const html = await renderStructuredUserMessage(panel)
    const document = parseHtml(html)
    const body = document.querySelector('.buddy-chat-message-content__structured-body')
    const reference = document.querySelector('[data-resource-id="resource-1"]')

    expect(body?.textContent).toContain('先看@reference.png后@reference.png')
    expect(reference?.textContent).toBe('@reference.png')
    expect(document.querySelectorAll('.buddy-chat-message-content__attachment')).toHaveLength(1)
    expect(body?.querySelector('.buddy-chat-user-bubble__body')).not.toBeNull()
    expect(body?.querySelector('[data-material-key]')).toBeNull()
    expect(document.querySelectorAll('.buddy-chat-resource-reference')).toHaveLength(2)
    expect(document.querySelector(reference!.getAttribute('href')!)).not.toBeNull()
    expect(document.querySelector('[data-material-key] img')?.getAttribute('src')).toBe('lexora-attachment://preview/attachment-1')
  })
})

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function renderMessage(role: LocalMessage['role'], text: string, runId: string | null = null): Promise<string> {
  return renderContent(createMessage(role, text, runId))
}

function createMessage(role: LocalMessage['role'], text: string, runId: string | null = null) {
  return {
    attachments: [],
    branchId: 'branch-1',
    content: text,
    conversationId: 'conversation-1',
    createdAt: '2026-08-28T00:00:00.000Z',
    id: `${role}-message`,
    role,
    runId,
  } as LocalMessage
}

async function renderStructuredUserMessage(panel: boolean): Promise<string> {
  const message = {
    attachments: [{
      attachmentId: 'attachment-1',
      kind: 'image',
      mimeType: 'image/png',
      name: 'reference.png',
      previewUrl: null,
      sizeBytes: 2048,
    }],
    branchId: 'branch-1',
    content: {
      resourceSnapshots: [{ attachmentId: 'attachment-1', resourceId: 'resource-1' }],
      userContent: {
        body: [{
          content: [
            { text: '先看', type: 'text' },
            { resourceId: 'resource-1', type: 'resource_ref' },
            { text: '后', type: 'text' },
            { resourceId: 'resource-1', type: 'resource_ref' },
          ],
          type: 'paragraph',
        }],
        panelResourceIds: panel ? ['resource-1'] : [],
        version: 1,
      },
    },
    conversationId: 'conversation-1',
    createdAt: '2026-08-28T00:00:00.000Z',
    id: 'user-structured-message',
    role: 'user',
    runId: null,
  } as LocalMessage

  return renderContent(message)
}

function renderContent(message: LocalMessage) {
  return renderToString(createSSRApp(messageComponent(message)))
}

function messageComponent(message: LocalMessage) {
  return {
    setup() {
      provideChatBuddyIdentity(() => [{ id: 'run-1', buddyId: 'actor-1' }])
      useProvideDesktopUi({
        userName: shallowRef(''),
        language: shallowRef('zh-CN'),
        isDark: shallowRef(false),
        appSidebarCollapsed: shallowRef(false),
        chat: shallowRef({ ...DEFAULT_DESKTOP_CHAT_PREFERENCES, permissionMode: 'policy_approval' }),
      })
      return () => h(BuddyChatMessageContent, {
        language: 'zh-CN',
        message,
        writeClipboardText: async () => {},
      })
    },
  }
}
