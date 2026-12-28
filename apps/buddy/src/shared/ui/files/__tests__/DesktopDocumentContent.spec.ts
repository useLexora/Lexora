// @vitest-environment jsdom
import type { App, ShallowRef } from 'vue'
import type { DocumentReadingPosition } from '../DesktopDocumentContent.vue'
import type { FileDocumentMode } from '../fileDocumentPresentation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, shallowReactive, shallowRef } from 'vue'
import DesktopDocumentContent from '../DesktopDocumentContent.vue'
import { resolvePreviewScrollTopForLine } from '../documentReadingPosition'

const markdownControl = vi.hoisted(() => ({
  defer: false,
  triggers: [] as Array<() => void>,
}))

const monacoControl = vi.hoisted(() => ({
  ready: null as ShallowRef<boolean> | null,
  revealed: [] as number[],
}))

vi.mock('@/shared/ui/markdown/DesktopMarkdownContent.vue', async () => {
  const { defineComponent, h, shallowRef } = await import('vue')
  return {
    default: defineComponent({
      props: ['content'],
      setup(props) {
        const ready = shallowRef(!markdownControl.defer)
        if (!ready.value) {
          markdownControl.triggers.push(() => {
            ready.value = true
          })
        }
        return () => {
          if (!ready.value)
            return h('div', { class: 'markdown-stub' })
          const lines = String(props.content ?? '').split('\n')
          const headings = []
          let line = 1
          for (const raw of lines) {
            const match = /^#{1,6}\s+(\S.*)$/.exec(raw)
            if (match)
              headings.push(h('h2', { 'data-line': line }, match[1]))
            line += 1
          }
          return h('div', { class: 'markdown-stub' }, headings)
        }
      },
    }),
  }
})

vi.mock('../DesktopMonacoFile.vue', async () => {
  const { computed, defineComponent, h, shallowRef } = await import('vue')
  return {
    default: defineComponent({
      props: ['viewState', 'language', 'text', 'path', 'wrap'],
      emits: ['viewState', 'line'],
      setup(_, { expose, emit }) {
        const ready = shallowRef(false)
        monacoControl.ready = ready
        expose({
          ready: computed(() => ready.value),
          revealLine(line: number) {
            if (!ready.value)
              return false
            monacoControl.revealed.push(line)
            emit('line', line)
            return true
          },
          reveal: () => true,
        })
        return () => h('div', { class: 'monaco-stub' })
      },
    }),
  }
})

vi.mock('@/shared/ui/media/BuddyImagePreview.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ setup: () => () => h('div') }) }
})
vi.mock('@/shared/ui/media/DesktopImagePreviewTrigger.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ setup: () => () => h('div') }) }
})
vi.mock('@/shared/ui/media/DesktopMediaPreview.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return { default: defineComponent({ setup: () => () => h('div') }) }
})

const LINE_HEIGHT = 20
const CLIENT_HEIGHT = 400
const CLIENT_WIDTH = 800
const PADDING_TOP = 20
const PADDING_BOTTOM = 32
const HEADING_LINES = [1, 21, 41, 61, 81]
const TOTAL_LINES = 121
const docText = Array.from({ length: TOTAL_LINES }, (_, index) => {
  const line = index + 1
  return HEADING_LINES.includes(line) ? `## Heading ${line}` : `Paragraph line ${line}`
}).join('\n')

function domRect(top: number): DOMRect {
  return { left: 0, top, right: CLIENT_WIDTH, bottom: top + CLIENT_HEIGHT, width: CLIENT_WIDTH, height: CLIENT_HEIGHT, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

interface Geometry {
  shiftAfterLine: number
  shift: number
  heightOverride: number | null
}

function baseHeight(geometry: Geometry): number {
  return geometry.heightOverride ?? PADDING_TOP + TOTAL_LINES * LINE_HEIGHT + PADDING_BOTTOM + geometry.shift
}
function headingTop(line: number, geometry: Geometry): number {
  return PADDING_TOP + (line - 1) * LINE_HEIGHT + (line > geometry.shiftAfterLine ? geometry.shift : 0)
}
function headingTops(geometry: Geometry): number[] {
  return HEADING_LINES.map(line => headingTop(line, geometry))
}

function decorate(root: HTMLElement, geometry: Geometry) {
  Object.defineProperty(root, 'scrollHeight', { configurable: true, get: () => baseHeight(geometry) })
  Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => CLIENT_HEIGHT })
  Object.defineProperty(root, 'scrollWidth', { configurable: true, get: () => CLIENT_WIDTH })
  Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => CLIENT_WIDTH })
  root.getBoundingClientRect = () => domRect(0)
  for (const heading of root.querySelectorAll<HTMLElement>('h2[data-line]')) {
    const line = Number(heading.dataset.line)
    heading.getBoundingClientRect = () => domRect(headingTop(line, geometry) - root.scrollTop)
  }
}

const frameCallbacks = new Map<number, FrameRequestCallback>()
let frameId = 0
let now = 10_000
const cleanups: Array<() => void> = []

function requestFrame(callback: FrameRequestCallback) {
  frameId += 1
  frameCallbacks.set(frameId, callback)
  return frameId
}
function cancelFrame(id: number) {
  frameCallbacks.delete(id)
}
function stepFrames(count: number) {
  for (let index = 0; index < count; index += 1) {
    now += 16
    const current = [...frameCallbacks.entries()]
    frameCallbacks.clear()
    for (const [, callback] of current)
      callback(now)
  }
}
async function stepFramesWithRender(count: number) {
  for (let index = 0; index < count; index += 1) {
    await nextTick()
    stepFrames(1)
  }
}

beforeEach(() => {
  markdownControl.defer = false
  markdownControl.triggers.length = 0
  monacoControl.ready = null
  monacoControl.revealed.length = 0
  frameCallbacks.clear()
  now = 10_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.stubGlobal('requestAnimationFrame', requestFrame)
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.restoreAllMocks()
})

interface Mounted {
  element: HTMLElement
  mode: ShallowRef<FileDocumentMode | null>
  activeLine: ShallowRef<number | null>
  text: ShallowRef<string>
  position: DocumentReadingPosition
  jumpLines: number[]
  positions: Array<Partial<DocumentReadingPosition>>
  headings: Array<number | null>
  article: () => HTMLElement | null
  document: () => InstanceType<typeof DesktopDocumentContent> | null
}

function mountDocument(options: { mode?: FileDocumentMode, text?: string, activeLine?: number | null, sourceSlot?: boolean, position?: DocumentReadingPosition } = {}): Mounted {
  const element = document.createElement('div')
  document.body.append(element)
  const mode = shallowRef<FileDocumentMode | null>(options.mode ?? 'preview')
  const activeLine = shallowRef<number | null>(options.activeLine ?? null)
  const text = shallowRef(options.text ?? docText)
  const position = shallowReactive<DocumentReadingPosition>({ ...options.position })
  const jumpLines: number[] = []
  const positions: Array<Partial<DocumentReadingPosition>> = []
  const headings: Array<number | null> = []
  let instance: InstanceType<typeof DesktopDocumentContent> | null = null
  const errors: unknown[] = []
  const app: App = createApp({
    render: () => h(DesktopDocumentContent, {
      ref: (value: unknown) => { instance = value as InstanceType<typeof DesktopDocumentContent> | null },
      mode: mode.value,
      activeLine: activeLine.value,
      name: 'doc.md',
      text: text.value,
      position,
      language: 'en-US',
      writeClipboardText: async () => {},
      onPosition: (change: Partial<DocumentReadingPosition>) => {
        positions.push(change)
        if (change.scrollTop !== undefined)
          position.scrollTop = change.scrollTop
        if (change.scrollLeft !== undefined)
          position.scrollLeft = change.scrollLeft
      },
      onJumpToLine: (line: number) => jumpLines.push(line),
      onActiveHeading: (index: number | null) => headings.push(index),
    }, options.sourceSlot === false ? undefined : { source: () => h('div', { 'data-testid': 'source-slot' }) }),
  })
  app.config.errorHandler = error => errors.push(error)
  app.mount(element)
  cleanups.push(() => {
    app.unmount()
    element.remove()
    expect(errors).toEqual([])
  })
  return {
    element,
    mode,
    activeLine,
    text,
    position,
    jumpLines,
    positions,
    headings,
    article: () => element.querySelector<HTMLElement>('.desktop-document-content__markdown'),
    document: () => instance,
  }
}

async function userScroll(root: HTMLElement, top: number) {
  root.scrollTop = top
  root.dispatchEvent(new Event('scroll'))
  await settleTicks()
}

async function settleTicks() {
  await nextTick()
  await nextTick()
}

function expectedTarget(line: number, geometry: Geometry, outlineLines = HEADING_LINES) {
  const maxTop = Math.max(0, baseHeight(geometry) - CLIENT_HEIGHT)
  return resolvePreviewScrollTopForLine({
    line,
    outline: outlineLines.map(headingLine => ({ line: headingLine })),
    headingTops: headingTops(geometry),
    maxTop,
    textLineCount: TOTAL_LINES,
  })
}

describe('desktopDocumentContent reading position', () => {
  it('maps the scrolled preview to the source line and jumps without losing the preview position', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    const root = mounted.article()!
    decorate(root, geometry)
    await userScroll(root, 1_500)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([75])
    expect(mounted.position.scrollTop).toBe(1_500)

    mounted.activeLine.value = 75
    mounted.mode.value = 'edit'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([75])
  })

  it('never settles at the top while async Markdown headings are still missing', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    const firstRoot = mounted.article()!
    decorate(firstRoot, geometry)
    await userScroll(firstRoot, 1_500)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([75])

    markdownControl.defer = true
    markdownControl.triggers.length = 0
    geometry.heightOverride = 420
    mounted.activeLine.value = 75
    mounted.mode.value = 'preview'
    await nextTick()
    const secondRoot = mounted.article()!
    decorate(secondRoot, geometry)
    const positionsBeforeRender = mounted.positions.length

    await stepFramesWithRender(12)
    expect(secondRoot.scrollTop).toBeGreaterThan(0)
    expect(mounted.positions.length).toBe(positionsBeforeRender)
    expect(mounted.positions).not.toContainEqual({ scrollTop: 0, scrollLeft: 0 })

    geometry.heightOverride = null
    for (const trigger of markdownControl.triggers.splice(0))
      trigger()
    await nextTick()
    decorate(secondRoot, geometry)
    await stepFramesWithRender(40)

    const target = expectedTarget(75, geometry)
    expect(target).toBeGreaterThan(1_000)
    expect(secondRoot.scrollTop).toBeCloseTo(target!, 1)
    expect(mounted.position.scrollTop).toBeCloseTo(target!, 1)
  })

  it('round trips preview and source modes without drifting when the reader has not scrolled', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    const root = mounted.article()!
    decorate(root, geometry)
    await userScroll(root, 1_500)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([75])

    mounted.activeLine.value = 75
    mounted.mode.value = 'preview'
    await settleTicks()
    const preview = mounted.article()!
    decorate(preview, geometry)
    await stepFramesWithRender(40)
    const target = expectedTarget(75, geometry)
    expect(preview.scrollTop).toBeCloseTo(target!, 1)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([75, 75])

    mounted.mode.value = 'preview'
    await settleTicks()
    decorate(mounted.article()!, geometry)
    await stepFramesWithRender(40)
    expect(mounted.article()!.scrollTop).toBeCloseTo(target!, 1)
  })

  it('remembers the last known line when the editor reports no active line', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    decorate(mounted.article()!, geometry)
    mounted.activeLine.value = 55
    await nextTick()

    mounted.mode.value = 'edit'
    await nextTick()
    mounted.mode.value = 'preview'
    await nextTick()
    decorate(mounted.article()!, geometry)
    await stepFramesWithRender(40)
    expect(mounted.article()!.scrollTop).toBeCloseTo(expectedTarget(55, geometry)!, 1)

    mounted.activeLine.value = null
    await nextTick()
    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([1, 55])
    expect(mounted.position.scrollTop).toBeCloseTo(expectedTarget(55, geometry)!, 1)

    mounted.activeLine.value = null
    mounted.mode.value = 'preview'
    await settleTicks()
    decorate(mounted.article()!, geometry)
    await stepFramesWithRender(40)
    expect(mounted.article()!.scrollTop).toBeCloseTo(expectedTarget(55, geometry)!, 1)
  })

  it('keeps restoring after a late content height change', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: 1_200 }
    const mounted = mountDocument({ mode: 'source', activeLine: 75 })
    mounted.mode.value = 'preview'
    await nextTick()
    const root = mounted.article()!
    decorate(root, geometry)

    await stepFramesWithRender(10)
    expect(mounted.positions).toEqual([])

    geometry.shiftAfterLine = 21
    geometry.shift = 400
    geometry.heightOverride = null
    root.dispatchEvent(new Event('load'))
    await stepFramesWithRender(40)

    const target = expectedTarget(75, geometry)
    expect(target).toBeGreaterThan(1_800)
    expect(root.scrollTop).toBeCloseTo(target!, 1)
    expect(mounted.position.scrollTop).toBeCloseTo(target!, 1)
  })

  it('keeps an unreachable saved offset until late content makes it reachable', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: 1_200 }
    const mounted = mountDocument({ position: { scrollTop: 1_500 } })
    await settleTicks()
    const root = mounted.article()!
    decorate(root, geometry)
    await stepFramesWithRender(40)
    expect(root.scrollTop).toBe(800)
    expect(mounted.position.scrollTop).toBe(1_500)

    geometry.heightOverride = null
    root.dispatchEvent(new Event('load'))
    await stepFramesWithRender(2)
    expect(root.scrollTop).toBe(1_500)
    await userScroll(root, 500)
    root.dispatchEvent(new Event('load'))
    await stepFramesWithRender(2)
    expect(root.scrollTop).toBe(500)
  })

  it('delivers the pending line to the default source editor once it becomes ready', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview', sourceSlot: false })
    await nextTick()
    decorate(mounted.article()!, geometry)
    await userScroll(mounted.article()!, 1_500)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(monacoControl.revealed).toEqual([])

    monacoControl.ready!.value = true
    await settleTicks()
    expect(monacoControl.revealed).toEqual([75])

    mounted.mode.value = 'preview'
    await settleTicks()
    decorate(mounted.article()!, geometry)
    await stepFramesWithRender(40)
    expect(mounted.article()!.scrollTop).toBeCloseTo(expectedTarget(75, geometry)!, 1)
  })

  it('maps the top of the preview back to the first source line', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    decorate(mounted.article()!, geometry)
    await userScroll(mounted.article()!, 0)

    mounted.mode.value = 'source'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([1])
  })
})

describe('document outline navigation', () => {
  it('scrolls the preview to the requested heading and reports it as the active heading', async () => {
    const geometry: Geometry = { shiftAfterLine: Infinity, shift: 0, heightOverride: null }
    const mounted = mountDocument({ mode: 'preview' })
    await nextTick()
    const root = mounted.article()!
    decorate(root, geometry)

    expect(mounted.document()?.revealLine(41)).toBe(true)
    await stepFramesWithRender(40)

    const target = expectedTarget(41, geometry)!
    expect(target).toBeGreaterThan(500)
    expect(root.scrollTop).toBeCloseTo(target, 1)
    expect(mounted.headings.at(-1)).toBe(2)
  })

  it('uses a preview outline jump instead of the entry line when going straight back to edit', async () => {
    const mounted = mountDocument({ mode: 'source', activeLine: 21 })
    mounted.mode.value = 'preview'
    await settleTicks()
    const root = mounted.article()!
    decorate(root, { shiftAfterLine: Infinity, shift: 0, heightOverride: null })
    await stepFramesWithRender(2)
    expect(mounted.document()?.revealLine(81)).toBe(true)
    root.dispatchEvent(new Event('scroll'))
    await settleTicks()
    expect(mounted.headings.at(-1)).toBe(4)
    mounted.mode.value = 'edit'
    await settleTicks()
    expect(mounted.jumpLines).toEqual([81])
  })

  it('reports the active heading for the source line in source and edit modes', async () => {
    const mounted = mountDocument({ mode: 'source', activeLine: 45 })
    await settleTicks()
    expect(mounted.headings.at(-1)).toBe(2)

    mounted.activeLine.value = 20
    await settleTicks()
    expect(mounted.headings.at(-1)).toBe(0)

    mounted.activeLine.value = 90
    await settleTicks()
    expect(mounted.headings.at(-1)).toBe(4)
  })

  it('refuses to reveal a preview line outside preview mode', async () => {
    const mounted = mountDocument({ mode: 'source', activeLine: 1 })
    await settleTicks()
    expect(mounted.document()?.revealLine(41)).toBe(false)
  })
})
