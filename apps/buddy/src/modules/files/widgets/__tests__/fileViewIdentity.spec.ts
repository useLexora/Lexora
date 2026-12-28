// @vitest-environment jsdom
import type { LocalChatApi } from '@buddy-electron/shared/localChatApi'
import type { LocalSpaceFilePreview } from '@buddy-shared/spaces/spaceFileApi'
import type { TextModelPool } from '@/workbench/browser/TextModelPool'
import type { WorkbenchContext } from '@/workbench/browser/workbenchContext'
import type { ResourceRef } from '@/workbench/common/workbench'
import type { WorkingCopyProvider } from '@/workbench/services/WorkingCopyService'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, provide, shallowRef } from 'vue'
import { WorkingCopyAutoSave } from '@/app/workbench/WorkingCopyAutoSave'
import { TextEditorPool } from '@/workbench/browser/TextEditorPool'
import { workbenchKey } from '@/workbench/browser/workbenchContext'
import { resourceKey } from '@/workbench/common/workbench'
import { workbenchLabels } from '@/workbench/common/workbenchLabels'
import { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { WorkbenchController } from '@/workbench/services/WorkbenchController'
import { WorkingCopyService } from '@/workbench/services/WorkingCopyService'
import DesktopFileEditor from '../DesktopFileEditor.vue'
import DesktopFilePreview from '../DesktopFilePreview.vue'

vi.mock('naive-ui', async (importOriginal) => {
  const { defineComponent, h } = await import('vue')
  return {
    ...await importOriginal<typeof import('naive-ui')>(),
    useMessage: () => ({ success: vi.fn(), info: vi.fn(), warning: vi.fn() }),
    NButton: defineComponent({ props: ['disabled', 'loading'], setup: (props, { slots }) => () => h('button', { disabled: props.disabled || props.loading }, slots.default?.()) }),
    NTooltip: defineComponent({ setup: (_, { slots }) => () => h('div', [slots.trigger?.(), slots.default?.()]) }),
    NIcon: defineComponent({ setup: () => () => h('i') }),
    NSwitch: defineComponent({
      props: ['value', 'disabled', 'themeOverrides'],
      emits: ['update:value'],
      setup: (props, { emit }) => () => h('button', { 'role': 'switch', 'aria-checked': String(props.value), 'data-rail-width': props.themeOverrides?.railWidthSmall, 'data-rail-height': props.themeOverrides?.railHeightSmall, 'disabled': props.disabled, 'onClick': () => emit('update:value', !props.value) }),
    }),
  }
})
vi.mock('@/shared/ui/contributions/WorkbenchMenu.vue', () => ({ default: { render: () => null } }))
vi.mock('@/shared/ui/files/DesktopDocumentToolbar.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ setup: (_, { slots }) => () => h('header', slots.actions?.()) }) }
})
vi.mock('@/shared/ui/monaco/desktopMonaco', () => ({ observeDesktopMonacoTheme: () => () => {} }))
vi.mock('@/shared/ui/monaco/desktopMonacoLayout', () => ({ observeDesktopMonacoLayout: () => () => {} }))
vi.mock('@/shared/ui/markdown/DesktopMarkdownContent.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({
    props: ['content'],
    setup: props => () => h('pre', props.content),
  }) }
})

class Editor {
  readonly node = document.createElement('textarea')
  column = 1
  line = 1
  visibleStart = 1
  visibleEnd = 40
  disposed = 0
  revealed: number[] = []
  nearTopRevealed: number[] = []
  centerRevealed: number[] = []
  cursor?: (event: { position: { lineNumber: number, column: number } }) => void
  scroll?: () => void
  constructor(element: HTMLElement, text: string) {
    this.node.value = text
    element.append(this.node)
  }

  saveViewState() { return { column: this.column, line: this.line } }
  restoreViewState(state: { column: number, line?: number }) {
    this.line = state.line ?? 1
    this.column = state.column
    state.column = -1
  }

  getPosition() { return { lineNumber: this.line, column: this.column } }
  setPosition(position: { lineNumber: number, column: number }) {
    this.line = position.lineNumber
    this.column = position.column
  }

  setSelection() {}
  revealLineNearTop(line: number) {
    this.revealed.push(line)
    this.nearTopRevealed.push(line)
    this.visibleStart = line
    this.visibleEnd = line + 30
  }

  revealLineInCenter(line: number) {
    this.revealed.push(line)
    this.centerRevealed.push(line)
    this.visibleStart = line
    this.visibleEnd = line + 30
  }

  getVisibleRanges() {
    return [{ startLineNumber: this.visibleStart, endLineNumber: this.visibleEnd }]
  }

  onDidChangeCursorPosition(callback: (event: { position: { lineNumber: number, column: number } }) => void) {
    this.cursor = callback
    return { dispose: () => this.cursor = undefined }
  }

  onDidScrollChange(callback: () => void) {
    this.scroll = callback
    return { dispose: () => this.scroll = undefined }
  }

  updateOptions() {}
  layout() {}
  setModel(model: { text: string } | null) {
    this.column = 1
    this.line = 1
    this.node.value = model?.text ?? ''
  }

  move(column: number) {
    this.column = column
    this.cursor?.({ position: { lineNumber: this.line, column } })
  }

  moveLine(line: number, column = 1) {
    this.line = line
    this.column = column
    if (line < this.visibleStart)
      this.visibleStart = line
    if (line > this.visibleEnd)
      this.visibleEnd = line
    this.cursor?.({ position: { lineNumber: line, column } })
  }

  scrollVisible(start: number, end = start + 39) {
    this.visibleStart = start
    this.visibleEnd = end
    this.scroll?.()
  }

  dispose() {
    this.disposed++
    this.node.remove()
  }
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
function resource(path: string, revision = 1): ResourceRef {
  return { scheme: 'file', id: JSON.stringify(['directory', revision, path]), data: { spaceId: 'space', directoryId: 'directory', revision, path } }
}
function preview(text: string): LocalSpaceFilePreview {
  return { kind: 'text', text, sizeBytes: text.length, imageUrl: null }
}
async function mount(options: { deferredFirst?: boolean, preview?: boolean, readFile?: LocalChatApi['spaces']['readFile'], readDocument?: WorkingCopyProvider['read'], autoSave?: boolean, visible?: boolean, recovered?: boolean, save?: WorkingCopyProvider['save'], duplicate?: boolean } = {}) {
  const registry = new ContributionRegistry()
  registry.register('files', (scope) => {
    scope.view({ id: 'files.editor', renderer: 'files.editor', label: 'File', locations: ['main'], multiple: true, supports: () => true })
    scope.configuration({ id: 'files.autoSave', defaultValue: 'afterDelay', validate: value => value === 'off' || value === 'afterDelay' })
  })
  const controller = new WorkbenchController(registry)
  const id = (await controller.open(resource('first.md'), 'first.md'))!
  controller.updateView(id, { state: { mode: options.preview ? 'preview' : 'edit' } })
  const view = shallowRef(controller.layout.views[id]!)
  const subscription = controller.onDidChangeLayout(() => view.value = controller.layout.views[id]!)
  const copies = new WorkingCopyService({ read: options.readDocument ?? (async value => ({ text: String(value.data.path), etag: 'version' })), save: options.save ?? (async (_, value) => ({ status: 'saved', document: value })) })
  const autoSave = options.autoSave ? new WorkingCopyAutoSave(copies, controller.configuration) : undefined
  if (options.recovered) {
    const target = resource('first.md')
    copies.restore([{ key: resourceKey(target), resource: JSON.parse(JSON.stringify(target)), text: 'recovered draft', baseText: 'first.md', etag: 'version', savedAt: '2026-10-21T00:00:00Z' }])
  }
  autoSave?.start()
  const editors: Editor[] = []
  const editorOptions: Array<Record<string, unknown>> = []
  const editorPool = new TextEditorPool()
  const visible = shallowRef(options.visible ?? true)
  const leases: Array<{ resource: ResourceRef, releases: number }> = []
  const resume = Promise.withResolvers<void>()
  const models = { acquire: async (resource: ResourceRef) => {
    const held = { resource, releases: 0 }
    leases.push(held)
    if (options.deferredFirst && leases.length === 1)
      await resume.promise
    return {
      model: { text: String(resource.data.path) },
      release: () => held.releases++,
      monaco: { editor: { create: (element: HTMLElement, options: Record<string, unknown>) => {
        const editor = new Editor(element, String(resource.data.path))
        editors.push(editor)
        editorOptions.push(options)
        return editor
      } } },
    }
  } } as unknown as TextModelPool
  const files = { readFile: options.readFile ?? (async () => preview('first')) } as LocalChatApi['spaces']
  const element = document.createElement('div')
  document.body.append(element)
  const errors: unknown[] = []
  const app = createApp({ setup() {
    provide(workbenchKey, { controller, copies, autoSave, labels: shallowRef(workbenchLabels('en-US')) } as WorkbenchContext)
    return () => options.preview
      ? h(DesktopFilePreview, { view: view.value, files, language: 'en-US', writeClipboardText: async () => {}, visible: options.visible ?? false })
      : h('div', Array.from({ length: options.duplicate ? 2 : 1 }, (_, key) => h(DesktopFileEditor, { key, view: view.value, models, editors: editorPool, language: 'en-US', writeClipboardText: async () => {}, visible: visible.value })))
  } })
  app.config.errorHandler = error => errors.push(error)
  app.mount(element)
  cleanups.push(async () => {
    app.unmount()
    autoSave?.dispose()
    editorPool.dispose()
    subscription.dispose()
    await controller.dispose()
    await copies.dispose()
    element.remove()
    expect(errors).toEqual([])
  })
  return { controller, copies, autoSave, editors, editorOptions, leases, resume, element, id, visible }
}

describe('file view semantic identity', () => {
  it.each(['FILE_NOT_FOUND', 'LOCAL_CHAT_OPERATION_FAILED'])('renders %s preview failures and recovers through retry', async (code) => {
    let restored = false
    const f = await mount({ preview: true, readFile: async () => {
      if (!restored)
        throw new Error(`Error invoking remote method: Error: LEXORA_LOCAL_CHAT_ERROR:${code}:0`)
      return preview('restored preview')
    } })
    const labels = workbenchLabels('en-US')
    await vi.waitFor(() => expect(f.element.querySelector('[role="alert"]')?.textContent).toContain(code === 'FILE_NOT_FOUND' ? labels.fileMissing : labels.failed))
    restored = true
    f.element.querySelector<HTMLButtonElement>('.file-preview__retry')!.click()
    await vi.waitFor(() => expect(f.element.textContent).toContain('restored preview'))
    expect(f.element.querySelector('[role="alert"]')).toBeNull()
  })

  it('shows a missing document without discarding edits and clears the error after external recovery', async () => {
    let missing = false
    let document = { text: 'original', etag: 'a' }
    const f = await mount({ readDocument: async () => {
      if (missing)
        throw new Error('LEXORA_LOCAL_CHAT_ERROR:FILE_NOT_FOUND:0')
      return document
    } })
    const target = f.controller.layout.views[f.id]!.resource
    await vi.waitFor(() => expect(f.copies.get(target)?.etag).toBe('a'))
    f.copies.edit(target, 'local edits')
    missing = true
    await f.copies.refresh(target)
    await nextTick()
    expect(f.element.querySelector('.file-editor__error')?.textContent).toContain(workbenchLabels('en-US').fileMissing)
    expect(f.copies.get(target)).toMatchObject({ text: 'local edits', dirty: true })
    missing = false
    document = { text: 'restored disk', etag: 'b' }
    await f.copies.refresh(target)
    await nextTick()
    expect(f.element.querySelector('.file-editor__error')).toBeNull()
    expect(f.copies.get(target)).toMatchObject({ text: 'local edits', dirty: true, conflict: document, error: null })
  })

  it('retries an initially missing document and removes the error when the file returns', async () => {
    let missing = true
    const f = await mount({ readDocument: async () => {
      if (missing)
        throw new Error('LEXORA_LOCAL_CHAT_ERROR:FILE_NOT_FOUND:0')
      return { text: 'restored document', etag: 'a' }
    } })
    await vi.waitFor(() => expect(f.element.querySelector('.file-editor__error')?.textContent).toContain(workbenchLabels('en-US').fileMissing))
    missing = false
    f.element.querySelector<HTMLButtonElement>('.file-editor__error button')!.click()
    await vi.waitFor(() => expect(f.element.querySelector('.file-editor__error')).toBeNull())
    expect(f.copies.get(f.controller.layout.views[f.id]!.resource)).toMatchObject({ text: 'restored document', error: null })
  })

  it('keeps the editor and its input through cursor persistence and layout state snapshots', async () => {
    const f = await mount()
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const editor = f.editors[0]!
    editor.node.value = 'ongoing input'
    editor.move(5)
    await vi.waitFor(() => expect(f.controller.layout.views[f.id]!.state.editor).toEqual({ column: 5, line: 1 }))
    f.controller.updateView(f.id, { title: 'renamed.md', state: { ...f.controller.layout.views[f.id]!.state, wrap: true } })
    await nextTick()
    expect(f.element.querySelector('textarea')).toBe(editor.node)
    expect(editor.node.value).toBe('ongoing input')
  })

  it('does not write an old editor state into a rebound resource or freeze Monaco input', async () => {
    const f = await mount()
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const old = f.editors[0]!
    old.move(55)
    f.controller.updateView(f.id, { resource: resource('second.md', 2), state: { mode: 'edit', editor: { column: 7 } } })
    await vi.waitFor(() => expect(f.element.querySelector('textarea')?.value).toBe('second.md'))
    const current = f.editors[0]!
    expect(current).toBe(old)
    expect(current.column).toBe(7)
    expect(old.disposed).toBe(0)
    expect(f.leases[0]!.releases).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(f.controller.layout.views[f.id]!.state.editor).toEqual({ column: 7 })
    expect(current.node.isConnected).toBe(true)
    expect(current.disposed).toBe(0)
  })

  it('keeps markdown preview scroll and editor cursor line aligned across mode switches', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => `Line ${index + 1}`).join('\n')
    const f = await mount({ readDocument: async () => ({ text: lines, etag: 'a' }) })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    await vi.waitFor(() => expect(f.copies.get(resource('first.md'))?.text).toBe(lines))
    const editor = f.editors[0]!
    const viewState = () => f.controller.layout.views[f.id]!.state
    const decorate = (article: HTMLElement) => {
      Object.defineProperty(article, 'scrollHeight', { configurable: true, get: () => 1_252 })
      Object.defineProperty(article, 'clientHeight', { configurable: true, get: () => 400 })
      Object.defineProperty(article, 'scrollWidth', { configurable: true, get: () => 800 })
      Object.defineProperty(article, 'clientWidth', { configurable: true, get: () => 800 })
      article.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    }
    f.controller.updateView(f.id, { state: { ...viewState(), mode: 'preview' } })
    await nextTick()
    await nextTick()
    const preview = f.element.querySelector<HTMLElement>('.desktop-document-content__markdown')!
    decorate(preview)
    await vi.waitFor(() => expect(viewState().previewScrollTop).toBe(0), { timeout: 2_500 })
    preview.scrollTop = 300
    preview.dispatchEvent(new Event('scroll'))
    await vi.waitFor(() => expect(viewState().previewScrollTop).toBe(300))

    f.controller.updateView(f.id, { state: { ...viewState(), mode: 'edit' } })
    await vi.waitFor(() => expect(editor.revealed.at(-1)).toBe(22))
    expect(editor.nearTopRevealed.at(-1)).toBe(22)
    expect(editor.centerRevealed).toEqual([])
    expect(f.editorOptions.at(-1)?.stickyScroll).toEqual({ enabled: false })
    editor.moveLine(10)
    await nextTick()
    f.controller.updateView(f.id, { state: { ...viewState(), mode: 'preview' } })
    await nextTick()
    await nextTick()
    const second = f.element.querySelector<HTMLElement>('.desktop-document-content__markdown')!
    expect(second).not.toBe(preview)
    decorate(second)
    const expectedTop = (10 - 1) / (60 - 1) * (1_252 - 400)
    await vi.waitFor(() => expect(second.scrollTop).toBeCloseTo(expectedTop, 1), { timeout: 2_500 })
    await vi.waitFor(() => expect(viewState().previewScrollTop).toBeCloseTo(expectedTop, 1))
  })

  it('preserves the cursor column on a round trip and prioritizes search over the old preview position', async () => {
    const text = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}, some more text`).join('\n')
    const f = await mount({ readDocument: async () => ({ text, etag: 'a' }) })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const editor = f.editors[0]!
    const change = (mode: string, fileSelection?: { line: number, column: number, length: number }) =>
      f.controller.updateView(f.id, { state: { ...f.controller.layout.views[f.id]!.state, mode, fileSelection: fileSelection ?? null } })
    editor.moveLine(12, 9)
    await nextTick()
    change('preview')
    await vi.waitFor(() => expect(f.element.querySelector('article')).not.toBeNull())
    change('edit')
    await vi.waitFor(() => expect(editor.getPosition()).toEqual({ lineNumber: 12, column: 9 }))
    change('preview')
    await vi.waitFor(() => expect(f.element.querySelector('article')).not.toBeNull())
    editor.revealed.length = 0
    change('source', { line: 75, column: 6, length: 3 })
    await vi.waitFor(() => expect(editor.revealed.length).toBeGreaterThan(0))
    expect(editor.revealed).toEqual([75])
  })

  it('uses the editor visible range when the cursor scrolled out of view', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => `Line ${index + 1}`).join('\n')
    const f = await mount({ readDocument: async () => ({ text: lines, etag: 'a' }) })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    await vi.waitFor(() => expect(f.copies.get(resource('first.md'))?.text).toBe(lines))
    const editor = f.editors[0]!
    const viewState = () => f.controller.layout.views[f.id]!.state
    editor.moveLine(5)
    editor.scrollVisible(40, 59)
    await nextTick()
    f.controller.updateView(f.id, { state: { ...viewState(), mode: 'preview' } })
    await nextTick()
    await nextTick()
    const preview = f.element.querySelector<HTMLElement>('.desktop-document-content__markdown')!
    Object.defineProperty(preview, 'scrollHeight', { configurable: true, get: () => 1_252 })
    Object.defineProperty(preview, 'clientHeight', { configurable: true, get: () => 400 })
    Object.defineProperty(preview, 'scrollWidth', { configurable: true, get: () => 800 })
    Object.defineProperty(preview, 'clientWidth', { configurable: true, get: () => 800 })
    preview.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    const expectedTop = (40 - 1) / (60 - 1) * (1_252 - 400)
    await vi.waitFor(() => expect(preview.scrollTop).toBeCloseTo(expectedTop, 1), { timeout: 2_500 })
  })

  it('detaches hidden editors and restores independent view state on reuse', async () => {
    const f = await mount()
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const editor = f.editors[0]!
    editor.move(19)
    f.visible.value = false
    await nextTick()
    expect(f.element.querySelector('textarea')).toBeNull()
    expect(f.leases[0]!.releases).toBe(1)
    expect(f.controller.layout.views[f.id]!.state.editor).toEqual({ column: 19, line: 1 })
    f.visible.value = true
    await vi.waitFor(() => expect(f.element.querySelector('textarea')).toBe(editor.node))
    expect(editor.column).toBe(19)
    expect(f.editors).toHaveLength(1)
    expect(f.leases.at(-1)!.releases).toBe(0)
  })

  it('releases a late model lease without removing the replacement editor', async () => {
    const f = await mount({ deferredFirst: true })
    await vi.waitFor(() => expect(f.leases).toHaveLength(1))
    f.controller.updateView(f.id, { resource: resource('second.md') })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const current = f.editors[0]!
    f.resume.resolve()
    await vi.waitFor(() => expect(f.leases[0]!.releases).toBe(1))
    expect(f.element.querySelector('textarea')).toBe(current.node)
    expect(current.node.value).toBe('second.md')
    expect(current.disposed).toBe(0)
    expect(f.leases.at(-1)!.releases).toBe(0)
  })

  it('refreshes a changed authorization target and ignores late preview failures', async () => {
    const first = Promise.withResolvers<LocalSpaceFilePreview>()
    const second = Promise.withResolvers<LocalSpaceFilePreview>()
    const readFile = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const f = await mount({ preview: true, readFile })
    const current = f.controller.layout.views[f.id]!
    f.controller.updateView(f.id, { resource: { ...current.resource, data: { ...current.resource.data, revision: 2 } } })
    second.resolve(preview('current authorized content'))
    await vi.waitFor(() => expect(f.element.textContent).toContain('current authorized content'))
    first.reject(new Error('LEXORA_LOCAL_CHAT_ERROR:FILE_NOT_FOUND:0'))
    await new Promise(resolve => setTimeout(resolve, 0))
    await nextTick()
    expect(f.element.textContent).toContain('current authorized content')
    expect(f.element.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('file editor auto-save controls', () => {
  it('shows the compact control only in edit mode and preserves its shared setting across modes', async () => {
    const f = await mount({ autoSave: true, visible: true, duplicate: true })
    await vi.waitFor(() => expect(document.querySelectorAll('[role="switch"]')).toHaveLength(2))
    const switches = () => [...document.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    await vi.waitFor(() => expect(switches()[0]!.disabled).toBe(false))
    expect(switches().map(value => value.getAttribute('aria-checked'))).toEqual(['true', 'true'])
    const first = switches()[0]!
    expect(first.getAttribute('aria-label')).toBe('Auto save')
    first.click()
    await nextTick()
    expect(switches().map(value => value.getAttribute('aria-checked'))).toEqual(['false', 'false'])
    for (const mode of ['preview', 'source']) {
      f.controller.updateView(f.id, { state: { mode } })
      await nextTick()
      expect(switches()).toHaveLength(0)
    }
    f.controller.updateView(f.id, { state: { mode: 'edit' } })
    await nextTick()
    expect(switches()).toHaveLength(2)
    expect(switches().map(value => value.getAttribute('aria-checked'))).toEqual(['false', 'false'])
  })

  it('cancels pending auto save when switched off and enables manual save only for unsaved changes', async () => {
    const save = vi.fn<WorkingCopyProvider['save']>(async (_, value) => ({ status: 'saved', document: value }))
    const f = await mount({ autoSave: true, visible: true, save })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    const manualSave = () => [...f.element.querySelectorAll<HTMLButtonElement>('header button')].find(value => value.getAttribute('aria-label') === 'Save')!
    expect(manualSave().disabled).toBe(true)
    vi.useFakeTimers()
    try {
      f.copies.edit(resource('first.md'), 'manual after switching off')
      await nextTick()
      f.element.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
      await nextTick()
      expect(f.autoSave!.enabled).toBe(false)
      expect(manualSave().disabled).toBe(false)
      await vi.advanceTimersByTimeAsync(1500)
      expect(save).not.toHaveBeenCalled()
      expect(f.copies.dirty(resource('first.md'))).toBe(true)
      manualSave().click()
      await vi.advanceTimersByTimeAsync(0)
      await nextTick()
      expect(save).toHaveBeenCalledTimes(1)
      expect(f.copies.dirty(resource('first.md'))).toBe(false)
      expect(manualSave().disabled).toBe(true)
      expect(f.autoSave!.enabled).toBe(false)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('shows recovery feedback and explicitly saves before resuming auto save', async () => {
    const save = vi.fn<WorkingCopyProvider['save']>(async (_, value) => ({ status: 'saved', document: value }))
    const f = await mount({ autoSave: true, visible: true, recovered: true, save })
    await vi.waitFor(() => expect(f.element.textContent).toContain('Unsaved changes recovered'))
    expect(save).not.toHaveBeenCalled()
    const resume = [...f.element.querySelectorAll('button')].find(value => value.textContent === 'Save and resume auto save')!
    resume.click()
    await vi.waitFor(() => expect(f.copies.dirty(resource('first.md'))).toBe(false))
    expect(save).toHaveBeenCalledTimes(1)
    expect(f.element.textContent).not.toContain('Unsaved changes recovered')
  })

  it('reports save errors as save errors with a working retry action, not a view loading failure', async () => {
    let fail = true
    const save = vi.fn<WorkingCopyProvider['save']>(async (_, value) => {
      if (fail)
        throw new Error('DISK_UNAVAILABLE')
      return { status: 'saved', document: value }
    })
    const f = await mount({ autoSave: true, visible: true, save })
    await vi.waitFor(() => expect(f.editors).toHaveLength(1))
    f.copies.edit(resource('first.md'), 'changed')
    await f.autoSave!.retry(resource('first.md'))
    await nextTick()
    expect(f.element.textContent).toContain('Auto save failed')
    expect(f.element.textContent).not.toContain('View failed to load')
    fail = false
    const retry = [...f.element.querySelectorAll('button')].find(value => value.textContent === 'Retry')!
    retry.click()
    await vi.waitFor(() => expect(f.copies.dirty(resource('first.md'))).toBe(false))
    expect(f.element.textContent).not.toContain('Auto save failed')
  })

  it('does not show an auto-save switch for a read-only preview', async () => {
    const f = await mount({ autoSave: true, preview: true, visible: true })
    await vi.waitFor(() => expect(f.element.textContent).toContain('first'))
    expect(document.querySelector('[role="switch"]')).toBeNull()
  })
})
