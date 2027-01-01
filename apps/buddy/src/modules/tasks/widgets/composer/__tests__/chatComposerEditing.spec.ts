// @vitest-environment jsdom
import type { DesktopBrowserPageReference } from '@buddy-shared/browser/browserDesktopApi'
import type { BuddyComposerSource } from '@buddy-shared/conversation/composerResource'
import type { BuddyServiceTier, BuddyThinkingLevel } from '@buddy-shared/conversation/modelSelection'
import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'
import type { ShallowRef } from 'vue'
import type { RestoreHistoryInput } from '../../../state/composer/restoreHistoryInput'
import type { ComposerResourcesState, ComposerResourceView } from '../../../state/composer/typing'
import type { BrowserMentionContext } from '../typing'
import type { ChatComposerContextOptions, ChatComposerSessionScope, ChatComposerSubmitPayload, ChatPromptContextOption } from '@/modules/prompt-input'
import type { WorkbenchCommandPort } from '@/shared/ui/contributions/workbenchCommands'
import { BUDDY_ATTACHMENT_COUNT_LIMIT } from '@buddy-shared/conversation/attachmentPolicy'
import { resourceQuoteText } from '@buddy-shared/conversation/buddyResourceQuoteText'
import { projectBuddyUserContent } from '@buddy-shared/conversation/buddyUserContentProjection'
import { composerMentionShortcuts } from '@buddy-shared/shortcuts/composerMentionShortcut'
import { deferred } from '@buddy-tests/deferred'
import { undoDepth } from '@tiptap/pm/history'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import { EditorContent } from '@tiptap/vue-3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, shallowRef } from 'vue'
import { chatComposerDocumentToUserContent, createChatComposerContentFromText, getChatComposerResourceIds } from '@/modules/prompt-input'
import { replaceChatComposerDocument } from '@/modules/prompt-input/editor/chatComposerResourceEditing'
import { CHAT_COMPOSER_CLIPBOARD_TYPE, insertChatComposerResources, insertChatComposerSessionReferences } from '@/modules/prompt-input/ui'
import { contentWindowScopeKey } from '@/platform/desktop/useContentWindowScope'
import { useProvideWorkbenchCommands } from '@/shared/ui/contributions/workbenchCommands'
import { copyReferenceClipboard } from '@/shared/ui/selection/referenceClipboard'
import { writeChatUserClipboard } from '../../../model/transcript/chatUserClipboard'
import { useChatComposer } from '../useChatComposer'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  vi.restoreAllMocks()
})

function fileOption(name: string): ChatPromptContextOption {
  return {
    description: null,
    kind: 'file',
    label: name,
    path: name,
    source: { bindingId: 'binding-1', relativePath: name, spaceId: 'space-1' },
    value: name,
  }
}

function testSourceId(source: BuddyComposerSource): string | null {
  if (!('relativePath' in source))
    return null
  return source.relativePath === 'a.ts' ? 'res-a' : source.relativePath === 'folder' ? 'res-folder' : source.relativePath === 'b.ts' ? 'res-b' : null
}

function workspaceView(resourceId: string, name: string, path: string, kind: 'file' | 'directory' = 'file'): ComposerResourceView {
  const directory = kind === 'directory'
  const mimeType = directory ? 'inode/directory' : 'text/plain'
  return {
    accepted: true,
    canRetry: false,
    resource: {
      draftId: 'draft-1',
      kind: directory ? 'directory' : 'text',
      mimeType,
      name,
      previewUrl: null,
      resourceId,
      sizeBytes: directory ? 0 : 10,
      source: {
        workspaceReference: {
          kind,
          mimeType,
          name,
          path,
          sizeBytes: directory ? 0 : 10,
          target: { directoryId: 'dir-1', path: name, revision: 1, spaceId: 'space-1' },
        },
      },
      state: 'ready',
    },
  }
}

function externalView(resourceId: string, name: string, path: string): ComposerResourceView {
  const localReference = { kind: 'file' as const, mimeType: 'text/plain', name, path, sizeBytes: 10 }
  return {
    accepted: true,
    canRetry: false,
    resource: {
      draftId: 'draft-1',
      kind: 'text',
      localReference,
      mimeType: 'text/plain',
      name,
      previewUrl: null,
      resourceId,
      sizeBytes: 10,
      source: { localReference },
      state: 'ready',
    },
  }
}

function workspaceOption(name: string, relativePath: string, entryKind: 'file' | 'directory' = 'file', path = `/work/${relativePath}`): ChatPromptContextOption {
  return {
    category: 'space',
    description: null,
    entryKind,
    kind: 'file',
    label: name,
    path,
    source: { bindingId: 'binding-1', relativePath, spaceId: 'space-1' },
    value: `source:${relativePath}`,
  }
}

function contextDirectory() {
  return { hasMore: false, path: '/work', query: '', status: 'ready' as const, workingDirectory: '/work' }
}

function skillOption(name: string, description: string): ChatPromptContextOption {
  return {
    description,
    kind: 'skill',
    label: name,
    path: null,
    skill: { id: `${name}-id`, name, revision: 'revision-one' },
    value: name,
  }
}

async function mountComposer(options: {
  browserMentions?: BrowserMentionContext
  restoreHistoryInput?: RestoreHistoryInput
  loadContextOptions?: (query: string | null, deepSearch?: boolean, scope?: ChatComposerSessionScope) => Promise<ChatComposerContextOptions>
  selectSource?: ComposerResourcesState['selectSource']
  selectSources?: ComposerResourcesState['selectSources']
  isLinuxWorkspace?: boolean
  rejectedResourceIds?: ReadonlySet<string>
  model?: LocalRuntimeModelOption
  commands?: WorkbenchCommandPort
  keybindings?: Record<string, string[]>
  ownerDocument?: ShallowRef<Document>
} = {}) {
  const deepSearch = shallowRef(false)
  const chineseInputTriggers = shallowRef(false)
  const mentionShortcuts = shallowRef(composerMentionShortcuts(options.keybindings))
  const canSend = shallowRef(true)
  const content = shallowRef(createChatComposerContentFromText(''))
  const draft = shallowRef('')
  const draftId = shallowRef('draft-1')
  const editorKey = shallowRef('editor-1')
  const isSending = shallowRef(false)
  const resources = shallowRef<readonly ComposerResourceView[]>([])
  const selectedEffort = shallowRef<BuddyThinkingLevel | null>(null)
  const selectedServiceTier = shallowRef<BuddyServiceTier | null>(null)
  const sent: string[] = []
  const sentPayloads: ChatComposerSubmitPayload[] = []
  let composer!: ReturnType<typeof useChatComposer>
  const root = document.createElement('div')
  document.body.append(root)
  const component = defineComponent({
    setup() {
      composer = useChatComposer({
        browserMentions: shallowRef(options.browserMentions),
        isLinuxWorkspace: shallowRef(Boolean(options.isLinuxWorkspace)),
        restoreHistoryInput: options.restoreHistoryInput,
        pasteTextAsAttachment: shallowRef(true),
        chineseInputTriggers,
        mentionShortcuts,
        deepSearch,
        canSend,
        composerContent: content,
        draft,
        draftId,
        editorKey,
        resources,
        rejectedResourceIds: () => options.rejectedResourceIds ?? new Set(),
        isRunning: shallowRef(false),
        isSending,
        language: shallowRef('zh-CN'),
        selectedModel: shallowRef(options.model ?? null),
        selectedEffort,
        selectedServiceTier,
        loadContextOptions: options.loadContextOptions ?? (async () => ({ files: [], skills: [] })),
        beginImport: () => [],
        importPastedText: async () => null,
        readResourceText: async () => '',
        selectSource: options.selectSource ?? (async () => null),
        selectSources: options.selectSources ?? (async sources => sources.map(source => testSourceId(source)!)),
        onSend: (payload) => {
          sent.push(payload.content)
          sentPayloads.push(payload)
        },
        onUpdateContent: (text, value) => {
          draft.value = text
          content.value = value
        },
      })
      return () => h(EditorContent, { editor: composer.editor.value })
    },
  })
  const app = createApp(defineComponent({
    setup() {
      if (options.commands)
        useProvideWorkbenchCommands(options.commands)
      return () => h(component)
    },
  }))
  if (options.ownerDocument)
    app.provide(contentWindowScopeKey, { ownerDocument: options.ownerDocument })
  app.mount(root)
  await nextTick()
  await nextTick()
  cleanups.push(() => {
    app.unmount()
    root.remove()
  })
  const editor = composer.editor.value!
  editor.view.setProps({ handleScrollToSelection: () => true })
  function keydown(key: string, init: KeyboardEventInit & { keyCode?: number } = {}) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init })
    if (init.keyCode !== undefined)
      Object.defineProperty(event, 'keyCode', { value: init.keyCode })
    editor.view.dom.dispatchEvent(event)
    return event
  }
  function paste(data: Record<string, string>) {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: (type: string) => data[type] ?? '' } })
    editor.view.dom.dispatchEvent(event)
    return event
  }
  return { root, deepSearch, chineseInputTriggers, mentionShortcuts, canSend, composer, content, draft, draftId, editorKey, isSending, editor, keydown, paste, resources, selectedEffort, selectedServiceTier, sent, sentPayloads }
}

describe('browser mentions', () => {
  const page: DesktopBrowserPageReference = {
    browser: { source: 'chromium', instanceId: 'instance', generation: 2, capabilities: ['read'] },
    title: 'Example account',
    origin: 'https://private.example',
    referenceId: 'document-id',
    tabId: 't111122223333',
  }

  it('discovers only on explicit choice, inserts and undoes one quote, then sends only the frozen target', async () => {
    const other = { ...page, referenceId: 'not-selected', tabId: 't444455556666', title: 'Other tab' }
    const api = { discoverForUser: vi.fn(async () => [page, other]), areReferencesCurrent: vi.fn(async () => true), discardReferences: vi.fn(async () => {}) }
    const flow = await mountComposer({ browserMentions: { conversationId: 'task', preferredSource: 'chromium', api } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('Summarize @')
    flow.composer.setMentionTab('pages')
    expect(flow.composer.suggestions.value.map(row => row.option.value)).toEqual(['chromium', 'builtin', 'firefox'])
    flow.keydown('Tab')
    expect(api.discoverForUser).not.toHaveBeenCalled()
    flow.keydown('Enter')
    await nextTick()
    expect(api.discoverForUser).toHaveBeenCalledWith('chromium', 'task')
    expect(flow.composer.suggestions.value[0]?.option.label).toBe(page.title)
    flow.editor.commands.insertContent('account')
    expect(flow.composer.suggestions.value[0]?.option.label).toBe(page.title)
    flow.keydown('Enter')
    expect(flow.composer.resourceQuotes.value).toHaveLength(1)
    expect(flow.draft.value).toBe('Summarize')
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getText()).toBe('Summarize @account')
    expect(flow.composer.resourceQuotes.value).toHaveLength(0)
    expect(flow.editor.commands.redo()).toBe(true)
    flow.composer.submit()
    await nextTick()
    expect(api.areReferencesCurrent).toHaveBeenCalledWith('task', ['document-id'])
    expect(api.discardReferences.mock.calls).toEqual([['task', ['not-selected']]])
    expect(api.discoverForUser).toHaveBeenCalledTimes(1)
    expect(flow.sent).toEqual(['Summarize'])
    const { prompt } = projectBuddyUserContent(flow.sentPayloads[0]!.userContent!, () => {
      throw new Error('No attachment')
    }, () => '')
    expect(prompt).toContain('"referenceId":"document-id"')
    expect(prompt).toContain('"tabId":"t111122223333"')
    expect(prompt).not.toMatch(/Example account|private\.example/)
  })

  it('never guesses among indistinguishable labels or retries after a declined prompt', async () => {
    const other = { ...page, referenceId: 'same-label', tabId: 't444455556666' }
    const discoverForUser = vi.fn<BrowserMentionContext['api']['discoverForUser']>().mockResolvedValueOnce('denied').mockResolvedValueOnce([page, other])
    const api = { discoverForUser, areReferencesCurrent: async () => true, discardReferences: vi.fn(async () => {}) }
    const flow = await mountComposer({ browserMentions: { conversationId: 'task', preferredSource: 'chromium', api } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('Read @')
    flow.composer.setMentionTab('pages')
    flow.keydown('Enter')
    await nextTick()
    expect(flow.composer.browserNotice.value).toContain('未授权')
    expect(discoverForUser).toHaveBeenCalledTimes(1)
    flow.keydown('Enter')
    await nextTick()
    flow.keydown('Enter')
    expect(flow.composer.browserNotice.value).toContain('无法区分')
    expect(flow.composer.resourceQuotes.value).toHaveLength(0)
    expect(api.discardReferences.mock.calls).toEqual([['task', ['document-id', 'same-label']]])
    expect(flow.sent).toEqual([])
  })

  it('keeps the draft on browser failure or expiry and never searches for a substitute', async () => {
    const api = { discoverForUser: vi.fn(async () => [page]).mockRejectedValueOnce(new Error('private details')), areReferencesCurrent: vi.fn(async () => false), discardReferences: vi.fn(async () => {}) }
    const flow = await mountComposer({ browserMentions: { conversationId: 'task', preferredSource: 'chromium', api } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('Read @')
    flow.composer.setMentionTab('pages')
    flow.keydown('Enter')
    await nextTick()
    expect(flow.composer.browserNotice.value).toContain('重新选择')
    expect(flow.composer.resourceQuotes.value).toHaveLength(0)
    flow.keydown('Enter')
    await nextTick()
    flow.keydown('Enter')
    flow.composer.submit()
    await nextTick()
    expect(flow.composer.pasteIssueMessage.value).toContain('重新选择')
    expect(flow.sent).toEqual([])
    expect(flow.composer.resourceQuotes.value).toHaveLength(1)
    expect(api.discoverForUser).toHaveBeenCalledTimes(2)
    flow.composer.removeResourceQuote(flow.composer.resourceQuotes.value[0]!.id)
    expect(api.discardReferences.mock.calls).toEqual([['task', ['document-id']]])
    flow.composer.submit()
    expect(flow.sent).toEqual(['Read'])
  })

  it('discards a late native selection on draft changes without exposing any of its pages', async () => {
    const result = deferred<DesktopBrowserPageReference[]>()
    const api = { discoverForUser: () => result.promise, areReferencesCurrent: async () => true, discardReferences: vi.fn(async () => {}) }
    const flow = await mountComposer({ browserMentions: { conversationId: 'task', preferredSource: 'chromium', api } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('Read @')
    flow.composer.setMentionTab('pages')
    flow.keydown('Enter')
    expect(flow.composer.isLoadingContext.value).toBe(true)
    flow.draftId.value = 'another-draft'
    await nextTick()
    result.resolve([page])
    await nextTick()
    expect(api.discardReferences.mock.calls).toEqual([['task', ['document-id']]])
    expect(flow.composer.resourceQuotes.value).toHaveLength(0)
    expect(flow.composer.suggestions.value).toEqual([])
    expect(flow.sent).toEqual([])
  })

  it('does not use the previous draft’s page after a native dialog or a late validation', async () => {
    const result = deferred<DesktopBrowserPageReference[]>()
    const check = deferred<boolean>()
    const api = { discoverForUser: () => result.promise, areReferencesCurrent: () => check.promise, discardReferences: async () => {} }
    const flow = await mountComposer({ browserMentions: { conversationId: 'task', preferredSource: 'chromium', api } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('Read @')
    flow.composer.setMentionTab('pages')
    flow.keydown('Enter')
    flow.editor.view.dom.blur()
    flow.editor.view.dom.focus()
    expect(flow.composer.mentionTab.value).toBe('pages')
    result.resolve([page])
    await nextTick()
    flow.keydown('Enter')
    flow.composer.submit()
    flow.draftId.value = 'draft-2'
    check.resolve(true)
    await nextTick()
    expect(flow.sent).toEqual([])
    expect(flow.composer.suggestions.value).toEqual([])
  })
})

describe('chat composer editing', () => {
  it('reattaches the document-bound editor and submits the same draft from a second document', async () => {
    const iframe = document.createElement('iframe')
    document.body.append(iframe)
    const child = iframe.contentDocument!
    const ownerDocument = shallowRef(document)
    const flow = await mountComposer({ ownerDocument })
    flow.editor.commands.insertContent('before')
    ownerDocument.value = child
    child.body.append(flow.root)
    await nextTick()
    expect(flow.editor.view.root).toBe(child)
    flow.editor.commands.insertContent(' after')
    flow.keydown('Enter')
    expect(flow.sent).toEqual(['before after'])
    expect(flow.draft.value).toBe('before after')
    ownerDocument.value = document
    document.body.append(flow.root)
    await nextTick()
    expect(flow.editor.view.root).toBe(document)
    expect(flow.editor.getText()).toBe('before after')
    iframe.remove()
  })

  it.each(['unavailable', 'draft-switch'] as const)('does not lose the readable paste or attach it to a different draft: %s', async (mode) => {
    const waiting = deferred<null>()
    const flow = await mountComposer({ restoreHistoryInput: () => waiting.promise })
    const clipboard: Record<string, string> = {}
    await writeChatUserClipboard({
      id: 'source',
      role: 'user',
      conversationId: 'task',
      branchId: 'branch',
      createdAt: '2026-01-01T00:00:00Z',
      runId: null,
      attachments: [],
      content: { resourceSnapshots: [], userContent: { version: 1, panelResourceIds: [], body: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(1700) }, { type: 'session_ref', sessionId: 'session' }] }], sessionReferences: [{ id: 'session', title: 'Source task' }] } },
    }, 'branch', 'zh-CN', async (text, html) => {
      clipboard['text/plain'] = text
      clipboard['text/html'] = html!
    })
    flow.editor.commands.insertContent('before')
    expect(flow.paste(clipboard).defaultPrevented).toBe(true)
    expect(flow.composer.canSubmit.value).toBe(false)
    flow.keydown('Enter')
    expect(flow.sent).toHaveLength(0)
    if (mode === 'draft-switch')
      flow.draftId.value = 'another'
    waiting.resolve(null)
    if (mode === 'unavailable') {
      await vi.waitFor(() => expect(flow.editor.getText()).toBe(`before${clipboard['text/plain']}`))
      expect(flow.composer.pasteIssueMessage.value).toContain('已粘贴为文本')
      expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
      flow.editor.commands.undo()
      expect(flow.editor.getText()).toBe('before')
    }
    else {
      await nextTick()
      expect(flow.editor.getText()).not.toContain('Source task')
    }
  })
  it.each([
    { name: 'browser address with an HTML title', text: 'https://example.com/docs', html: '<a href="https://example.com/docs">Documentation</a>' },
    { name: 'URL query and fragment', text: 'https://example.com/search?q=a%20b&lang=zh#result', html: '<a href="https://example.com/search?q=a%20b&amp;lang=zh#result">Search results</a>' },
    { name: 'literal HTML source', text: '<div>中文 &amp; <b>literal</b></div>', html: '<div>中文 &amp; <b>literal</b></div>' },
    { name: 'plain-text code with blank lines and indentation', text: '  first\r\n\r\n\t<div>literal</div>\r\n  last  \r\n', html: '' },
    { name: 'formatted code with blank lines and indentation', text: '  first\r\n\r\n\t<div>literal</div>\r  last  \n', html: '<pre>different formatted text</pre>' },
    { name: 'whitespace-only text', text: ' \t\n\n  ', html: '<p>unwanted HTML text</p>' },
  ])('pastes $name as literal text and sends the same content', async ({ text, html }) => {
    const flow = await mountComposer()
    flow.editor.commands.insertContent('before replace after')
    flow.editor.commands.setTextSelection({ from: 8, to: 15 })
    expect(flow.paste({ 'text/plain': text, 'text/html': html }).defaultPrevented).toBe(true)
    const expected = `before ${text.replace(/\r\n?|\n/gu, '\n')} after`
    expect(flow.editor.getText()).toBe(expected)
    expect(flow.draft.value).toBe(expected)
    expect(flow.editor.state.selection.empty).toBe(true)
    flow.composer.submit()
    expect(flow.sent).toEqual([expected])
  })

  it('keeps text paste separate from adjacent typing through undo and redo', async () => {
    const flow = await mountComposer()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    flow.editor.commands.insertContent('before ')
    const before = flow.editor.getJSON()
    flow.paste({ 'text/plain': 'https://example.com/docs', 'text/html': '<a href="https://example.com/docs">Documentation</a>' })
    const pasted = flow.editor.getJSON()
    flow.editor.commands.insertContent(' after')
    const typed = flow.editor.getJSON()
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(pasted)
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(before)
    expect(flow.editor.commands.redo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(pasted)
    expect(flow.editor.commands.redo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(typed)
  })

  it('uses plain text for an unrecognized internal clipboard token', async () => {
    const flow = await mountComposer()
    flow.paste({
      'text/plain': 'https://example.com/docs',
      'text/html': '<a href="https://example.com/docs">Documentation</a>',
      [CHAT_COMPOSER_CLIPBOARD_TYPE]: 'unknown-token',
    })
    expect(flow.editor.getText()).toBe('https://example.com/docs')
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
  })

  it('still accepts HTML-only clipboard data and ignores empty clipboard data', async () => {
    const flow = await mountComposer()
    flow.paste({ 'text/html': '<p>HTML-only <strong>content</strong></p>' })
    expect(flow.editor.getText()).toBe('HTML-only content')
    const before = flow.editor.getJSON()
    flow.paste({})
    expect(flow.editor.getJSON()).toEqual(before)
  })

  it('blocks plain-text paste while sending', async () => {
    const flow = await mountComposer()
    flow.editor.commands.insertContent('keep draft')
    flow.isSending.value = true
    await nextTick()
    expect(flow.paste({ 'text/plain': 'https://example.com/docs' }).defaultPrevented).toBe(true)
    expect(flow.editor.getText()).toBe('keep draft')
  })

  it('keeps the focused editor mounted while locking submission and clears sent undo history', async () => {
    const flow = await mountComposer()
    flow.editor.commands.insertContent('sent message')
    flow.editor.view.focus()
    await nextTick()
    const input = flow.editor.view.dom
    flow.isSending.value = true
    await nextTick()
    expect(input.getAttribute('aria-readonly')).toBe('true')
    expect(document.activeElement).toBe(input)
    flow.editor.commands.insertContent('blocked edit')
    expect(flow.editor.getText()).toBe('sent message')

    flow.draft.value = ''
    flow.content.value = createChatComposerContentFromText('')
    flow.editorKey.value = 'editor-2'
    await nextTick()
    flow.isSending.value = false
    await nextTick()
    expect(flow.editor.view.dom).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(flow.editor.getText()).toBe('')
    expect(flow.editor.commands.undo()).toBe(false)
    flow.editor.commands.insertContent('next message')
    expect(flow.editor.getText()).toBe('next message')
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getText()).toBe('')
    expect(flow.draft.value).toBe('')
  })

  it.each(['quote', 'resource'] as const)('pastes copied %s text instead of stale references after sending the same draft', async (kind) => {
    const flow = await mountComposer()
    if (kind === 'quote') {
      flow.composer.addQuote({
        id: 'quote',
        text: 'quoted evidence',
        source: { conversationId: 'conversation', branchId: 'branch', messageId: 'message', role: 'assistant', runId: 'run' },
      })
    }
    else {
      flow.resources.value = [{
        accepted: true,
        canRetry: false,
        resource: { draftId: 'draft-1', resourceId: 'file', kind: 'text', mimeType: 'text/plain', name: 'notes.txt', sizeBytes: 10, state: 'ready', attachmentId: 'attachment', previewUrl: null },
      }]
      insertChatComposerResources(flow.editor, ['file'], 'inline')
    }
    flow.editor.commands.setTextSelection({ from: 1, to: 2 })
    const data = new Map<string, string>()
    const clipboardData = { files: [], getData: (type: string) => data.get(type) ?? '', setData: (type: string, value: string) => data.set(type, value) }
    function clipboardEvent(type: string) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: clipboardData })
      return event
    }
    flow.editor.view.dom.dispatchEvent(clipboardEvent('copy'))
    const readable = data.get('text/plain')!
    expect(readable.length).toBeGreaterThan(0)

    const input = flow.editor.view.dom
    const draftId = flow.draftId.value
    flow.isSending.value = true
    await nextTick()
    flow.draft.value = ''
    flow.content.value = createChatComposerContentFromText('')
    flow.editorKey.value = 'after-send'
    await nextTick()
    flow.isSending.value = false
    await nextTick()

    flow.editor.view.dom.dispatchEvent(clipboardEvent('paste'))
    expect(flow.editor.view.dom).toBe(input)
    expect(flow.draftId.value).toBe(draftId)
    expect(flow.editor.getText()).toBe(readable)
    expect(flow.draft.value).toBe(readable)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).quotes).toBeUndefined()
  })

  it('pastes a host-copied snapshot into the current task without changing another draft or leaking its locator into the prompt', async () => {
    const first = await mountComposer()
    first.editor.commands.insertContent('First task draft')
    const quote = { id: crypto.randomUUID(), text: 'Selected paragraph', source: { kind: 'view' as const, title: 'Report.pdf', provider: 'extension:tests.office', target: { extensionId: 'tests.office', viewId: crypto.randomUUID(), viewType: 'tests.office.editor', source: null } }, locator: { version: 1, data: { documentId: 'opaque-private-document', page: 2 } } }
    const copying = deferred<void>()
    let copied = { text: '', html: '' }
    const pending = copyReferenceClipboard(quote, async (text, html) => {
      copied = { text, html: html! }
      await copying.promise
    })
    const current = await mountComposer()
    current.draftId.value = 'draft-2'
    current.editor.commands.insertContent('Second task draft ')
    copying.resolve()
    await pending
    function paste() {
      const event = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: { getData: (format: string) => format === 'text/html' ? copied.html : copied.text } })
      current.editor.view.dom.dispatchEvent(event)
      return event
    }
    expect(paste().defaultPrevented).toBe(true)
    expect(first.editor.getText()).toBe('First task draft')
    expect(current.editor.getText()).toContain('Second task draft')
    const content = chatComposerDocumentToUserContent(current.editor.getJSON())
    expect(content.resourceQuotes).toEqual([quote])
    expect(content.body.flatMap(paragraph => paragraph.content).filter(node => node.type === 'quote_ref')).toEqual([{ type: 'quote_ref', quoteKind: 'resource', quoteId: quote.id }])
    const prompt = resourceQuoteText(content.resourceQuotes)
    expect(prompt).toContain('Selected paragraph')
    expect(prompt).not.toContain('opaque-private-document')
    expect(prompt).not.toContain(quote.id)
    expect(paste().defaultPrevented).toBe(true)
    expect(chatComposerDocumentToUserContent(current.editor.getJSON()).resourceQuotes).toHaveLength(1)
    expect(first.sentPayloads).toEqual([])
    expect(current.sentPayloads).toEqual([])
  })

  it('keeps pasted references separate from adjacent typing through undo and redo', async () => {
    const flow = await mountComposer()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    flow.editor.commands.insertContent('Before ')
    const before = flow.editor.getJSON()
    const quote = { id: crypto.randomUUID(), text: 'Selected paragraph', source: { kind: 'view' as const, title: 'Report', provider: 'extension:tests.office', target: null } }
    let clipboard = { text: '', html: '' }
    await copyReferenceClipboard(quote, async (text, html) => {
      clipboard = { text, html: html! }
    })
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: (format: string) => format === 'text/html' ? clipboard.html : clipboard.text } })
    flow.editor.view.dom.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    const pasted = flow.editor.getJSON()
    expect(chatComposerDocumentToUserContent(pasted).resourceQuotes).toEqual([quote])
    flow.editor.commands.insertContent(' after')
    const typed = flow.editor.getJSON()

    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(pasted)
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(before)
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).resourceQuotes ?? []).toEqual([])
    expect(flow.editor.commands.redo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(pasted)
    expect(flow.editor.commands.redo()).toBe(true)
    expect(flow.editor.getJSON()).toEqual(typed)
  })

  it('consumes an over-limit reference paste and shows the existing quota message without inserting plain text', async () => {
    const flow = await mountComposer()
    const quotes = Array.from({ length: 16 }, (_, index) => ({ id: crypto.randomUUID(), text: `Snapshot ${index}`, source: { kind: 'view' as const, title: 'Report', provider: 'extension:tests.office', target: null } }))
    replaceChatComposerDocument(flow.editor, { version: 1, body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep draft' }] }], panelResourceIds: [], resourceQuotes: quotes })
    const before = flow.editor.getJSON()
    let clipboard = { text: '', html: '' }
    await copyReferenceClipboard({ ...quotes[0]!, id: crypto.randomUUID(), text: 'Must not degrade to plain text' }, async (text, html) => {
      clipboard = { text, html: html! }
    })
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { getData: (format: string) => format === 'text/html' ? clipboard.html : clipboard.text } })
    flow.editor.view.dom.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(flow.editor.getJSON()).toEqual(before)
    expect(flow.composer.pasteIssueMessage.value).toContain('每条消息最多 16 条引用')
    flow.draftId.value = 'another-draft'
    expect(flow.composer.pasteIssueMessage.value).toBeNull()
  })

  it('keeps two plugin skills with the same invocation bound to their selected sources', async () => {
    const skills = ['publisher-one.tables', 'publisher-two.tables'].map(id => ({
      ...skillOption('tables:review', `${id} instructions`),
      skill: { id, name: 'tables:review', revision: `revision-${id}` },
      skillScope: 'global' as const,
      skillPlugin: { extensionId: id, extensionName: 'Tables' },
    }))
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [], skills }) })
    for (const skill of skills) {
      flow.editor.commands.insertContent('$tables:review')
      flow.composer.activeTrigger.value = { kind: 'skill', query: 'tables:review' }
      await flow.composer.loadContextOptions(null)
      expect(flow.composer.suggestions.value.map(({ option }) => 'skill' in option ? option.skill?.id : undefined)).toEqual(skills.map(option => option.skill.id))
      flow.composer.selectSuggestion(skill)
    }
    flow.composer.submit()
    const directives = flow.sentPayloads[0]?.userContent?.body.flatMap(paragraph => paragraph.content.filter(node => node.type === 'prompt_directive'))
    expect(directives).toEqual(skills.map(option => ({ type: 'prompt_directive', directive: 'skill', value: 'tables:review', skill: option.skill })))
  })

  it('opens slash command suggestions with the Chinese ideographic comma and replaces the trigger on selection', async () => {
    const flow = await mountComposer()
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('、rev')
    expect(flow.composer.activeTrigger.value).toBeNull()
    flow.chineseInputTriggers.value = true

    await expect.poll(() => flow.composer.activeTrigger.value).toEqual({ kind: 'slash', query: 'rev' })
    const review = flow.composer.suggestions.value.find(({ option }) => option.value === '/review')?.option
    expect(review).toBeDefined()
    flow.composer.selectSuggestion(review)

    const content = chatComposerDocumentToUserContent(flow.editor.getJSON())
    expect(content.body[0]?.content[0]).toMatchObject({ type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: '/review' })
    expect(JSON.stringify(content)).not.toContain('、')
  })

  it('opens skill suggestions with the fullwidth yuan sign and replaces the trigger on selection', async () => {
    const skill = skillOption('writer', 'writes prose')
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [], skills: [skill] }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('￥wri')
    flow.chineseInputTriggers.value = true
    await expect.poll(() => flow.composer.activeTrigger.value).toEqual({ kind: 'skill', query: 'wri' })
    flow.chineseInputTriggers.value = false
    await expect.poll(() => flow.composer.activeTrigger.value).toBeNull()
    expect(flow.editor.getText()).toBe('￥wri')
    flow.chineseInputTriggers.value = true

    await expect.poll(() => flow.composer.activeTrigger.value).toEqual({ kind: 'skill', query: 'wri' })
    const writer = flow.composer.suggestions.value.find(({ option }) => option.value === 'writer')?.option
    expect(writer).toBeDefined()
    flow.composer.selectSuggestion(writer)

    const content = chatComposerDocumentToUserContent(flow.editor.getJSON())
    expect(content.body[0]?.content[0]).toMatchObject({ type: 'prompt_directive', directive: 'skill', value: 'writer' })
    expect(JSON.stringify(content)).not.toContain('￥')
  })

  it('selects same-name actors by keyboard and sends stable inline references without attachments', async () => {
    const actors: ChatPromptContextOption[] = ['actor-one', 'actor-two'].map(actorId => ({
      actorReference: { type: 'actor_ref', actorId, name: '星野' },
      category: 'actors',
      kind: 'actorReference',
      label: '星野',
      description: null,
      path: null,
      value: actorId,
    }))
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [], skills: [], actors }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('请 @星')
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    flow.keydown('ArrowDown')
    flow.keydown('Enter')
    flow.editor.commands.insertContent('检查结果')
    expect(flow.editor.getText()).toBe('请 @星野 检查结果')
    expect(flow.composer.activeTrigger.value).toBeNull()
    expect(flow.sentPayloads).toEqual([])
    flow.keydown('Enter')
    expect(flow.sentPayloads[0]?.userContent).toEqual({
      version: 1,
      body: [{ type: 'paragraph', content: [
        { type: 'text', text: '请 ' },
        actors[1]!.actorReference,
        { type: 'text', text: ' 检查结果' },
      ] }],
      panelResourceIds: [],
    })
  })

  it('inserts an external actor mention without replacing selected draft text and restores it through undo', async () => {
    const flow = await mountComposer()
    const reference = { type: 'actor_ref' as const, actorId: 'actor-two', name: '星野' }
    flow.editor.commands.insertContent('before after')
    flow.editor.commands.setTextSelection({ from: 1, to: 8 })
    expect(flow.composer.mentionActor(reference)).toBe(true)
    expect(flow.editor.getText()).toBe('before @星野 after')
    expect(flow.editor.state.selection.empty).toBe(true)
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).body[0]?.content).toEqual([
      { type: 'text', text: 'before ' },
      reference,
      { type: 'text', text: ' after' },
    ])
    expect(flow.sentPayloads).toEqual([])
    flow.editor.commands.undo()
    expect(flow.editor.getText()).toBe('before after')
    flow.editor.commands.redo()
    flow.editor.commands.insertContent('check ')
    expect(flow.editor.getText()).toBe('before @星野 check after')
    flow.isSending.value = true
    expect(flow.composer.mentionActor(reference)).toBe(false)
    expect(flow.editor.getText()).toBe('before @星野 check after')
  })

  it('keeps a referenced session unsendable until the body contains non-whitespace text', async () => {
    const flow = await mountComposer()
    insertChatComposerSessionReferences(flow.editor, [{ id: 'session-1', title: 'History' }])
    await nextTick()

    expect(flow.composer.canSubmit.value).toBe(false)
    flow.editor.commands.insertContent('   ')
    await nextTick()
    expect(flow.composer.canSubmit.value).toBe(false)
    flow.composer.submit()
    expect(flow.sentPayloads).toEqual([])

    flow.editor.commands.insertContent('question')
    await nextTick()
    expect(flow.composer.canSubmit.value).toBe(true)
    flow.composer.submit()
    expect(flow.sentPayloads).toHaveLength(1)
  })

  it('submits a run action with its arguments from suggestions', async () => {
    const flow = await mountComposer()
    const prefix = '/com'
    flow.editor.commands.setContent(createChatComposerContentFromText(`${prefix} preserve decisions`))
    flow.editor.commands.setTextSelection(prefix.length + 1)
    flow.composer.activeTrigger.value = { kind: 'slash', query: 'com' }
    flow.composer.selectSuggestion({ kind: 'slashCommand', value: '/compact', label: '/compact', description: null, path: null })
    expect(flow.sentPayloads[0]?.userContent?.body[0]?.content[0]).toEqual({
      type: 'prompt_directive',
      directive: 'slash_command',
      commandMode: 'action',
      value: '/compact',
    })
    expect(flow.sent).toEqual(['/compact  preserve decisions'])
  })

  it.each(['/status', '/new'])('keeps an unavailable %s action in the draft and out of the model path', async (command) => {
    const flow = await mountComposer()
    flow.editor.commands.setContent(createChatComposerContentFromText(`${command} keep this text`))
    flow.composer.submit()
    expect(flow.editor.getText()).toBe(`${command} keep this text`)
    expect(flow.sent).toEqual([])
  })

  it('preserves structured input when a review command is selected and submitted', async () => {
    const flow = await mountComposer()
    const prefix = '/rev'
    const skill = { id: 'writer-id', name: 'writer', revision: 'revision-one' }
    const quote = { id: 'quote', text: 'quoted evidence', source: { conversationId: 'conversation', branchId: 'branch', messageId: 'message', role: 'assistant', runId: 'run' } }
    flow.resources.value = ['inline', 'panel'].map(resourceId => ({ accepted: true, canRetry: false, resource: { draftId: 'draft-1', resourceId, kind: 'text', mimeType: 'text/plain', name: `${resourceId}.txt`, sizeBytes: 10, state: 'ready', attachmentId: resourceId, previewUrl: null } }))
    replaceChatComposerDocument(flow.editor, chatComposerDocumentToUserContent({ type: 'doc', attrs: { panelResourceIds: ['panel'], quotes: [quote] }, content: [{ type: 'paragraph', content: [
      { type: 'text', text: `${prefix} inspect <Policy> & keep notes ` },
      { type: 'chatResourceReference', attrs: { resourceId: 'inline' } },
      { type: 'chatPromptDirective', attrs: { directive: 'skill', value: 'writer', skill } },
    ] }] }))
    flow.editor.commands.setTextSelection(prefix.length + 1)
    flow.composer.activeTrigger.value = { kind: 'slash', query: 'rev' }
    flow.composer.selectSuggestion({ kind: 'slashCommand', value: '/review', label: '/review', description: null, path: null })
    expect(flow.sent).toEqual([])
    flow.composer.submit()
    const content = flow.sentPayloads[0]?.userContent
    expect(flow.sentPayloads).toHaveLength(1)
    expect(flow.sent[0]).toContain('inspect <Policy> & keep notes')
    expect(content?.body[0]?.content).toEqual([
      { type: 'prompt_directive', directive: 'slash_command', commandMode: 'prompt', value: '/review' },
      { type: 'text', text: '  inspect <Policy> & keep notes ' },
      { type: 'resource_ref', resourceId: 'inline' },
      { type: 'prompt_directive', directive: 'skill', value: 'writer', skill },
    ])
    expect(content?.panelResourceIds).toEqual(['panel'])
    expect(content?.quotes).toEqual([quote])
  })

  it('uses working-directory-relative navigation, keeps external paths absolute and retains deep search between mentions', async () => {
    const queries: Array<{ query: string | null, deep: boolean | undefined }> = []
    const folder = { ...fileOption('apps'), path: '/work/apps', entryKind: 'directory' as const }
    const flow = await mountComposer({ loadContextOptions: async (query, deep) => {
      queries.push({ query, deep })
      return { files: [folder], skills: [], directory: { workingDirectory: '/work', path: query?.startsWith('apps/') ? '/work/apps' : '/work', status: 'ready', hasMore: false } }
    } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@ap')
    await nextTick()
    flow.deepSearch.value = true
    await nextTick()
    expect(queries).toEqual([{ query: 'ap', deep: false }, { query: 'ap', deep: true }])
    flow.keydown('Tab')
    await nextTick()
    expect(flow.editor.getText()).toBe('@apps/')
    expect(flow.deepSearch.value).toBe(true)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    flow.keydown('ArrowLeft', { altKey: true })
    await nextTick()
    expect(flow.editor.getText()).toBe('@')
    flow.composer.navigateDirectory('/downloads/media folder')
    await nextTick()
    expect(flow.editor.getText()).toBe('@"/downloads/media folder/')
    flow.keydown('Escape')
    expect(flow.deepSearch.value).toBe(true)
    flow.editor.commands.insertContent('" @')
    await nextTick()
    expect(queries.at(-1)).toEqual({ query: '', deep: true })
    expect(flow.sent).toEqual([])
  })

  it.each(['/work', undefined])('returns through visited external folders without querying a parent outside the grant (workspace: %s)', async (workingDirectory) => {
    const queries: string[] = []
    const flow = await mountComposer({ loadContextOptions: async (query) => {
      queries.push(query ?? '')
      const path = query ? query.slice(0, -1) : workingDirectory
      return { files: [], skills: [], directory: path ? { workingDirectory, path, status: 'ready', hasMore: false } : undefined }
    } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await nextTick()
    flow.composer.navigateDirectory('/other/grant')
    await nextTick()
    flow.composer.navigateDirectory('/other/grant/src')
    await nextTick()
    flow.keydown('ArrowLeft', { altKey: true })
    await nextTick()
    expect(flow.editor.getText()).toBe('@/other/grant/')
    flow.composer.navigateDirectory()
    await nextTick()
    expect(flow.editor.getText()).toBe('@')
    expect(queries).toEqual(['', '/other/grant/', '/other/grant/src/', '/other/grant/', ''])
  })

  it('does not accept a late deep-search response after switching back to direct browsing', async () => {
    const deep = deferred<ChatComposerContextOptions>()
    const flow = await mountComposer({ loadContextOptions: (_query, recursive) => recursive ? deep.promise : Promise.resolve({ files: [fileOption('direct')], skills: [] }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@d')
    await nextTick()
    flow.deepSearch.value = true
    flow.deepSearch.value = false
    await nextTick()
    deep.resolve({ files: [fileOption('nested')], skills: [] })
    await nextTick()
    expect(flow.composer.suggestions.value.map(item => item.option.label)).toEqual(['direct'])
  })

  it('keeps the highlighted result during discovery and rejects a late refresh after editing', async () => {
    const next = deferred<ChatComposerContextOptions>()
    const waiting = deferred<void>()
    const flow = await mountComposer({ loadContextOptions: async query => query === 'doc'
      ? {
          files: [fileOption('doc1'), fileOption('doc2')],
          skills: [],
          refreshDirectory: async () => ({
            files: [fileOption('doc0'), fileOption('doc1'), fileOption('doc2')],
            skills: [],
            refreshDirectory: () => {
              waiting.resolve()
              return next.promise
            },
          }),
        }
      : { files: [fileOption('docs')], skills: [] } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@doc')
    await nextTick()
    flow.keydown('ArrowDown')
    flow.keydown('Enter', { ctrlKey: true, code: 'Enter' })
    await waiting.promise
    expect(flow.composer.activeSuggestionIndex.value).toBe(2)
    flow.keydown('ArrowUp', { shiftKey: true })
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:doc1:doc1', 'file:doc2:doc2'])
    flow.editor.commands.insertContent('s')
    expect(flow.composer.selectedMentions.value.size).toBe(2)
    await nextTick()
    next.resolve({ files: [fileOption('doc3')], skills: [] })
    await nextTick()
    expect(flow.composer.suggestions.value.map(item => item.option.label)).toEqual(['docs'])
  })

  it('shares clipboard image labels across @ candidates, repeated references and removal', async () => {
    const flow = await mountComposer()
    const resource = { draftId: 'draft-1', kind: 'image' as const, mimeType: 'image/png', name: 'image.png', nameSource: 'clipboard' as const, previewUrl: null, sizeBytes: 10, state: 'ready' as const }
    flow.resources.value = ['second', 'first'].map(resourceId => ({ accepted: true, canRetry: false, resource: { ...resource, attachmentId: resourceId, resourceId } }))
    insertChatComposerResources(flow.editor, ['first', 'second'], 'both')
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    const candidates = () => flow.composer.suggestions.value.map(({ option }) => [option.value, option.label])
    const inlineLabels = () => [...flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]')].map(element => element.textContent)
    await expect.poll(candidates).toEqual([['first', '[Image #1]'], ['second', '[Image #2]']])
    expect(inlineLabels()).toEqual(['[Image #1]', '[Image #2]'])
    flow.keydown('ArrowDown')
    flow.keydown('Enter')
    await expect.poll(inlineLabels).toEqual(['[Image #1]', '[Image #2]', '[Image #2]'])
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['first', 'second'])

    flow.editor.commands.insertContent('@image.png')
    await expect.poll(candidates).toEqual([['first', '[Image #1]'], ['second', '[Image #2]']])
    flow.keydown('Escape')
    flow.composer.removeResource('first')
    await expect.poll(inlineLabels).toEqual(['[Image #1]', '[Image #1]'])
    flow.editor.commands.insertContent(' @#1')
    await expect.poll(candidates).toEqual([['second', '[Image #1]']])
    expect(flow.composer.materials.value.flatMap(entry => entry.kind === 'resource' ? [entry.imageLabel] : [])).toEqual(['[Image #1]'])
    expect(flow.sent).toEqual([])
  })

  it('reuses a current input through @ without reimporting, and excludes removed or other-draft resources', async () => {
    const flow = await mountComposer({ selectSource: async () => {
      throw new Error('Current inputs must reuse their existing resource')
    } })
    const resource = { attachmentId: 'image-copy', draftId: 'draft-1', kind: 'image' as const, mimeType: 'image/png', name: 'current.png', previewUrl: null, resourceId: 'current', sizeBytes: 10, state: 'ready' as const }
    flow.resources.value = [resource, { ...resource, resourceId: 'removed', name: 'removed.png' }, { ...resource, draftId: 'draft-other', resourceId: 'other', name: 'other.png' }].map(resource => ({ accepted: true, canRetry: false, resource }))
    insertChatComposerResources(flow.editor, ['current'], 'panel')
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@current')
    await expect.poll(() => flow.composer.suggestions.value.map(item => item.option.label)).toEqual(['current.png'])
    flow.keydown('Enter')
    await expect.poll(() => flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]').length).toBe(1)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['current'])
    flow.composer.removeResource('current')
    flow.editor.commands.insertContent('@')
    await expect.poll(() => flow.composer.suggestions.value).toEqual([])
    expect(flow.sent).toEqual([])
  })

  it('enters a directory with Tab, synchronizes a quoted path and selects a child with arrows and Enter', async () => {
    const folder = { ...fileOption('media folder'), path: '/workspace/media folder', entryKind: 'directory' as const }
    const children = Array.from({ length: 12 }, (_, index) => ({ ...fileOption(`file-${index}.txt`), path: `/workspace/media folder/file-${index}.txt` }))
    const queries: (string | null)[] = []
    const selections: BuddyComposerSource[] = []
    const flow = await mountComposer({ loadContextOptions: async (query) => {
      queries.push(query)
      return { files: query === '' ? [folder] : children, skills: [] }
    }, selectSource: async (source) => {
      selections.push(source)
      return 'chosen'
    } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await nextTick()
    expect(flow.keydown('Tab').defaultPrevented).toBe(true)
    await nextTick()
    expect(flow.editor.getText()).toBe('@"/workspace/media folder/')
    expect(queries).toContain('/workspace/media folder/')
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    for (let index = 0; index < 10; index++)
      flow.keydown('ArrowDown')
    flow.keydown('ArrowUp')
    flow.keydown('Enter')
    await nextTick()
    expect(selections).toEqual([children[9]!.source])
    await expect.poll(() => getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['chosen'])
    expect(flow.sent).toEqual([])
  })

  it('selects a directory itself on Enter and does not pick stale results during a new query', async () => {
    const pending = deferred<ChatComposerContextOptions>()
    const folder = { ...fileOption('folder'), path: '/workspace/folder', entryKind: 'directory' as const }
    const selections: BuddyComposerSource[] = []
    const flow = await mountComposer({ loadContextOptions: query => query === '' ? Promise.resolve({ files: [folder], skills: [] }) : pending.promise, selectSource: async (source) => {
      selections.push(source)
      return 'folder-resource'
    } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await nextTick()
    flow.editor.commands.insertContent('new')
    flow.keydown('Enter')
    expect(selections).toEqual([])
    expect(flow.sent).toEqual([])
    pending.resolve({ files: [folder], skills: [] })
    await nextTick()
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(1)
    flow.keydown('Enter')
    await nextTick()
    await expect.poll(() => getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['folder-resource'])
    expect(flow.sent).toEqual([])
  })

  it('shares display order and commits a cross-tab selection with session metadata as one undoable edit', async () => {
    const actor: ChatPromptContextOption = { category: 'actors', kind: 'actorReference', label: 'Scout', value: 'scout', description: null, path: null, actorReference: { type: 'actor_ref', actorId: 'scout', name: 'Scout' } }
    const group: ChatPromptContextOption = { category: 'sessions', kind: 'sessionGroup', label: 'Work', value: 'group', description: null, path: null, sessionScope: { spaceId: 'work', title: 'Work' } }
    const session: ChatPromptContextOption = { category: 'sessions', kind: 'sessionReference', label: 'Notes', value: 'notes', description: null, path: null, sessionReference: { id: 'notes', title: 'Notes' } }
    const flow = await mountComposer({
      loadContextOptions: async (_query, _deep, scope) => ({
        actors: [actor],
        files: [{ ...fileOption('b.ts'), category: 'external' }, { ...fileOption('a.ts'), category: 'space' }],
        sessions: scope ? [session] : [group],
        skills: [],
      }),
      selectSource: async source => testSourceId(source),
    })
    flow.editor.view.dom.focus()
    flow.composer.addQuote({ id: 'quote', text: 'quoted evidence', source: { conversationId: 'conversation', branchId: 'branch', messageId: 'message', role: 'assistant', runId: 'run' } })
    flow.editor.commands.insertContent('read @')
    const before = chatComposerDocumentToUserContent(flow.editor.getJSON())
    await expect.poll(() => flow.composer.suggestions.value.map(row => row.option.kind)).toEqual(['actorReference', 'quoteReference', 'file', 'file', 'sessionGroup'])
    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('ArrowDown', { shiftKey: true })
    expect([...flow.composer.selectedMentions.value.values()].map(item => item.kind)).toEqual(['actorReference', 'quoteReference', 'file'])
    flow.composer.setMentionTab('sessions')
    await nextTick()
    flow.keydown('Tab')
    await nextTick()
    flow.keydown('Enter', { ctrlKey: true, code: 'Enter' })
    expect(flow.composer.selectedMentions.value.size).toBe(4)
    flow.keydown('ArrowLeft', { altKey: true })
    await nextTick()
    flow.keydown('Enter')
    await expect.poll(() => getChatComposerResourceIds(flow.content.value)).toEqual(['res-a'])
    const result = chatComposerDocumentToUserContent(flow.content.value)
    expect(result.body[0]?.content).toEqual([
      { type: 'quote_ref', quoteKind: 'message', quoteId: 'quote' },
      { type: 'text', text: 'read ' },
      actor.actorReference,
      { type: 'quote_ref', quoteKind: 'message', quoteId: 'quote' },
      { type: 'resource_ref', resourceId: 'res-a' },
      { type: 'session_ref', sessionId: 'notes' },
      { type: 'text', text: ' ' },
    ])
    expect(result.sessionReferences).toEqual([session.sessionReference])
    flow.editor.commands.undo()
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON())).toEqual(before)
    expect(flow.sent).toEqual([])
  })

  it('keeps an oversized selection editable instead of inserting a truncated set of sessions', async () => {
    const sessions = Array.from({ length: 17 }, (_, index): ChatPromptContextOption => ({
      kind: 'sessionReference',
      category: 'sessions',
      label: 'Report',
      path: null,
      description: null,
      value: `task-${index}`,
      sessionReference: { id: `task-${index}`, title: 'Report' },
    }))
    const scope = { spaceId: null, title: 'Work' }
    const group: ChatPromptContextOption = { category: 'sessions', kind: 'sessionGroup', label: scope.title, value: 'group', description: null, path: null, sessionScope: scope }
    const flow = await mountComposer({ loadContextOptions: async (_query, _deep, current) => ({ files: [], skills: [], sessions: current ? sessions : [group] }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    flow.composer.setMentionTab('sessions')
    await nextTick()
    flow.keydown('Tab')
    await nextTick()
    flow.composer.toggleMentionSelection(sessions[0]!)
    flow.composer.toggleMentionSelection(sessions[16]!, true)
    flow.keydown('Enter')
    await nextTick()
    expect(flow.composer.sessionLimitReached.value).toBe(true)
    expect(flow.editor.getText()).toBe('@')
    expect(flow.composer.selectedMentions.value.size).toBe(17)
    expect(flow.composer.sessionScope.value).toEqual(scope)
    expect(flow.composer.activeSuggestionIndex.value).toBe(16)
    flow.keydown('ArrowUp', { shiftKey: true })
    expect(flow.composer.sessionLimitReached.value).toBe(false)
    expect(flow.composer.selectedMentions.value.size).toBe(16)
    flow.keydown('Enter')
    await expect.poll(() => flow.composer.sessionReferences.value.length).toBe(16)
    flow.editor.commands.insertContent('@')
    flow.composer.selectSuggestion(sessions[16])
    expect(flow.composer.sessionLimitReached.value).toBe(true)
    expect(flow.composer.activeTrigger.value?.kind).toBe('mention')
    flow.keydown('Escape')
    expect(flow.composer.sessionLimitReached.value).toBe(false)
    expect(flow.sent).toEqual([])
  })

  it('checks directories and files with Ctrl+Space and inserts the checked set on Enter', async () => {
    const folder = { ...fileOption('folder'), path: '/workspace/folder', entryKind: 'directory' as const }
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [fileOption('a.ts'), folder, fileOption('b.ts')], skills: [] }), selectSource: async source => testSourceId(source), keybindings: { 'composer.mentionMultiSelect': ['Mod+Space'] } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await expect.poll(() => flow.composer.suggestions.value.map(({ option }) => option.label)).toEqual(['a.ts', 'folder', 'b.ts'])

    expect(flow.keydown(' ', { ctrlKey: true, code: 'Space' }).defaultPrevented).toBe(true)
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts'])
    flow.keydown('ArrowDown')
    flow.keydown(' ', { ctrlKey: true, code: 'Space' })
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts', 'file:folder:/workspace/folder'])
    flow.keydown('Enter')
    await expect.poll(() => getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-folder'])
    expect(flow.composer.selectedMentions.value.size).toBe(0)
    expect(flow.sent).toEqual([])
  })

  it('keeps the entire selection out of the draft on failure, then inserts and undoes it as a unit', async () => {
    const batches: string[][] = []
    const first = deferred<string[]>()
    const flow = await mountComposer({
      loadContextOptions: async () => ({ files: [fileOption('a.ts'), fileOption('b.ts')], skills: [] }),
      selectSources: async (sources) => {
        const ids = sources.map(source => testSourceId(source)!)
        batches.push(ids)
        return batches.length === 1 ? first.promise : ids
      },
    })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('read @')
    const original = flow.content.value
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('Enter')
    await expect.poll(() => batches).toEqual([['res-a', 'res-b']])
    expect(flow.content.value).toBe(original)
    flow.keydown('Enter')
    expect(flow.sent).toEqual([])
    first.resolve([])
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    expect(flow.content.value).toBe(original)
    expect(flow.editor.getText()).toBe('read @')
    expect(flow.composer.selectedMentions.value.size).toBe(2)
    flow.composer.confirmMentionSelection()
    await expect.poll(() => getChatComposerResourceIds(flow.content.value)).toEqual(['res-a', 'res-b'])
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getText()).toBe('read @')
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    expect(flow.editor.commands.redo()).toBe(true)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual(['res-a', 'res-b'])
  })

  it.each(['editorKey', 'draftId'] as const)('abandons a batch after a round trip through another %s', async (field) => {
    const last = deferred<string[]>()
    const files = [fileOption('a.ts'), fileOption('b.ts')]
    const requested: string[] = []
    const flow = await mountComposer({
      loadContextOptions: async () => ({ files, skills: [] }),
      selectSources: async (sources) => {
        requested.push(...sources.map(source => testSourceId(source)!))
        return last.promise
      },
    })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('read @')
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('Enter')
    await expect.poll(() => requested).toEqual(['res-a', 'res-b'])
    const original = flow[field].value
    flow[field].value = 'other'
    flow[field].value = original
    last.resolve(['res-a', 'res-b'])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(flow.editor.getText()).toBe('read @')
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
  })

  it('checks the combined attachment limit before committing a multi-selection', async () => {
    const flow = await mountComposer({
      loadContextOptions: async () => ({ files: [fileOption('a.ts'), fileOption('b.ts')], skills: [] }),
      selectSource: async source => testSourceId(source),
    })
    flow.editor.view.dom.focus()
    const initial = Array.from({ length: BUDDY_ATTACHMENT_COUNT_LIMIT - 1 }, (_, i) => `existing-${i}`)
    insertChatComposerResources(flow.editor, initial, 'panel')
    flow.editor.commands.insertContent('read @')
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('Enter')
    await expect.poll(() => flow.composer.pasteIssueMessage.value).toContain(String(BUDDY_ATTACHMENT_COUNT_LIMIT))
    expect(getChatComposerResourceIds(flow.content.value)).toEqual(initial)
    expect(flow.editor.getText()).toBe('read @')
  })

  it('rejects a whole batch if a resolved ID would be removed by the editor guard', async () => {
    const flow = await mountComposer({
      loadContextOptions: async () => ({ files: [fileOption('a.ts'), fileOption('b.ts')], skills: [] }),
      rejectedResourceIds: new Set(['res-b']),
      selectSource: async source => testSourceId(source),
    })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('read @')
    const original = flow.content.value
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(2)
    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('Enter')
    await expect.poll(() => flow.composer.pasteIssueMessage.value).toBeTruthy()
    expect(flow.content.value).toBe(original)
    expect(flow.editor.getText()).toBe('read @')
  })

  it('keeps the selected tab and filter through IME input and leaves plain arrows and spaces to the editor', async () => {
    const flow = await mountComposer()
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    expect(flow.keydown('ArrowRight').defaultPrevented).toBe(false)
    expect(flow.keydown('ArrowUp', { altKey: true }).defaultPrevented).toBe(true)
    expect(flow.composer.mentionTab.value).toBe('quotes')
    expect(flow.keydown('ArrowDown', { altKey: true, keyCode: 229 }).defaultPrevented).toBe(false)
    expect(flow.composer.mentionTab.value).toBe('quotes')
    flow.composer.setMentionFilter('directory')
    flow.editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    flow.editor.commands.insertContent('文档')
    expect(flow.composer.isComposing.value).toBe(true)
    expect(flow.keydown('ArrowUp', { altKey: true, isComposing: true }).defaultPrevented).toBe(false)
    flow.editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await nextTick()
    expect(flow.composer.isComposing.value).toBe(false)
    expect(flow.composer.activeTrigger.value?.query).toBe('文档')
    expect(flow.composer.mentionTab.value).toBe('files')
    expect(flow.composer.mentionFilter.value).toBe('directory')
    expect(flow.keydown(' ', { code: 'Space' }).defaultPrevented).toBe(false)
    flow.keydown('ArrowDown', { altKey: true })
    expect(flow.composer.mentionTab.value).toBe('actors')
    expect(flow.editor.getText()).toBe('@文档')
  })

  it('switches tabs with custom previous and next shortcuts and ignores the defaults', async () => {
    const flow = await mountComposer({ keybindings: { 'composer.mentionPreviousTab': ['Mod+Alt+P'], 'composer.mentionNextTab': ['Mod+Alt+N'] } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    expect(flow.keydown('ArrowUp', { altKey: true }).defaultPrevented).toBe(false)
    expect(flow.composer.mentionTab.value).toBe('all')
    expect(flow.keydown('P', { ctrlKey: true, altKey: true, code: 'KeyP' }).defaultPrevented).toBe(true)
    expect(flow.composer.mentionTab.value).toBe('quotes')
    expect(flow.keydown('N', { ctrlKey: true, altKey: true, code: 'KeyN' }).defaultPrevented).toBe(true)
    expect(flow.composer.mentionTab.value).toBe('all')
  })

  it('uses the configured back shortcut instead of a fixed Alt+ArrowLeft binding', async () => {
    const folder = { ...fileOption('apps'), path: '/work/apps', entryKind: 'directory' as const }
    const flow = await mountComposer({ keybindings: { 'composer.mentionBack': ['Mod+Alt+B'] }, loadContextOptions: async query => ({ files: [folder], skills: [], directory: { workingDirectory: '/work', path: query?.startsWith('apps/') ? '/work/apps' : '/work', status: 'ready', hasMore: false } }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@ap')
    await nextTick()
    flow.keydown('Tab')
    await nextTick()
    expect(flow.editor.getText()).toBe('@apps/')
    expect(flow.keydown('ArrowLeft', { altKey: true }).defaultPrevented).toBe(false)
    await nextTick()
    expect(flow.editor.getText()).toBe('@apps/')
    expect(flow.keydown('B', { ctrlKey: true, altKey: true, code: 'KeyB' }).defaultPrevented).toBe(true)
    await nextTick()
    expect(flow.editor.getText()).toBe('@')
  })

  it('releases cleared bindings immediately and lets another action use them while the picker stays open', async () => {
    const flow = await mountComposer({ loadContextOptions: async () => ({
      files: [fileOption('a.ts')],
      skills: [],
      directory: { workingDirectory: '/work', path: '/work/apps', status: 'ready', hasMore: false },
    }) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@apps/')
    await expect.poll(() => flow.composer.suggestions.value.length).toBe(1)
    const cleared = {
      'composer.mentionBack': [''],
      'composer.mentionPreviousTab': [''],
      'composer.mentionNextTab': [''],
      'composer.mentionMultiSelect': [''],
    }
    flow.mentionShortcuts.value = composerMentionShortcuts(cleared)
    for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft'])
      expect(flow.keydown(key, { altKey: true }).defaultPrevented).toBe(false)
    expect(flow.composer.mentionShortcutLabels.value.switchTab).toBe('')
    expect(flow.editor.getText()).toBe('@apps/')

    flow.mentionShortcuts.value = composerMentionShortcuts({ ...cleared, 'composer.mentionNextTab': ['Alt+ArrowLeft'] })
    expect(flow.keydown('ArrowLeft', { altKey: true }).defaultPrevented).toBe(true)
    expect(flow.composer.mentionTab.value).toBe('files')
    expect(flow.composer.mentionShortcutLabels.value.switchTab).toBe('Alt ←')
    expect(flow.editor.getText()).toBe('@apps/')

    await expect.poll(() => flow.composer.suggestions.value.length).toBe(1)
    flow.keydown('Enter', { ctrlKey: true })
    expect(flow.composer.selectedMentions.value.size).toBe(0)
    expect(flow.sent).toEqual([])
  })

  it('does not switch tabs when the mention caret is in the middle of a text node', async () => {
    const flow = await mountComposer()
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@suffix')
    flow.editor.commands.setTextSelection(2)
    expect(flow.composer.activeTrigger.value).toEqual({ kind: 'mention', query: '' })
    expect(flow.keydown('ArrowRight').defaultPrevented).toBe(false)
    expect(flow.composer.mentionTab.value).toBe('all')
  })

  it('leaves composition shortcuts and keyCode 229 to the IME', async () => {
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [fileOption('a.ts'), fileOption('b.ts')], skills: [] }), selectSource: async source => testSourceId(source), keybindings: { 'composer.mentionMultiSelect': ['Mod+Space'] } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await expect.poll(() => flow.composer.suggestions.value.map(({ option }) => option.label)).toEqual(['a.ts', 'b.ts'])

    expect(flow.keydown(' ', { ctrlKey: true, code: 'Space', keyCode: 229 }).defaultPrevented).toBe(false)
    expect(flow.keydown('Process', { ctrlKey: true, code: 'Space', keyCode: 229, isComposing: true }).defaultPrevented).toBe(false)
    expect(flow.composer.selectedMentions.value.size).toBe(0)
    expect(flow.sent).toEqual([])
  })

  it('toggles with a custom shortcut and no longer reacts to Ctrl+Space', async () => {
    const folder = { ...fileOption('folder'), path: '/workspace/folder', entryKind: 'directory' as const }
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [fileOption('a.ts'), folder], skills: [] }), selectSource: async source => testSourceId(source), keybindings: { 'composer.mentionMultiSelect': ['Mod+Enter'] } })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await expect.poll(() => flow.composer.suggestions.value.map(({ option }) => option.label)).toEqual(['a.ts', 'folder'])

    expect(flow.keydown(' ', { ctrlKey: true, code: 'Space' }).defaultPrevented).toBe(false)
    expect(flow.composer.selectedMentions.value.size).toBe(0)
    expect(flow.keydown('Enter', { ctrlKey: true, code: 'Enter' }).defaultPrevented).toBe(true)
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts'])
    flow.keydown('ArrowDown')
    expect(flow.keydown('Process', { ctrlKey: true, code: 'Enter', keyCode: 229, isComposing: true }).defaultPrevented).toBe(false)
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts'])
    flow.keydown('Enter', { ctrlKey: true, code: 'Enter' })
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts', 'file:folder:/workspace/folder'])
    flow.keydown('Enter')
    await expect.poll(() => getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-folder'])
    expect(flow.composer.selectedMentions.value.size).toBe(0)
  })

  it('includes directories in Shift+Arrow ranges and inserts them with the range', async () => {
    const folder = { ...fileOption('folder'), path: '/workspace/folder', entryKind: 'directory' as const }
    const flow = await mountComposer({ loadContextOptions: async () => ({ files: [fileOption('a.ts'), folder, fileOption('b.ts')], skills: [] }), selectSource: async source => testSourceId(source) })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await expect.poll(() => flow.composer.suggestions.value.map(({ option }) => option.label)).toEqual(['a.ts', 'folder', 'b.ts'])

    flow.keydown('ArrowDown', { shiftKey: true })
    flow.keydown('ArrowDown', { shiftKey: true })
    expect([...flow.composer.selectedMentions.value.keys()]).toEqual(['file:a.ts:a.ts', 'file:folder:/workspace/folder', 'file:b.ts:b.ts'])
    flow.keydown('Enter')
    await expect.poll(() => getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-folder', 'res-b'])
    expect(flow.sent).toEqual([])
  })

  it('retains unsupported saved model settings and blocks submission until the user selects supported values', async () => {
    const flow = await mountComposer({
      model: {
        available: true,
        type: 'chat',
        sourceType: 'chat',
        typeOverride: null,
        catalogMatch: 'not_applicable',
        catalog: { source: null, selection: null, candidates: [] },
        metadataKnown: true,
        capabilityOverrides: null,
        fileInputMimeTypes: [],
        sourceCapabilities: { image: false, reasoningOptions: ['low'] },
        api: 'openai-completions',
        capabilities: ['text'],
        contextWindow: 128_000,
        displayName: 'Fixture',
        enabled: true,
        hasParameterOverride: false,
        lastSeenAt: null,
        maxTokens: 4_096,
        modelId: 'fixture',
        overrideContextWindow: null,
        overrideMaxTokens: null,
        providerId: 'fixture',
        reasoningOptions: ['low'],
        serviceTiers: [],
        source: 'builtin',
        sourceContextWindow: 128_000,
        sourceMaxTokens: 4_096,
        sourceParametersUpdated: false,
      },
    })
    flow.editor.commands.insertContent('saved draft')
    flow.selectedEffort.value = 'high'
    flow.selectedServiceTier.value = 'priority'
    flow.composer.submit()
    expect(flow.composer.modelInputIssue.value).toBe('reasoning_unsupported')
    expect(flow.composer.canSubmit.value).toBe(false)
    expect(flow.sent).toEqual([])
    expect(flow.selectedEffort.value).toBe('high')
    expect(flow.selectedServiceTier.value).toBe('priority')

    flow.selectedEffort.value = 'low'
    expect(flow.composer.modelInputIssue.value).toBe('service_tier_unsupported')
    flow.composer.submit()
    expect(flow.sent).toEqual([])

    flow.selectedServiceTier.value = null
    expect(flow.composer.modelInputIssue.value).toBeNull()
    expect(flow.composer.canSubmit.value).toBe(true)
    flow.composer.submit()
    expect(flow.sent).toEqual(['saved draft'])
  })

  it('switches to an external draft and resumes saving local edits', async () => {
    const flow = await mountComposer()
    flow.editor.commands.insertContent('local')
    await nextTick()
    flow.draftId.value = 'draft-2'
    flow.draft.value = 'restored'
    flow.content.value = createChatComposerContentFromText('restored')
    await nextTick()

    expect(flow.editor.getText()).toBe('restored')
    flow.editor.commands.insertContentAt(9, ' text')
    await nextTick()
    expect(flow.draft.value).toBe('restored text')
  })

  it('does not submit or expose suggestions during IME composition and restores the trigger afterward', async () => {
    const flow = await mountComposer()
    flow.editor.view.dom.focus()
    flow.editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    flow.editor.commands.insertContent('@notes')
    await nextTick()
    expect(flow.composer.activeTrigger.value).toBeNull()
    flow.keydown('Enter', { isComposing: true })
    expect(flow.sent).toEqual([])
    expect(flow.editor.getText()).toBe('@notes')

    flow.editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await nextTick()
    expect(flow.composer.activeTrigger.value).toEqual({ kind: 'mention', query: 'notes' })
  })

  it('inserts a line break with Shift Enter and submits with Enter', async () => {
    const flow = await mountComposer()
    flow.editor.commands.insertContent('notes')
    flow.keydown('Enter', { shiftKey: true })
    expect(flow.editor.getJSON().content?.[0]?.content?.at(-1)?.type).toBe('hardBreak')
    expect(flow.sent).toEqual([])
    flow.keydown('Enter')
    expect(flow.sent).toEqual(['notes'])
  })

  it('keeps an empty mention active and prevents Enter from accidentally submitting until it is dismissed', async () => {
    const pending = deferred<ChatComposerContextOptions>()
    const flow = await mountComposer({ loadContextOptions: () => pending.promise })
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('@')
    await nextTick()
    expect(flow.keydown('Enter').defaultPrevented).toBe(true)
    expect(flow.sent).toEqual([])
    pending.resolve({ files: [], skills: [] })
    await nextTick()
    await nextTick()
    expect(flow.composer.isLoadingContext.value).toBe(false)
    expect(flow.composer.activeTrigger.value).toEqual({ kind: 'mention', query: '' })
    flow.keydown('Enter')
    expect(flow.sent).toEqual([])
    flow.keydown('Escape')
    expect(flow.composer.activeTrigger.value).toBeNull()
    expect(flow.editor.getText()).toBe('@')
    flow.keydown('Enter')
    expect(flow.sent).toEqual(['@'])
  })

  it('keeps the latest query results when earlier requests fail and invalidates queries across drafts', async () => {
    const old = deferred<ChatComposerContextOptions>()
    const latest = deferred<ChatComposerContextOptions>()
    const leaving = deferred<ChatComposerContextOptions>()
    const requests = [old, latest, leaving]
    const flow = await mountComposer({ loadContextOptions: () => requests.shift()!.promise })
    const oldRequest = flow.composer.loadContextOptions('old')
    const latestRequest = flow.composer.loadContextOptions('latest')
    latest.resolve({ files: [fileOption('latest.txt')], skills: [] })
    await latestRequest
    old.reject(new Error('Old query failed'))
    await oldRequest
    expect(flow.composer.sourceOptions.value.map(option => option.label)).toEqual(['latest.txt'])
    expect(flow.composer.isLoadingContext.value).toBe(false)

    const leavingRequest = flow.composer.loadContextOptions('leaving')
    flow.draftId.value = 'draft-2'
    leaving.resolve({ files: [fileOption('old-draft.txt')], skills: [] })
    await leavingRequest
    expect(flow.composer.sourceOptions.value).toEqual([])
    expect(flow.composer.isLoadingContext.value).toBe(false)
  })

  it.each(['panel', 'inline'] as const)('does not insert a pending %s source after leaving and returning to the original draft', async (placement) => {
    const selecting = deferred<string | null>()
    const flow = await mountComposer({ selectSource: () => selecting.promise })
    flow.editor.commands.insertContent('@notes')
    flow.composer.activeTrigger.value = { kind: 'mention', query: 'notes' }
    const selected = placement === 'panel'
      ? flow.composer.selectPanelSource(fileOption('notes.txt'))
      : flow.composer.selectSuggestion(fileOption('notes.txt'))
    flow.draftId.value = 'draft-2'
    flow.draftId.value = 'draft-1'
    selecting.resolve('resource-1')
    await selected
    await nextTick()

    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(flow.editor.getText()).toBe('@notes')
  })
})

function localCommands(execute: WorkbenchCommandPort['execute']) {
  const errors: string[] = []
  const entries = shallowRef([{ id: 'tests.game.start', name: 'game:start', title: 'Start game' }])
  return { errors, entries, execute, reportFailure: () => {
    errors.push('failed')
  } }
}

it('inserts a stable local command reference without executing, then runs without a model', async () => {
  const executions: { id: string, args: string }[] = []
  const commands = localCommands(async (id, args) => {
    executions.push({ id, args })
    return null
  })
  const flow = await mountComposer({ commands })
  flow.canSend.value = false
  flow.editor.commands.setContent(createChatComposerContentFromText('/game:star'))
  flow.editor.commands.setTextSelection('/game:star'.length + 1)
  flow.composer.activeTrigger.value = { kind: 'slash', query: 'game:star' }
  flow.composer.selectSuggestion({ kind: 'slashCommand', commandId: 'tests.game.start', value: '/game:start', label: '/game:start', description: null, path: null })
  expect(executions).toEqual([])
  expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).body[0]!.content[0]).toMatchObject({ commandId: 'tests.game.start', value: '/game:start', commandMode: 'action' })
  flow.editor.commands.insertContent('level=2')
  expect(flow.composer.canSubmit.value).toBe(true)
  flow.keydown('Enter')
  await nextTick()
  expect(executions).toEqual([{ id: 'tests.game.start', args: 'level=2' }])
  expect(flow.sent).toEqual([])
  expect(flow.editor.getText()).toBe('')
})

it.each(['/GAME:start', '/game:started'])('keeps an unmatched local command %s out of the model path', async (text) => {
  let executed = false
  const commands = localCommands(async () => {
    executed = true
    return null
  })
  const flow = await mountComposer({ commands })
  flow.editor.commands.setContent(createChatComposerContentFromText(text))
  flow.keydown('Enter')
  await nextTick()
  expect(flow.editor.getText()).toBe(text)
  expect(flow.sent).toEqual([])
  expect(executed).toBe(false)
  expect(commands.errors).toEqual(['failed'])
})

it('retains a failed or removed command draft and never dispatches it as a prompt', async () => {
  const commands = localCommands(async () => {
    throw new Error('Unavailable')
  })
  const flow = await mountComposer({ commands })
  flow.editor.commands.setContent(createChatComposerContentFromText('/game:start'))
  flow.keydown('Enter')
  await nextTick()
  expect(flow.editor.getText()).toBe('/game:start')
  commands.entries.value = []
  flow.keydown('Enter')
  await nextTick()
  expect(flow.editor.getText()).toBe('/game:start')
  expect(commands.errors).toEqual(['failed', 'failed'])
  expect(flow.sent).toEqual([])
})

it('does not restore a failed command over newer input', async () => {
  const result = deferred<null>()
  const flow = await mountComposer({ commands: localCommands(() => result.promise) })
  flow.editor.commands.setContent(createChatComposerContentFromText('/game:start'))
  flow.keydown('Enter')
  expect(flow.editor.getText()).toBe('')
  flow.editor.commands.setContent(createChatComposerContentFromText('New work'))
  result.reject(new Error('Unavailable'))
  await nextTick()
  expect(flow.editor.getText()).toBe('New work')
  expect(flow.sent).toEqual([])
})

it('offers every same-name command and preserves arguments after leading paragraphs, hard breaks and spaces', async () => {
  const prefix = ' \n\n  '
  const executions: { id: string, args: string }[] = []
  const commands = localCommands(async (id, args) => {
    executions.push({ id, args })
    return null
  })
  commands.entries.value = Array.from({ length: 10 }, (_, index) => ({ id: `author${index}.game.start`, name: 'game:start', title: `Game ${index}` }))
  const flow = await mountComposer({ commands })
  const initial = createChatComposerContentFromText(`${prefix}/game:start level=2`)
  initial.content!.at(-1)!.content!.unshift({ type: 'hardBreak' })
  flow.editor.commands.setContent(initial)
  const before = flow.editor.getJSON()
  flow.composer.submit()
  await nextTick()
  expect(flow.editor.getJSON()).toEqual(before)
  expect(flow.composer.suggestions.value).toHaveLength(10)
  flow.keydown('Enter')
  expect(executions).toEqual([])
  flow.composer.selectSuggestion(flow.composer.suggestions.value[9]!.option)
  const { body } = chatComposerDocumentToUserContent(flow.editor.getJSON())
  expect(body.slice(0, -1)).toEqual(chatComposerDocumentToUserContent(before).body.slice(0, -1))
  const leadingSpace = prefix.split('\n').at(-1)!
  expect(body.at(-1)!.content).toEqual([
    { type: 'hard_break' },
    ...leadingSpace ? [{ type: 'text', text: leadingSpace }] : [],
    { type: 'prompt_directive', directive: 'slash_command', commandMode: 'action', commandId: 'author9.game.start', value: '/game:start' },
    { type: 'text', text: '  level=2' },
  ])
  flow.composer.submit()
  await nextTick()
  expect(executions).toEqual([{ id: 'author9.game.start', args: 'level=2' }])
  expect(flow.sent).toEqual([])
  expect(commands.errors).toEqual([])
})

it('does not retarget a selected command when its plugin is removed', async () => {
  const executions: string[] = []
  const commands = localCommands(async (id) => {
    executions.push(id)
    return null
  })
  commands.entries.value.push({ id: 'other.game.start', name: 'game:start', title: 'Another game' })
  const flow = await mountComposer({ commands })
  flow.editor.commands.setContent(createChatComposerContentFromText('/game:start keep'))
  flow.composer.submit()
  await nextTick()
  flow.composer.selectSuggestion(flow.composer.suggestions.value[1]!.option)
  commands.entries.value = commands.entries.value.slice(0, 1)
  const before = flow.editor.getJSON()
  flow.composer.submit()
  await nextTick()
  expect(executions).toEqual([])
  expect(flow.editor.getJSON()).toEqual(before)
  expect(commands.errors).toEqual(['failed'])
})

it('browses session groups with Tab, returns with Alt Left, and inserts a reference into the original sentence', async () => {
  const group: ChatPromptContextOption = { kind: 'sessionGroup', category: 'sessions', label: '独立任务', description: null, path: null, value: 'sessions:', sessionScope: { spaceId: null, title: '独立任务' } }
  const reference: ChatPromptContextOption = { kind: 'sessionReference', category: 'sessions', label: '订单讨论', description: null, path: null, value: 'order', sessionReference: { id: 'order', title: '订单讨论' } }
  const flow = await mountComposer({ loadContextOptions: async (query, _deep, scope) => ({ files: [], skills: [], sessions: query === '订单' ? [scope ? reference : group] : [] }) })
  flow.editor.view.dom.focus()
  flow.editor.commands.insertContent('参考 @订单')
  await nextTick()
  await nextTick()
  expect(flow.composer.suggestions.value[0]?.option.kind).toBe('sessionGroup')
  flow.keydown('Tab')
  await nextTick()
  await nextTick()
  expect(flow.composer.sessionScope.value?.spaceId).toBeNull()
  expect(flow.composer.suggestions.value[0]?.option.kind).toBe('sessionReference')
  flow.keydown('Tab', { shiftKey: true })
  expect(flow.composer.sessionScope.value?.spaceId).toBeNull()
  flow.keydown('ArrowLeft', { altKey: true, isComposing: true })
  expect(flow.composer.sessionScope.value?.spaceId).toBeNull()
  flow.keydown('ArrowLeft', { altKey: true })
  await nextTick()
  await nextTick()
  expect(flow.composer.sessionScope.value).toBeUndefined()
  expect(flow.editor.getText()).toBe('参考 @订单')
  flow.keydown('Tab')
  await nextTick()
  await nextTick()
  flow.keydown('Enter')
  flow.editor.commands.insertContent(' 的决定继续。')
  expect(flow.editor.getText()).toBe('参考 @订单讨论 的决定继续。')
  expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).sessionReferences).toEqual([reference.sessionReference])
  expect(flow.sentPayloads).toEqual([])
})

describe('composer reference editing', () => {
  function editKey(flow: Awaited<ReturnType<typeof mountComposer>>, key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init })
    flow.composer.handleEditKeydown(event)
    return event
  }

  async function openReedit(selectSource?: ComposerResourcesState['selectSource']) {
    const flow = await mountComposer({
      loadContextOptions: async query => ({
        directory: contextDirectory(),
        files: query === 'apps/' ? [workspaceOption('next.ts', 'apps/next.ts')] : [],
        skills: [],
      }),
      selectSource,
    })
    flow.resources.value = [workspaceView('original', 'notes.txt', '/work/docs/notes.txt')]
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('read ')
    insertChatComposerResources(flow.editor, ['original'], 'inline')
    const saved = flow.content.value
    const depth = undoDepth(flow.editor.state)
    flow.keydown('ArrowLeft')
    const selected = flow.editor.state.selection
    expect(selected).toBeInstanceOf(NodeSelection)
    expect(flow.keydown('F2').defaultPrevented).toBe(true)
    await expect.poll(() => flow.composer.activeTrigger.value?.query).toBe('docs/notes.txt')
    expect(flow.composer.canSubmit.value).toBe(false)
    expect(flow.content.value).toBe(saved)
    expect(flow.editor.getText()).toBe('read @notes.txt')
    expect(undoDepth(flow.editor.state)).toBe(depth)
    return { ...flow, saved, depth, selected }
  }

  it('selects and crosses chips in either direction without starting an edit or altering the document', async () => {
    const flow = await mountComposer()
    flow.resources.value = [workspaceView('notes', 'notes.txt', '/work/docs/notes.txt')]
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('read ')
    insertChatComposerResources(flow.editor, ['notes'], 'inline')
    flow.editor.commands.insertContent(' ')
    const before = flow.editor.state.doc
    flow.keydown('F2')
    expect(flow.composer.isReediting.value).toBe(false)
    flow.keydown('ArrowLeft')
    expect(flow.editor.state.selection).toBeInstanceOf(NodeSelection)
    flow.keydown('F2', { isComposing: true })
    flow.keydown('F2', { keyCode: 229 })
    flow.keydown('F2', { ctrlKey: true })
    expect(flow.composer.isReediting.value).toBe(false)
    flow.keydown('ArrowLeft')
    expect(flow.editor.state.selection.from).toBe(6)
    flow.keydown('ArrowRight')
    expect(flow.editor.state.selection).toBeInstanceOf(NodeSelection)
    flow.keydown('ArrowRight')
    expect(flow.editor.state.selection.from).toBe(7)
    expect(flow.editor.state.doc).toBe(before)
    expect(flow.composer.isReediting.value).toBe(false)
    expect(flow.composer.activeTrigger.value).toBeNull()
  })

  it.each(['Escape', 'blur', 'unchanged'] as const)('does not write temporary paths to the draft or its undo history on %s', async (action) => {
    const flow = await openReedit()
    const before = flow.editor.state.doc
    const materials = flow.composer.materials.value
    if (action !== 'unchanged') {
      flow.composer.updateReferencePath('apps/missing')
      await nextTick()
      expect(flow.composer.suggestions.value).toEqual([])
      editKey(flow, 'Enter')
      flow.composer.submit()
      expect(flow.composer.isReediting.value).toBe(true)
      expect(flow.editor.state.doc).toBe(before)
      expect(flow.composer.materials.value).toBe(materials)
      expect(flow.content.value).toBe(flow.saved)
    }
    if (action === 'blur')
      flow.composer.cancelReferenceEdit()
    else
      editKey(flow, action === 'unchanged' ? 'Enter' : 'Escape')
    expect(flow.sent).toEqual([])
    expect(flow.composer.isReediting.value).toBe(false)
    expect(flow.editor.state.selection.eq(flow.selected)).toBe(true)
    expect(flow.editor.state.doc).toBe(before)
    expect(undoDepth(flow.editor.state)).toBe(flow.depth)
    expect(flow.editor.commands.undo()).toBe(true)
    expect(flow.editor.getText()).toBe('read ')
    expect(flow.editor.commands.redo()).toBe(true)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual(['original'])
  })

  it.each(['failure', 'cancel', 'draft', 'replace'] as const)('keeps the replacement bound to its selected occurrence on %s', async (action) => {
    const pending = deferred<string | null>()
    const flow = await openReedit(() => pending.promise)
    flow.composer.updateReferencePath('apps/')
    await nextTick()
    expect(editKey(flow, 'Enter', { isComposing: true }).defaultPrevented).toBe(false)
    expect(flow.composer.referenceEditPending.value).toBe(false)
    expect(editKey(flow, 'Enter').defaultPrevented).toBe(true)
    expect(flow.composer.referenceEditPending.value).toBe(true)
    flow.composer.submit()
    expect(flow.sent).toEqual([])
    expect(flow.content.value).toBe(flow.saved)
    if (action === 'cancel')
      editKey(flow, 'Escape')
    if (action === 'draft') {
      flow.draftId.value = 'draft-2'
      flow.content.value = createChatComposerContentFromText('other draft')
      flow.draft.value = 'other draft'
      await nextTick()
    }
    pending.resolve(action === 'failure' ? null : 'next')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(flow.composer.isReediting.value).toBe(false)
    if (action === 'draft') {
      expect(flow.editor.getText()).toBe('other draft')
      expect(flow.draft.value).toBe('other draft')
      expect(undoDepth(flow.editor.state)).toBe(0)
    }
    else if (action === 'replace') {
      expect(getChatComposerResourceIds(flow.content.value)).toEqual(['next'])
      expect(undoDepth(flow.editor.state)).toBe(flow.depth + 1)
      flow.editor.commands.undo()
      expect(getChatComposerResourceIds(flow.content.value)).toEqual(['original'])
      flow.editor.commands.redo()
      expect(getChatComposerResourceIds(flow.content.value)).toEqual(['next'])
    }
    else {
      expect(flow.editor.getText()).toBe('read @notes.txt')
      expect(flow.content.value).toBe(flow.saved)
      expect(undoDepth(flow.editor.state)).toBe(flow.depth)
    }
  })

  it('does not edit hidden desktop paths in Linux workspaces', async () => {
    const flow = await mountComposer({ isLinuxWorkspace: true })
    flow.resources.value = [workspaceView('visible', 'notes.txt', '/work/docs/notes.txt'), externalView('hidden', 'ext.txt', '/desktop/private/ext.txt')]
    flow.editor.view.dom.focus()
    insertChatComposerResources(flow.editor, ['visible', 'hidden'], 'inline')
    expect(flow.root.querySelector('[data-resource-id="visible"]')?.getAttribute('title')).toBe('/work/docs/notes.txt')
    expect(flow.root.querySelector('[data-resource-id="hidden"]')?.hasAttribute('title')).toBe(false)
    flow.keydown('ArrowLeft')
    flow.keydown('F2')
    expect(flow.composer.isReediting.value).toBe(false)
    expect(flow.editor.state.selection).toBeInstanceOf(NodeSelection)
    expect(flow.root.innerHTML).not.toContain('/desktop/private')
  })

  it('edits raw paths containing spaces and navigates folders without changing neighboring references', async () => {
    const flow = await mountComposer({
      loadContextOptions: async query => ({
        directory: { ...contextDirectory(), path: query === 'apps/' ? '/work/apps' : '/work' },
        files: query === 'media folder/' ? [workspaceOption('apps', 'apps', 'directory')] : [],
        skills: [],
      }),
    })
    flow.resources.value = [
      externalView('external', 'notes.txt', '/outside/notes.txt'),
      workspaceView('docs', 'media folder', '/work/media folder', 'directory'),
    ]
    flow.editor.view.dom.focus()
    await flow.composer.loadContextOptions('')
    insertChatComposerResources(flow.editor, ['external', 'docs'], 'inline')
    flow.keydown('ArrowLeft')
    flow.keydown('F2')
    await nextTick()
    expect(flow.composer.activeTrigger.value?.query).toBe('media folder/')
    editKey(flow, 'Tab')
    await nextTick()
    expect(flow.composer.activeTrigger.value?.query).toBe('apps/')
    editKey(flow, 'ArrowLeft', { altKey: true })
    expect(flow.composer.activeTrigger.value?.query).toBe('')
    editKey(flow, 'Escape')
    flow.keydown('ArrowLeft')
    flow.keydown('ArrowLeft')
    flow.keydown('F2')
    expect(flow.composer.activeTrigger.value?.query).toBe('/outside/notes.txt')
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['external', 'docs'])
  })

  it('skips adjacent chips with Ctrl+Arrow without opening re-edit', async () => {
    const flow = await mountComposer({
      loadContextOptions: async () => ({ directory: contextDirectory(), files: [], skills: [] }),
    })
    flow.resources.value = [
      workspaceView('res-a', 'a.ts', '/work/a.ts'),
      workspaceView('res-b', 'b.ts', '/work/b.ts'),
    ]
    flow.editor.view.dom.focus()
    flow.editor.commands.insertContent('go ')
    insertChatComposerResources(flow.editor, ['res-a', 'res-b'], 'inline')
    flow.editor.commands.insertContent(' ')
    const before = flow.editor.getJSON()
    const beforeText = flow.editor.getText()

    expect(flow.keydown('ArrowLeft', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(flow.editor.state.selection).toBeInstanceOf(TextSelection)
    expect(flow.editor.state.selection.empty).toBe(true)
    expect(flow.editor.state.selection.from).toBeLessThanOrEqual(5)
    expect(flow.composer.activeTrigger.value).toBeNull()
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-b'])
    expect(flow.editor.getJSON()).toEqual(before)

    expect(flow.keydown('ArrowLeft', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(flow.editor.state.selection).toBeInstanceOf(TextSelection)
    expect(flow.editor.state.selection.from).toBeLessThanOrEqual(4)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-b'])

    flow.editor.view.dispatch(flow.editor.state.tr.setSelection(TextSelection.create(flow.editor.state.doc, 4)))
    expect(flow.keydown('ArrowRight', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(flow.editor.state.selection).toBeInstanceOf(TextSelection)
    expect(flow.editor.state.selection.from).toBeGreaterThan(4)
    expect(flow.editor.getText()).toBe(beforeText)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(['res-a', 'res-b'])
    expect(flow.composer.activeTrigger.value).toBeNull()
  })
})
