// @vitest-environment jsdom
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { ComposerResourcesChanged } from '@buddy-shared/conversation/composerApi'
import type { BuddyComposerResource, BuddyComposerResourceMetadata } from '@buddy-shared/conversation/composerResource'
import type { JSONContent } from '@tiptap/core'
import { File as NodeFile } from 'node:buffer'
import { BUDDY_MEDIA_FILE_BYTES_LIMIT } from '@buddy-shared/conversation/attachmentFormats'
import { BUDDY_ATTACHMENT_COUNT_LIMIT, BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT, BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT, getAttachmentKind } from '@buddy-shared/conversation/attachmentPolicy'
import { appendBuddyResourceQuote, BUDDY_QUOTE_TEXT_LIMIT } from '@buddy-shared/conversation/buddyUserContent'
import { Emitter } from '@buddy-shared/events/Emitter'
import { deferred } from '@buddy-tests/deferred'
import { EditorContent } from '@tiptap/vue-3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, reactive, shallowRef } from 'vue'
import { chatComposerDocumentToUserContent, getChatComposerResourceIds, pruneChatComposerResources, userContentToChatComposerDocument } from '@/modules/prompt-input'
import { useComposerResources } from '../../../state/composer/useComposerResources'
import ChatInputMaterialStrip from '../../materials/ChatInputMaterialStrip.vue'
import { useChatComposer } from '../useChatComposer'
import { useComposerFileTransfer } from '../useComposerFileTransfer'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))

function desktopResource(draftId: string, metadata: BuddyComposerResourceMetadata, kind: 'file' | 'directory' = 'file'): BuddyComposerResource {
  const { mimeType, name, sizeBytes } = metadata
  const localReference = { kind, path: metadata.sourcePath!, name, mimeType, sizeBytes }
  return { ...metadata, draftId, kind: kind === 'directory' ? 'directory' : getAttachmentKind(mimeType), localReference, source: { localReference }, state: 'ready', previewUrl: null }
}

function sizedFile(name: string, size: number) {
  const file = new File(['x'], name)
  Object.defineProperty(file, 'size', { value: size })
  return file
}

async function mountFlow(linux = false) {
  const isLinuxWorkspace = shallowRef(linux)
  const accepting = deferred<void>()
  const uploading = deferred<void>()
  const records = new Map<string, BuddyComposerResource>()
  const storedFiles = new Set<string>()
  const storedText = new Map<string, string>()
  const changes = new Emitter<ComposerResourcesChanged>(() => {})
  const api: LocalChatApi['composerResources'] = {
    async readText({ resourceId }) { return storedText.get(resourceId)! },
    onChanged: (listener) => {
      const subscription = changes.event(listener)
      return () => subscription.dispose()
    },
    async accept(input) {
      await accepting.promise
      return input.resources.map((metadata) => {
        const resource: BuddyComposerResource = metadata.storage === 'reference'
          ? desktopResource(input.draftId, metadata)
          : { ...metadata, draftId: input.draftId, kind: getAttachmentKind(metadata.mimeType), state: 'importing' }
        records.set(resource.resourceId, resource)
        return resource
      })
    },
    async complete(input) {
      await uploading.promise
      const existing = records.get(input.resourceId)!
      const resource: BuddyComposerResource = { ...existing, state: 'ready', attachmentId: `bytes-${input.resourceId}`, previewUrl: null }
      records.set(input.resourceId, resource)
      storedFiles.add(input.resourceId)
      storedText.set(input.resourceId, new TextDecoder().decode(input.bytes))
      return resource
    },
    async fail(input) {
      const existing = records.get(input.resourceId)!
      const resource: BuddyComposerResource = { ...existing, state: 'failed', errorCode: 'IMPORT_FAILED' }
      records.set(input.resourceId, resource)
      return resource
    },
    async list(draftId) { return [...records.values()].filter(resource => resource.draftId === draftId) },
    async listSources() { return { files: [] } },
    async retry(input) {
      const resource: BuddyComposerResource = { ...records.get(input.resourceId)!, state: 'importing' }
      records.set(input.resourceId, resource)
      return resource
    },
    async selectFiles() { return [] },
    async selectSource(input) {
      if (!('bindingId' in input.source))
        throw new Error('Expected a space-file source')
      const resource: BuddyComposerResource = {
        draftId: input.draftId,
        kind: 'text',
        mimeType: 'text/plain',
        name: 'notes.txt',
        previewUrl: null,
        resourceId: input.resourceId,
        sizeBytes: 1,
        source: { ...input.source, bindingRevision: 1 },
        state: 'ready',
      }
      records.set(resource.resourceId, resource)
      return resource
    },
    async selectSources({ draftId, sources }) {
      return Promise.all(sources.map(item => api.selectSource({ draftId, ...item })))
    },
    async selectSpaceFile() { throw new Error('Unexpected space-file selection') },
  }
  const draftId = shallowRef('draft-1')
  const pasteTextAsAttachment = shallowRef(true)
  const content = shallowRef<JSONContent>({
    attrs: { panelResourceIds: [] },
    content: [{ content: [], type: 'paragraph' }],
    type: 'doc',
  })
  const draft = shallowRef('')
  const errors: unknown[] = []
  const sent = vi.fn()
  const resources = useComposerResources({
    api,
    isLinuxWorkspace,
    onLocalReferenceRejected: () => errors.push(new Error('Local reference rejected')),
    draftId,
    getReferencedIds: () => getChatComposerResourceIds(content.value as never),
    onError: error => errors.push(error),
    onLimitExceeded: () => errors.push(new Error('Limit exceeded')),
    onRejected: (_draftId, ids) => {
      if (content.value)
        content.value = pruneChatComposerResources(content.value as never, new Set(ids)) as never
    },
  })
  const root = document.createElement('div')
  document.body.append(root)
  let composer!: ReturnType<typeof useChatComposer>
  const app = createApp(defineComponent({
    setup() {
      composer = useChatComposer({
        isLinuxWorkspace,
        canSend: shallowRef(true),
        composerContent: content,
        draft,
        draftId,
        editorKey: draftId,
        pasteTextAsAttachment,
        chineseInputTriggers: shallowRef(false),
        deepSearch: shallowRef(false),
        resources: resources.resources,
        selectedModel: shallowRef(null),
        selectedEffort: shallowRef(null),
        selectedServiceTier: shallowRef(null),
        rejectedResourceIds: () => resources.rejectedIds,
        isRunning: shallowRef(false),
        isSending: shallowRef(false),
        language: shallowRef('zh-CN'),
        loadContextOptions: async () => ({ files: [], skills: [] }),
        beginImport: resources.begin,
        importPastedText: resources.importText,
        readResourceText: resources.readText,
        selectSource: resources.selectSource,
        selectSources: resources.selectSources,
        onSend: sent,
        onUpdateContent: (text, value) => {
          draft.value = text
          content.value = value
        },
      })
      const transfer = useComposerFileTransfer(reactive({ isLinuxWorkspace, isSending: false }), composer.attachFiles)
      return () => h('div', { onPasteCapture: transfer.captureFileTransfer, onDropCapture: transfer.captureFileTransfer }, [
        h(EditorContent, { editor: composer.editor.value }),
        h(ChatInputMaterialStrip, { removable: true, disabled: false, language: 'zh-CN', materials: composer.materials.value, onRemove: composer.removeMaterial, onRetry: resources.retry, onPreviewText: composer.pastedText.open }),
      ])
    },
  }))
  app.mount(root)
  await nextTick()
  await nextTick()
  cleanups.push(() => {
    resources.dispose()
    changes.dispose()
    app.unmount()
    root.remove()
  })
  const editor = composer.editor.value!
  editor.view.setProps({ handleScrollToSelection: () => true })
  function pasteImages() {
    const files = ['red.png', 'blue.png'].map((name) => {
      const file = new File(['image-bytes'], name, { type: 'image/png' })
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(11) })
      return file
    })
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => '' } })
    editor.view.dom.dispatchEvent(event)
  }
  function pasteText(text: string, html = '') {
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: (type: string) => type === 'text/plain' ? text : type === 'text/html' ? html : '' } })
    editor.view.dom.dispatchEvent(event)
  }
  function drop(files: File[], directories: boolean[] = []) {
    const event = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: {
      files,
      items: directories.map(isDirectory => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory }) })),
      types: ['Files', 'text/uri-list'],
      getData: () => 'file:///local/note.txt',
    } })
    editor.view.dom.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  return { isLinuxWorkspace, sent, api, changes, accepting, uploading, records, storedFiles, storedText, content, draftId, pasteTextAsAttachment, resources, root, composer, editor, drop, pasteImages, pasteText, errors }
}

describe('desktop file transfers', () => {
  const getFilePath = vi.fn<(file: File) => string>()
  beforeEach(() => {
    vi.stubGlobal('File', NodeFile)
    getFilePath.mockReset().mockReturnValue('')
    vi.stubGlobal('lexoraDesktop', { clipboard: { getFilePath } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it.each([false, true])('references a 1.88 GiB drop without reading it, including after undo and a target switch (Linux: %s)', async (linux) => {
    const flow = await mountFlow(linux)
    const file = sizedFile('archive.zip', Math.round(1.88 * 1024 ** 3))
    const read = vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('unexpected read'))
    const path = '/host/archive.zip'
    getFilePath.mockImplementation(candidate => candidate === file ? path : '')
    flow.drop([file], [false])
    const [id] = getChatComposerResourceIds(flow.content.value)
    expect(flow.composer.canSubmit.value).toBe(false)
    expect(flow.composer.modelInputIssue.value).toBeNull()
    flow.accepting.resolve()
    await flow.resources.whenAccepted()
    expect(flow.records.get(id!)).toMatchObject({ storage: 'reference', sourcePath: path, sizeBytes: file.size, localReference: { kind: 'file', path } })
    expect(flow.composer.canSubmit.value).toBe(true)
    expect(flow.composer.sourceOptions.value[0]).toMatchObject({ path: linux ? null : path, description: linux ? null : path })
    flow.isLinuxWorkspace.value = !linux
    expect(flow.composer.materials.value[0]).toMatchObject({ resource: { path: linux ? path : undefined } })
    expect(flow.composer.sourceOptions.value[0]).toMatchObject({ path: linux ? path : null, description: linux ? path : null })
    flow.editor.commands.undo()
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    flow.editor.commands.redo()
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([id])
    flow.composer.submit()
    expect(flow.sent.mock.calls[0]?.[0].userContent.panelResourceIds).toEqual([id])
    expect(flow.errors).toEqual([])
    expect(read).not.toHaveBeenCalled()
  })

  it('sends only content and names for pathless files, and counts in-flight copies against the draft limits', async () => {
    const flow = await mountFlow(true)
    const files = [new File(['exact\n中文'], 'first.ts'), new File(['second'], 'second.txt')]
    flow.composer.attachFiles(files, 'panel')
    expect(flow.composer.canSubmit.value).toBe(false)
    expect(flow.resources.begin(Array.from({ length: BUDDY_ATTACHMENT_COUNT_LIMIT - 1 }, () => files[0]!))).toEqual([])
    expect(flow.errors).toEqual([new Error('Limit exceeded')])
    flow.accepting.resolve()
    await flow.resources.whenAccepted()
    expect([...flow.records.values()].map(resource => resource.name)).toEqual(['first.ts', 'second.txt'])
    for (const record of flow.records.values()) {
      expect(record).toMatchObject({ storage: 'snapshot', nameSource: 'file' })
      expect(record).not.toHaveProperty('sourcePath')
      expect(record).not.toHaveProperty('localReference')
    }
    flow.uploading.resolve()
    await vi.waitFor(() => expect(flow.composer.canSubmit.value).toBe(true))
    expect([...flow.storedText.values()]).toEqual(['exact\n中文', 'second'])
    flow.composer.submit()
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([...flow.records.keys()])
    expect(flow.sent.mock.calls[0]?.[0].userContent.panelResourceIds).toEqual([...flow.records.keys()])
  })

  it('retries an unconfirmed desktop reference by its original identity without reading file content', async () => {
    const flow = await mountFlow(true)
    const file = sizedFile('data.bin', 2 ** 30)
    const read = vi.spyOn(file, 'arrayBuffer')
    getFilePath.mockReturnValue('/host/data.bin')
    vi.spyOn(flow.api, 'accept').mockRejectedValueOnce(new Error('disconnected'))
    vi.spyOn(flow.api, 'list').mockRejectedValueOnce(new Error('disconnected'))
    flow.drop([file])
    await expect(flow.resources.whenAccepted()).rejects.toThrow('Resource acceptance is pending')
    const [id] = getChatComposerResourceIds(flow.content.value)
    expect(flow.resources.resources.value[0]).toMatchObject({ accepted: false, canRetry: true, resource: { resourceId: id, state: 'failed' } })
    flow.accepting.resolve()
    await flow.resources.retry(id!)
    expect(flow.records.get(id!)).toMatchObject({ storage: 'reference', sourcePath: '/host/data.bin', state: 'ready' })
    expect(flow.composer.canSubmit.value).toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps an unreadable copy retryable without exposing local file errors or switching to a path', async () => {
    const flow = await mountFlow(true)
    const file = new File(['saved'], 'notes.txt')
    vi.spyOn(file, 'arrayBuffer').mockRejectedValueOnce(new Error('read failed /local/notes.txt'))
    flow.accepting.resolve()
    flow.uploading.resolve()
    flow.composer.attachFiles([file], 'panel')
    await vi.waitFor(() => expect(flow.errors).toHaveLength(1))
    expect(String(flow.errors[0])).toContain('ATTACHMENT_IMPORT_FAILED')
    expect(String(flow.errors[0])).not.toContain('/local')
    const [entry] = flow.resources.resources.value
    expect(entry).toMatchObject({ canRetry: true, resource: { state: 'failed' } })
    await flow.resources.retry(entry!.resource.resourceId)
    expect([...flow.storedText.values()]).toEqual(['saved'])
    expect(flow.composer.canSubmit.value).toBe(true)
  })

  it('rejects directories and arbitrary paths before accepting any part of the batch', async () => {
    const flow = await mountFlow(true)
    const nested = new File(['x'], 'nested.txt')
    Object.defineProperty(nested, 'webkitRelativePath', { value: 'directory/nested.txt' })
    expect(flow.resources.begin([nested])).toEqual([])
    expect(await flow.resources.selectSource({ localPath: '/home/dev/project/notes.txt' })).toBeNull()
    for (const path of ['file:///host/file.txt', '../notes.txt', '/host/invalid\0name']) {
      getFilePath.mockReturnValueOnce('/host/good.txt').mockReturnValueOnce(path)
      flow.drop([new File([], 'good.txt'), new File([], 'bad.txt')])
    }
    expect(flow.errors).toEqual(Array.from({ length: 5 }, () => new Error('Local reference rejected')))
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    expect(flow.resources.resources.value).toEqual([])
  })

  it('does not fall back to reading bytes or leak a host path when desktop path lookup fails', async () => {
    const flow = await mountFlow(true)
    const file = new File(['private'], 'private.txt')
    const read = vi.spyOn(file, 'arrayBuffer')
    getFilePath.mockImplementationOnce(() => {
      throw new Error('Failed to read /host/private.txt')
    })
    flow.drop([file])
    expect(String(flow.errors[0])).toContain('ATTACHMENT_IMPORT_FAILED')
    expect(String(flow.errors[0])).not.toContain('/host')
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    expect(read).not.toHaveBeenCalled()
  })

  it.each([false, true])('checks individual and aggregate byte limits only for snapshots (Linux: %s)', async (linux) => {
    const flow = await mountFlow(linux)
    expect(flow.resources.begin([sizedFile('code.ts', BUDDY_TEXT_ATTACHMENT_BYTES_LIMIT + 1)])).toEqual([])
    expect(flow.resources.begin([sizedFile('song.mp3', BUDDY_MEDIA_FILE_BYTES_LIMIT + 1)])).toEqual([])
    expect(flow.resources.begin([sizedFile('paper.pdf', BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT), sizedFile('small.txt', 1)])).toEqual([])
    expect(flow.errors.map(error => String(error))).toEqual([
      expect.stringContaining('ATTACHMENT_TOO_LARGE'),
      expect.stringContaining('ATTACHMENT_TOO_LARGE'),
      'Error: Limit exceeded',
    ])
    expect(flow.resources.resources.value).toEqual([])
    const reference = sizedFile('recording.mp4', 2 ** 30)
    getFilePath.mockImplementation(file => file === reference ? '/host/recording.mp4' : '')
    flow.drop([reference, sizedFile('paper.pdf', BUDDY_ATTACHMENT_TOTAL_BYTES_LIMIT)])
    expect(getChatComposerResourceIds(flow.content.value)).toHaveLength(2)
    expect(flow.resources.begin([sizedFile('extra.txt', 1)])).toEqual([])
    flow.accepting.resolve()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(flow.composer.canSubmit.value).toBe(true))
    expect(flow.storedFiles.size).toBe(1)
    expect(flow.resources.begin([sizedFile('extra.txt', 1)])).toEqual([])
    expect(flow.errors.slice(3).map(String)).toEqual(['Error: Limit exceeded', 'Error: Limit exceeded'])
  })

  it('imports a pathless drop once and rejects mixed directories without inserting paths', async () => {
    const flow = await mountFlow(true)
    const file = new File(['contents'], 'note.txt')
    flow.drop([file, new File([], 'folder')], [false, true])
    flow.drop([file], [false, true])
    expect(flow.errors.map(String)).toEqual(['Error: Local reference rejected', 'Error: Local reference rejected'])
    expect(flow.resources.resources.value).toEqual([])
    flow.drop([file], [false])
    expect(flow.resources.resources.value).toHaveLength(1)
    flow.accepting.resolve()
    flow.uploading.resolve()
    await vi.waitFor(() => expect([...flow.storedText.values()]).toEqual(['contents']))
    expect(flow.editor.getText()).not.toContain('file:///')
    expect([...flow.records.values()][0]).toMatchObject({ storage: 'snapshot', name: 'note.txt' })
  })

  it('does not turn a file URI transfer into text, while plain text and clipboard images still work', async () => {
    const flow = await mountFlow(true)
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: {
      files: [],
      types: ['text/plain', 'text/uri-list'],
      getData: () => 'file:///local/file.txt',
    } })
    flow.editor.view.dom.dispatchEvent(paste)
    expect(paste.defaultPrevented).toBe(true)
    expect(flow.editor.getText()).toBe('')
    flow.pasteText('plain text')
    expect(flow.editor.getText()).toBe('plain text')
    flow.pasteImages()
    flow.accepting.resolve()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(flow.storedFiles.size).toBe(2))
    expect([...flow.records.values()]).toEqual([
      expect.objectContaining({ storage: 'snapshot', name: 'red.png', nameSource: 'clipboard' }),
      expect.objectContaining({ storage: 'snapshot', name: 'blue.png', nameSource: 'clipboard' }),
    ])
  })

  it('restores a desktop reference next to a workspace directory without exposing the desktop path or blocking the draft', async () => {
    const flow = await mountFlow(true)
    const file = desktopResource('draft-1', { resourceId: 'file', sourcePath: '/host/big.bin', name: 'big.bin', sizeBytes: 2 ** 30, mimeType: 'application/octet-stream' })
    const workspaceReference = { path: '/home/dev/project', kind: 'directory' as const, mimeType: '', name: 'project', sizeBytes: 0, target: { spaceId: 'remote', directoryId: 'root', revision: 1, path: 'project' } }
    flow.records.set('file', file)
    flow.records.set('folder', { draftId: 'draft-1', resourceId: 'folder', kind: 'directory', mimeType: '', name: 'project', sizeBytes: 0, state: 'ready', previewUrl: null, source: { workspaceReference } })
    await flow.resources.restore('draft-1')
    flow.content.value = userContentToChatComposerDocument({ version: 1, body: [{ type: 'paragraph', content: [] }], panelResourceIds: ['file', 'folder'] })
    await nextTick()
    expect(flow.composer.canSubmit.value).toBe(true)
    expect(flow.composer.sourceOptions.value.map(option => option.path)).toEqual([null, '/home/dev/project'])
    expect(flow.composer.materials.value).toMatchObject([{ resource: { name: 'big.bin', path: undefined } }, { resource: { name: 'project', path: '/home/dev/project' } }])
  })

  it('rejects a whole mixed picker result even if the user switched to a local target before it resolved', async () => {
    const flow = await mountFlow(true)
    const selected = deferred<BuddyComposerResource[]>()
    flow.api.selectFiles = () => selected.promise
    const pending = flow.resources.selectFiles('draft-1')
    flow.isLinuxWorkspace.value = false
    flow.draftId.value = 'draft-2'
    selected.resolve([
      desktopResource('draft-1', { resourceId: 'file', sourcePath: '/host/file', name: 'file', mimeType: '', sizeBytes: 20 }),
      desktopResource('draft-1', { resourceId: 'directory', sourcePath: '/host/directory', name: 'directory', mimeType: '', sizeBytes: 0 }, 'directory'),
    ])
    expect(await pending).toEqual([])
    flow.draftId.value = 'draft-1'
    expect(flow.resources.resources.value).toEqual([])
    expect(flow.errors.map(String)).toEqual(['Error: Local reference rejected'])
  })

  it('removes the entire provisional drop when a folder is identified only after host inspection', async () => {
    const flow = await mountFlow(true)
    getFilePath.mockImplementation(file => `/host/${file.name}`)
    flow.api.accept = async input => input.resources.map(metadata => desktopResource(input.draftId, metadata, metadata.name === 'folder' ? 'directory' : 'file'))
    flow.drop([new File(['ok'], 'file'), new File([], 'folder')])
    flow.editor.commands.insertContent('keep this text')
    await flow.resources.whenAccepted()
    await nextTick()
    expect(flow.errors.map(String)).toEqual(['Error: Local reference rejected'])
    expect(flow.resources.resources.value).toEqual([])
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(flow.editor.getText()).toBe('keep this text')
  })
})

describe('pasted text attachments', () => {
  beforeEach(() => {
    vi.stubGlobal('File', NodeFile)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stores the exact original, tracks the insertion position and restores in one undoable edit', async () => {
    const flow = await mountFlow()
    const text = `  heading\t中文\r\n\r\n${'x'.repeat(1501)}\r\n`
    flow.editor.commands.insertContent('before after')
    flow.editor.commands.setTextSelection(8)
    const parsed: string[] = []
    flow.editor.view.setProps({ transformPastedHTML: (html) => {
      parsed.push(html)
      return html
    } })
    flow.pasteText(text, '<pre>alternate formatted representation</pre>')
    expect(parsed).toEqual([])
    expect(flow.editor.getText()).toBe(`before ${text.replaceAll('\r\n', '\n')}after`)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    flow.editor.commands.setTextSelection(flow.editor.state.doc.content.size - 1)
    flow.editor.commands.insertContent('!')
    flow.accepting.resolve()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(getChatComposerResourceIds(flow.content.value)).toHaveLength(1))
    const id = getChatComposerResourceIds(flow.content.value)[0]!
    expect(flow.storedText.get(id)).toBe(text)
    expect(chatComposerDocumentToUserContent(flow.content.value).body[0]!.content).toEqual([
      { type: 'text', text: 'before ' },
      { type: 'resource_ref', resourceId: id },
      { type: 'text', text: 'after!' },
    ])
    flow.pasteTextAsAttachment.value = false
    expect(flow.composer.pastedText.open(id)).toBe(true)
    expect(flow.composer.pastedText.preview.value?.text).toBe(text)
    flow.composer.pastedText.restore()
    expect(flow.editor.getText()).toBe(`before ${text.replaceAll('\r\n', '\n')}after!`)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    flow.editor.commands.undo()
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([id])
  })

  it.each(['accept', 'complete'] as const)('keeps the full editable text when %s fails', async (operation) => {
    const flow = await mountFlow()
    vi.spyOn(flow.api, operation).mockRejectedValueOnce(new Error('import interrupted'))
    const text = `${' '.repeat(1501)}\nend`
    flow.pasteText(text)
    flow.accepting.resolve()
    flow.uploading.resolve()
    await flow.resources.whenAccepted()
    expect(flow.errors).toHaveLength(1)
    expect(flow.editor.getText()).toBe(text)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
  })

  it('only converts text above the thresholds when the current preference is enabled', async () => {
    const flow = await mountFlow()
    flow.accepting.resolve()
    flow.uploading.resolve()
    for (const text of ['a'.repeat(1500), 'line\n'.repeat(19)]) {
      flow.editor.commands.clearContent()
      flow.pasteText(text)
      await flow.resources.whenAccepted()
      expect(flow.records.size).toBe(0)
      expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
    }

    const text = '中'.repeat(1501)
    flow.pasteTextAsAttachment.value = false
    flow.editor.commands.clearContent()
    flow.pasteText(text)
    await flow.resources.whenAccepted()
    expect(flow.editor.getText()).toBe(text)
    expect(flow.records.size).toBe(0)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])

    flow.pasteTextAsAttachment.value = true
    flow.editor.commands.clearContent()
    flow.pasteText(text)
    await vi.waitFor(() => expect(getChatComposerResourceIds(flow.content.value)).toHaveLength(1))
    expect([...flow.storedText.values()]).toEqual([text])
  })

  it.each(['edit', 'undo', 'draft', 'preference'] as const)('ignores a late import after %s invalidates the paste', async (action) => {
    const flow = await mountFlow()
    const text = 'original'.repeat(220)
    flow.pasteText(text)
    if (action === 'edit') {
      flow.editor.commands.insertContentAt(2, 'changed')
    }
    else if (action === 'undo') {
      flow.editor.commands.undo()
    }
    else if (action === 'draft') {
      flow.draftId.value = 'draft-2'
    }
    else {
      flow.pasteTextAsAttachment.value = false
      flow.pasteTextAsAttachment.value = true
    }
    const expected = flow.editor.getText()
    flow.accepting.resolve()
    flow.uploading.resolve()
    await flow.resources.whenAccepted()
    await nextTick()
    expect(flow.editor.getText()).toBe(expected)
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([])
  })

  it('keeps consecutive pastes distinct and undoes folding back to the original text', async () => {
    const flow = await mountFlow()
    const first = 'first\n'.repeat(20)
    const second = 'second\n'.repeat(20)
    flow.pasteText(first)
    flow.pasteText(second)
    flow.accepting.resolve()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(getChatComposerResourceIds(flow.content.value)).toHaveLength(2))
    const ids = getChatComposerResourceIds(flow.content.value)
    expect(ids.map(id => flow.storedText.get(id))).toEqual([first, second])
    flow.editor.commands.undo()
    expect(getChatComposerResourceIds(flow.content.value)).toEqual([ids[0]])
    flow.editor.commands.undo()
    expect(flow.editor.getText()).toBe(first + second)
  })

  it('does not expose an old preview after switching drafts while its read is pending', async () => {
    const flow = await mountFlow()
    const reading = deferred<string>()
    vi.spyOn(flow.api, 'readText').mockReturnValueOnce(reading.promise)
    flow.records.set('restored', { resourceId: 'restored', draftId: 'draft-1', name: 'pasted.txt', nameSource: 'clipboard', kind: 'text', mimeType: 'text/plain', sizeBytes: 100, state: 'ready', attachmentId: 'text', previewUrl: null })
    await flow.resources.restore('draft-1')
    flow.content.value = userContentToChatComposerDocument({ version: 1, body: [{ type: 'paragraph', content: [{ type: 'resource_ref', resourceId: 'restored' }] }], panelResourceIds: [] })
    await nextTick()
    flow.composer.pastedText.open('restored')
    flow.draftId.value = 'draft-2'
    reading.resolve('private draft one')
    await nextTick()
    expect(flow.composer.pastedText.preview.value).toBeNull()
  })
})

describe('composer resource flow', () => {
  it('merges selected resources without losing another owner’s concurrent addition or an eventual removal', async () => {
    const flow = await mountFlow()
    const select = flow.api.selectSources
    const reply = deferred<readonly BuddyComposerResource[]>()
    const source = { bindingId: 'binding-1', relativePath: 'notes.txt', spaceId: 'space-1' }
    flow.api.selectSources = async (input, previous) => {
      const resources = await select(input, previous)
      flow.changes.fire({ revision: 1, draftIds: [input.draftId], createdResourceIds: resources.map(item => item.resourceId) })
      return reply.promise
    }
    const pending = flow.resources.selectSources([source, { ...source, relativePath: 'next.txt' }], 'draft-1', [])
    await nextTick()
    const own = [...flow.records.values()]
    expect(own).toHaveLength(2)
    const other = { ...own[0]!, resourceId: 'other' }
    flow.records.set(other.resourceId, other)
    flow.changes.fire({ revision: 2, draftIds: ['draft-1'], createdResourceIds: ['other'] })
    reply.resolve(own)
    const ids = await pending
    await vi.waitFor(() => expect(flow.resources.resources.value.map(entry => entry.resource.resourceId)).toEqual([...ids, 'other']))
    flow.records.delete(ids[0]!)
    flow.changes.fire({ revision: 3, draftIds: ['draft-1'] })
    await vi.waitFor(() => expect(flow.resources.resources.value.map(entry => entry.resource.resourceId)).toEqual([ids[1], 'other']))
  })

  it('reconciles owner notifications while fencing older reads and post-disposal delivery', async () => {
    const flow = await mountFlow()
    const stale = deferred<readonly BuddyComposerResource[]>()
    vi.spyOn(flow.api, 'list').mockImplementationOnce(() => stale.promise)
    flow.changes.fire({ revision: 1, draftIds: ['draft-1'] })
    await Promise.resolve()
    const resource: BuddyComposerResource = { resourceId: 'imported', draftId: 'draft-1', name: 'notes.txt', mimeType: 'text/plain', kind: 'text', sizeBytes: 1, state: 'failed', errorCode: 'IMPORT_FAILED' }
    flow.records.set(resource.resourceId, resource)
    flow.changes.fire({ revision: 2, draftIds: ['draft-1'] })
    stale.resolve([])
    await vi.waitFor(() => expect(flow.resources.resources.value.map(entry => entry.resource.resourceId)).toEqual(['imported']))
    flow.records.clear()
    flow.changes.fire({ revision: 3, draftIds: ['draft-1'] })
    await vi.waitFor(() => expect(flow.resources.resources.value).toEqual([]))
    flow.resources.dispose()
    flow.records.set(resource.resourceId, resource)
    flow.changes.fire({ revision: 4, draftIds: ['draft-1'] })
    await Promise.resolve()
    expect(flow.resources.resources.value).toEqual([])
  })

  it('keeps selection identity and deduplication through inline reuse, removal, undo and a restored panel-only draft', async () => {
    const flow = await mountFlow()
    const quote = { id: 'quoted', text: 'Frozen reply', textOffset: 0, source: { conversationId: 'conversation-1', branchId: 'branch-1', messageId: 'message-1', role: 'assistant' as const, runId: 'run-1' } }
    flow.editor.commands.insertContent('Keep all my text')
    flow.editor.commands.setTextSelection({ from: 1, to: 5 })
    expect(flow.composer.addQuote(quote)).toBe('added')
    expect(flow.draftId.value).toBe('draft-1')
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).body[0]!.content.filter(node => node.type === 'text').map(node => node.text).join('')).toBe('Keep all my text')
    flow.editor.commands.setTextSelection(flow.editor.state.doc.content.size - 1)
    flow.editor.commands.insertContent('@')
    flow.composer.activeTrigger.value = { kind: 'mention', query: '' }
    const candidate = flow.composer.suggestions.value.find(({ option }) => option.kind === 'quoteReference')!.option
    flow.composer.selectSuggestion(candidate)
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-quote-reference"]')).toHaveLength(2)
    expect(flow.composer.materials.value).toHaveLength(1)
    flow.composer.removeMaterial(flow.composer.materials.value[0]!)
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-quote-reference"]')).toHaveLength(0)
    expect(flow.composer.quotes.value).toEqual([])
    flow.editor.commands.undo()
    expect(flow.composer.quotes.value).toEqual([quote])
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-quote-reference"]')).toHaveLength(2)
    const positions: number[] = []
    flow.editor.state.doc.descendants((node, position) => {
      if (node.type.name === 'chatQuoteReference')
        positions.push(position)
    })
    for (const position of positions.toReversed()) flow.editor.commands.deleteRange({ from: position, to: position + 1 })
    const saved = chatComposerDocumentToUserContent(flow.editor.getJSON())
    expect(saved.quotes).toEqual([quote])
    flow.content.value = userContentToChatComposerDocument(saved)
    await nextTick()
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-quote-reference"]')).toHaveLength(0)
    expect(flow.composer.materials.value).toHaveLength(1)
    expect(flow.records.size).toBe(0)
    expect(flow.composer.addQuote({ ...quote, id: 'second', textOffset: 20 })).toBe('added')
    expect(flow.composer.addQuote({ ...quote, id: 'duplicate' })).toBe('duplicate')
    expect(flow.composer.quotes.value).toEqual([quote, { ...quote, id: 'second', textOffset: 20 }])
  })

  it('undoes an externally added resource excerpt together with its inline placement without losing the previous draft', async () => {
    const flow = await mountFlow()
    flow.editor.commands.insertContent('Keep latest draft')
    flow.composer.addQuote({ id: 'external', text: 'Frozen reply', source: { conversationId: 'conversation-1', branchId: 'branch-1', messageId: 'message-1', role: 'assistant', runId: 'run-1' } })
    const before = chatComposerDocumentToUserContent(flow.editor.getJSON())
    const fileQuote = { id: 'external', text: 'Frozen file excerpt', source: { kind: 'file' as const, title: 'notes.md', file: { spaceId: 'space', directoryId: 'directory', revision: 1, path: 'notes.md' }, format: 'markdown' as const } }
    flow.content.value = userContentToChatComposerDocument(appendBuddyResourceQuote(before, fileQuote).content)
    await nextTick()
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-quote-reference"]')).toHaveLength(2)
    flow.editor.commands.undo()
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON())).toEqual(before)
    flow.editor.commands.redo()
    expect(flow.composer.resourceQuotes.value).toEqual([fileQuote])
    expect(flow.composer.materials.value.map(material => material.kind)).toEqual(['message_quote', 'resource_quote'])
    flow.composer.activeTrigger.value = { kind: 'mention', query: '' }
    const candidates = flow.composer.suggestions.value.filter(({ option }) => option.kind === 'quoteReference')
    expect(new Set(candidates.map(({ option }) => option.value)).size).toBe(2)
  })

  it('rejects overflowing quotes without altering the editor or accepted snapshots', async () => {
    const flow = await mountFlow()
    const source = { conversationId: 'conversation-1', branchId: 'branch-1', messageId: 'message-1', role: 'assistant' as const, runId: 'run-1' }
    for (let index = 0; index < 16; index++)
      expect(flow.composer.addQuote({ id: `quote-${index}`, source, text: `snapshot ${index}` })).toBe('added')
    const document = flow.editor.getJSON()
    expect(flow.composer.addQuote({ id: 'overflow', source, text: 'new snapshot' })).toBe('limit')
    expect(flow.editor.getJSON()).toEqual(document)
    flow.composer.removeQuote('quote-0')
    const afterRemoval = flow.editor.getJSON()
    expect(flow.composer.addQuote({ id: 'oversized', source, text: 'a'.repeat(BUDDY_QUOTE_TEXT_LIMIT + 1) })).toBe('limit')
    expect(flow.editor.getJSON()).toEqual(afterRemoval)
    expect(flow.records.size).toBe(0)
  })

  it('hydrates chat and file snapshots without stealing focus and preserves them through send, editing and undo', async () => {
    const flow = await mountFlow()
    const quote = { id: 'quote-1', text: '    enabled: true\n\n', source: { conversationId: 'conversation-1', branchId: 'branch-1', messageId: 'message-1', role: 'assistant' as const, runId: 'run-1' } }
    const fileQuote = { id: 'file-quote', text: '    frozen excerpt\n', source: { kind: 'file' as const, title: 'notes.md', file: { spaceId: 'space', directoryId: 'directory', revision: 1, path: 'notes.md' }, format: 'markdown' as const } }
    const focus = document.activeElement
    flow.content.value = userContentToChatComposerDocument({ ...chatComposerDocumentToUserContent(flow.editor.getJSON()), resourceQuotes: [fileQuote], quotes: [quote] })
    await nextTick()
    expect(document.activeElement).toBe(focus)
    expect(flow.composer.resourceQuotes.value).toEqual([fileQuote])
    expect(flow.composer.canSubmit.value).toBe(true)
    flow.composer.submit()
    expect(flow.sent).toHaveBeenCalledWith(expect.objectContaining({ userContent: expect.objectContaining({ resourceQuotes: [fileQuote], quotes: [quote] }) }))
    expect(flow.editor.getText()).toBe('')
    expect(flow.records.size).toBe(0)
    const saved = chatComposerDocumentToUserContent(flow.content.value)
    expect(saved.quotes).toEqual([quote])
    flow.editor.commands.insertContent('question')
    flow.editor.commands.undo()
    expect(chatComposerDocumentToUserContent(flow.editor.getJSON()).quotes).toEqual([quote])
    flow.editor.commands.redo()
    flow.composer.removeResourceQuote(fileQuote.id)
    expect(flow.composer.resourceQuotes.value).toEqual([])
    expect(flow.editor.getText()).toBe('question')
    flow.editor.commands.undo()
    expect(flow.composer.resourceQuotes.value).toEqual([fileQuote])
    flow.composer.removeQuote(quote.id)
    expect(flow.composer.quotes.value).toEqual([])
    flow.editor.commands.undo()
    expect(flow.composer.quotes.value).toEqual([quote])
    flow.content.value = userContentToChatComposerDocument({ ...saved, quotes: [{ ...quote, id: 'restored' }] })
    await nextTick()
    expect(flow.composer.quotes.value[0]?.id).toBe('restored')
    flow.editor.setEditable(false)
    expect(flow.composer.addQuote({ ...quote, text: 'new quote' })).toBe('unavailable')
    expect(flow.composer.quotes.value).toHaveLength(1)
  })

  it('shows both references and cards immediately; completion never changes selection or undo history', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    const ids = getChatComposerResourceIds(flow.editor.getJSON())
    await nextTick()
    expect(ids).toHaveLength(2)
    expect(flow.composer.canSubmit.value).toBe(false)
    expect(flow.storedFiles.size).toBe(0)
    flow.editor.commands.insertContent('later text')
    const selection = flow.editor.state.selection.toJSON()
    flow.accepting.resolve()
    await flow.resources.whenAccepted()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(flow.composer.canSubmit.value).toBe(true))
    expect(flow.editor.state.selection.toJSON()).toEqual(selection)
    flow.editor.commands.undo()
    expect(flow.editor.getText()).not.toContain('later text')
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(ids)
    flow.editor.commands.undo()
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(flow.editor.state.doc.attrs.panelResourceIds).toEqual([])
    flow.editor.commands.redo()
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual(ids)
    expect(flow.storedFiles.size).toBe(2)
  })

  it('removes a card and all inline appearances in one undoable edit while deleting an inline occurrence retains independent attachments', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    const [first, second] = getChatComposerResourceIds(flow.editor.getJSON())
    flow.composer.removeResource(first!)
    expect(flow.editor.state.doc.attrs.panelResourceIds).toEqual([second])
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([second])
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]')).toHaveLength(1)
    flow.editor.commands.undo()
    expect(flow.editor.state.doc.attrs.panelResourceIds).toEqual([first, second])
    flow.editor.commands.deleteRange({ from: 1, to: 2 })
    expect(flow.editor.state.doc.attrs.panelResourceIds).toEqual([first, second])
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]')).toHaveLength(1)
    flow.accepting.resolve()
    flow.uploading.resolve()
    await flow.resources.whenAccepted()
  })

  it('derives a single reference card from repeated inline occurrences and restores its lifetime with undo', async () => {
    const flow = await mountFlow()
    const id = await flow.resources.selectSource({ bindingId: 'binding-1', relativePath: 'notes.txt', spaceId: 'space-1' })
    flow.editor.commands.insertContent([
      { attrs: { resourceId: id }, type: 'chatResourceReference' },
      { text: ' plus ', type: 'text' },
      { attrs: { resourceId: id }, type: 'chatResourceReference' },
    ])
    await nextTick()
    expect(flow.root.querySelectorAll('.composer-resource-strip__card')).toHaveLength(1)
    flow.editor.commands.deleteRange({ from: 1, to: 2 })
    await nextTick()
    expect(flow.root.querySelectorAll('.composer-resource-strip__card')).toHaveLength(1)
    const last = flow.editor.state.doc.firstChild!.nodeSize - 2
    flow.editor.commands.deleteRange({ from: last, to: last + 1 })
    await nextTick()
    expect(flow.root.querySelectorAll('.composer-resource-strip__card')).toHaveLength(0)
    expect(flow.editor.getText()).toBe(' plus ')
    flow.editor.commands.undo()
    await nextTick()
    expect(flow.root.querySelectorAll('.composer-resource-strip__card')).toHaveLength(1)
    flow.composer.removeResource(id!)
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(flow.editor.getText()).toBe(' plus ')
    flow.editor.commands.undo()
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([id])
  })

  it('removes a rejected provisional batch without losing later typing or resurrecting invalid IDs on redo', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    flow.editor.commands.insertContent('keep this text')
    flow.accepting.reject(new Error('Metadata rejected'))
    await vi.waitFor(() => expect(flow.errors).toHaveLength(1))
    expect(flow.editor.getText()).toBe('keep this text')
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    flow.editor.commands.undo()
    flow.editor.commands.undo()
    flow.editor.commands.redo()
    flow.editor.commands.redo()
    expect(getChatComposerResourceIds(flow.editor.getJSON())).toEqual([])
    expect(flow.editor.getText()).toBe('keep this text')
  })

  it('keeps import results bound to their originating draft after navigation', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    const ids = getChatComposerResourceIds(flow.editor.getJSON())
    flow.draftId.value = 'draft-2'
    flow.accepting.resolve()
    await flow.resources.whenAccepted()
    flow.uploading.resolve()
    await vi.waitFor(() => expect(flow.storedFiles.size).toBe(2))
    expect(flow.resources.resources.value).toEqual([])
    flow.draftId.value = 'draft-1'
    expect(flow.resources.resources.value.map(entry => entry.resource.resourceId)).toEqual(ids)
  })

  it('keeps same-draft cut/paste identity while external and cross-draft paste use readable text', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    flow.accepting.resolve()
    flow.uploading.resolve()
    await flow.resources.whenAccepted()
    const [first] = getChatComposerResourceIds(flow.editor.getJSON())
    flow.editor.commands.setTextSelection({ from: 1, to: 2 })
    const data = new Map<string, string>()
    const clipboardData = { files: [], getData: (type: string) => data.get(type) ?? '', setData: (type: string, value: string) => data.set(type, value) }
    function clipboardEvent(type: string) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: clipboardData })
      return event
    }
    flow.editor.view.dom.dispatchEvent(clipboardEvent('cut'))
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]')).toHaveLength(1)
    expect(flow.editor.state.doc.attrs.panelResourceIds).toContain(first)
    expect(data.get('text/plain')).toBe('[Image #1]')
    expect(data.get('text/html')).not.toContain(first)
    flow.editor.view.dom.dispatchEvent(clipboardEvent('paste'))
    expect(flow.editor.state.doc.firstChild!.firstChild!.attrs.resourceId).toBe(first)
    expect(flow.editor.view.dom.querySelectorAll('[data-type="chat-resource-reference"]')).toHaveLength(2)

    const other = await mountFlow()
    other.draftId.value = 'draft-2'
    other.editor.view.dom.dispatchEvent(clipboardEvent('paste'))
    expect(getChatComposerResourceIds(other.editor.getJSON())).toEqual([])
    expect(other.editor.getText()).toBe('[Image #1]')
    expect(other.storedFiles.size).toBe(0)
    const nextSession = await mountFlow()
    expect(nextSession.draftId.value).toBe(flow.draftId.value)
    nextSession.editor.view.dom.dispatchEvent(clipboardEvent('paste'))
    expect(getChatComposerResourceIds(nextSession.editor.getJSON())).toEqual([])
    expect(nextSession.editor.getText()).toBe('[Image #1]')
  })

  it('keeps a failed inline-only resource visible and removes all of its placements', async () => {
    const flow = await mountFlow()
    flow.pasteImages()
    const [first] = getChatComposerResourceIds(flow.editor.getJSON())
    flow.composer.removePanelResource(first!)
    flow.accepting.resolve()
    flow.uploading.reject(new Error('upload failed'))

    await vi.waitFor(() => expect(flow.resources.resources.value[0]?.resource.state).toBe('failed'))
    expect(flow.composer.materials.value.filter(entry => entry.kind === 'resource').map(entry => entry.id)).toContain(first)

    flow.composer.removeResource(first!)

    expect(getChatComposerResourceIds(flow.editor.getJSON())).not.toContain(first)
    expect(flow.editor.state.doc.attrs.panelResourceIds).not.toContain(first)
  })
})
