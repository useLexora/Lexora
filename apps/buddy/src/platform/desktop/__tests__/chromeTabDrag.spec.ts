// @vitest-environment jsdom
import type { ContentWindowDragSession, ContentWindowPlacement } from '@buddy-electron/shared/desktopApi'
import type { ContentDragWindow } from '../contentWindowDrop'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createChromeTabDrag } from '../chromeTabDrag'
import { vContentWindowDrop } from '../contentWindowDrag'
import { registerTaskHistoryCrossWindowSort } from '../taskHistorySortBridge'

async function flush() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
function rect(x: number, y: number, width: number, height: number) {
  return { x, y, width, height }
}
function element(doc: Document, parent: Element, bounds: ReturnType<typeof rect>) {
  const el = parent.appendChild(doc.createElement('div'))
  el.getBoundingClientRect = () => ({ ...bounds, left: bounds.x, top: bounds.y, right: bounds.x + bounds.width, bottom: bounds.y + bounds.height }) as DOMRect
  return el
}
function fixture() {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const child = frame.contentWindow!
  const strip = element(document, document.body, rect(0, 0, 320, 36))
  strip.dataset.contentTabStrip = 'context'
  const handle = element(document, strip, rect(0, 0, 100, 32))
  const other = element(child.document, child.document.body, rect(0, 0, 200, 32))
  other.dataset.contentTabStrip = 'context'
  vContentWindowDrop.mounted(other, { value: { kind: 'context' } })
  const first = element(child.document, other, rect(0, 0, 80, 32))
  const second = element(child.document, other, rect(90, 0, 80, 32))
  first.dataset.resourceTab = 'a'
  second.dataset.resourceTab = 'b'
  const oldHit = document.elementFromPoint
  document.elementFromPoint = vi.fn((x, y) => x < 0 || x > 320 || y < 0 || y > 220 ? null : y < 36 ? handle : document.body)
  child.document.elementFromPoint = vi.fn((x, y) => y < 32 ? x < 80 ? first : second : child.document.body)
  const hosts: ContentDragWindow[] = [{ id: 'main', kind: 'main', window }, { id: 'group', nativeName: 'native-group', kind: 'context', window: child }]
  const session: ContentWindowDragSession = { ticket: 'ticket', hosts: [{ name: 'main', bounds: rect(-100, 10, 400, 300), contentBounds: rect(-100, 30, 400, 280), zoomFactor: 1.25 }, { name: 'native-group', bounds: rect(500, 60, 420, 360), contentBounds: rect(504, 100, 402, 310), zoomFactor: 2 }] }
  const placement: ContentWindowPlacement = rect(700, 480, 320, 240)
  const api = { beginDragPreview: vi.fn(async (): Promise<ContentWindowDragSession | null> => session), attachDragWindow: vi.fn(async () => true), updateDragPreview: vi.fn(async () => {}), endDragPreview: vi.fn(async (_ticket: string, p?: object) => p ? placement : null) }
  const drag = createChromeTabDrag()
  const add = vi.spyOn(document, 'addEventListener')
  drag.configure(hosts, api)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  let captured = false
  const captureRoot = document.documentElement
  captureRoot.setPointerCapture = () => {
    captured = true
  }
  captureRoot.hasPointerCapture = () => captured
  captureRoot.releasePointerCapture = () => {
    captured = false
  }
  let callback: FrameRequestCallback | undefined
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    callback = cb
    return 9
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    callback = undefined
  })
  const tick = () => {
    const cb = callback
    callback = undefined
    cb?.(0)
  }
  const source = { kind: 'context' as const, title: 'file', move: vi.fn(), localHover: vi.fn(), localDrop: vi.fn(), clearPreview: vi.fn() }
  function pointer(type: string, sx: number, sy: number) {
    return { type, currentTarget: handle, target: handle, screenX: sx, screenY: sy, clientX: (sx + 100) / 1.25, clientY: (sy - 30) / 1.25, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 11, pointerType: 'mouse', isPrimary: true, isTrusted: true, view: window, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() } as unknown as PointerEvent
  }
  function send(type: string, sx = 0, sy = 50, patch?: object) {
    if (type === 'lostpointercapture') {
      captured = false
      const call = add.mock.calls.findLast(([event, , options]) => event === type && !(options as AddEventListenerOptions)?.signal?.aborted)
      if (call)
        (call[1] as EventListener)({ pointerId: 11 } as unknown as Event)
      return
    }
    const call = add.mock.calls.findLast(([event, , options]) => event === type && !(options as AddEventListenerOptions)?.signal?.aborted)
    if (call) {
      const event = Object.assign(pointer(type, sx, sy), patch)
      ;(call[1] as EventListener)(event)
      return event
    }
  }
  const start = () => drag.start(pointer('pointerdown', -75, 50), source)
  onTestFinished(() => {
    drag.configure([], null)
    document.elementFromPoint = oldHit

    strip.remove()
    frame.remove()
  })
  return { drag, api, source, hosts, session, start, send, tick, raf, second, first, child, pointer, placement, handle, captured: () => captured }
}
afterEach(() => vi.restoreAllMocks())

it('keeps clicks native, coalesces local feedback, never creates a preview for a local reorder and ignores the tear-off tolerance band', () => {
  const { start, send, tick, source, api, raf, captured, drag } = fixture()
  start()
  send('pointerup', -75, 50)
  expect(drag.active.value).toBe(false)
  expect(source.localDrop).not.toHaveBeenCalled()
  start()
  send('pointermove', -25)
  send('pointermove', -20)
  send('pointermove', -5)
  expect(raf).toHaveBeenCalledTimes(1)
  tick()
  expect(document.querySelector('[data-content-tab-ghost]')).not.toBeNull()
  send('pointerup', -5, 50)
  expect(source.localDrop).toHaveBeenCalledTimes(1)
  start()
  send('pointermove', -25, 89)
  tick()
  send('pointerup', -25, 89)
  expect(source.localDrop).toHaveBeenCalledTimes(1)
  expect(source.move).not.toHaveBeenCalled()
  expect(api.beginDragPreview).not.toHaveBeenCalled()
  expect(captured()).toBe(false)
  expect(document.querySelector('[data-content-tab-ghost]')).toBeNull()
})

it('uses a captured release relative to the only frameless task host, not its screen coordinates or a last hover', () => {
  const { drag, hosts, source, pointer, send, captured } = fixture()
  drag.configure([hosts[0]!], null, true)
  const begin = () => {
    drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task' })
    send('pointermove', 25, 50)
  }
  const outside = { clientX: window.innerWidth + 40, clientY: 100, screenX: 0, screenY: 0 }
  begin()
  send('pointermove', 0, 50, outside)
  send('pointerup', 0, 50)
  begin()
  send('pointerup', 0, 50, { ...outside, clientX: window.innerWidth + 2 })
  begin()
  send('keydown', 0, 50, { key: 'Escape' })
  send('pointerup', 0, 50, outside)
  begin()
  send('lostpointercapture')
  send('pointerup', 0, 50, outside)
  begin()
  drag.configure(hosts, null, true)
  send('pointerup', 0, 50, outside)
  begin()
  expect(captured()).toBe(false)
  expect(source.move.mock.calls).toEqual([])
  drag.configure([hosts[0]!], null, true)
  begin()
  send('pointerup', 0, 50, outside)
  expect(source.move.mock.calls).toEqual([[null, { dropInOpener: { x: outside.clientX, y: outside.clientY } }]])
})

it('projects a captured source event into the other document at its zoom, including both tab edges and the tail', async () => {
  const { start, send, tick, api, child, source, first, second } = fixture()
  start()
  send('pointermove', 520, 250)
  tick()
  await flush()
  tick()
  expect(api.beginDragPreview).toHaveBeenCalled()
  send('pointermove', 524, 120)
  tick()
  expect(child.document.elementFromPoint).toHaveBeenCalledWith(10, 10)
  expect(first.dataset.contentInsert).toBe('before')
  send('pointermove', 634, 120)
  tick()
  expect(first.dataset.contentInsert).toBe('after')
  send('pointermove', 814, 120)
  tick()
  expect(second.dataset.contentInsert).toBe('after')
  expect(second.dataset.contentInsert).toBe('after')
  expect(source.move).not.toHaveBeenCalled()
  send('pointerup', 814, 120)
  send('pointerup', 814, 120)
  expect(source.move.mock.calls).toEqual([['group', { beforeId: null }]])
  expect(api.endDragPreview.mock.calls).toEqual([['ticket']])
  expect(second.dataset.contentInsert).toBeUndefined()
  expect(child.document.querySelector('[data-content-tab-ghost]')).toBeNull()
})

it('floats away, then hides the preview on re-entry and drops only in the original strip', async () => {
  const { start, send, tick, api, source, handle } = fixture()
  start()
  send('pointermove', 1100, 700)
  tick()
  await flush()
  tick()
  send('pointermove', -75, 50)
  tick()
  expect(api.beginDragPreview).toHaveBeenCalledTimes(1)
  send('pointerup', -75, 50)
  expect(source.localDrop).toHaveBeenCalledWith({ x: 20, y: 16 }, handle)
  expect(source.move).not.toHaveBeenCalled()
  expect(api.endDragPreview.mock.calls).toEqual([['ticket']])
})

it('releases the native preview when the release is only observed on the window after capture is lost', async () => {
  const { start, send, tick, api, source, pointer } = fixture()
  const addWindow = vi.spyOn(window, 'addEventListener')
  start()
  send('pointermove', 1100, 700)
  tick()
  await flush()
  tick()
  expect(api.beginDragPreview).toHaveBeenCalledTimes(1)
  document.documentElement.releasePointerCapture(11)
  const call = addWindow.mock.calls.findLast(([event]) => event === 'pointerup')
  expect(call).toBeDefined()
  ;(call![1] as EventListener)(pointer('pointerup', -75, 50))
  await flush()
  expect(api.endDragPreview.mock.calls).toEqual([['ticket']])
  expect(source.move).not.toHaveBeenCalled()
})
it('keeps the last slot in the pinned partition and rejects the opposite partition', async () => {
  const { start, send, tick, source, first, second, handle } = fixture()
  handle.dataset.resourceTab = 'source'
  handle.dataset.pinned = first.dataset.pinned = 'true'
  second.dataset.pinned = 'false'
  for (const [x, expected] of [[524, 'a'], [634, null], [814, 'invalid']] as const) {
    source.move.mockClear()
    start()
    send('pointermove', x, 120)
    tick()
    await flush()
    send('pointerup', x, 120)
    if (expected === 'invalid')
      expect(source.move).not.toHaveBeenCalled()
    else expect(source.move.mock.calls).toEqual([['group', { beforeId: expected }]])
  }
})

it.each(['context', 'task'] as const)('repositions a reusable detached %s host without closing, reopening or transferring its resource', async (kind) => {
  const { send, tick, api, session, hosts, source, drag, pointer } = fixture()
  hosts[0] = { ...hosts[0]!, id: 'original', nativeName: 'native-original', kind }
  session.hosts[0]!.name = 'native-original'
  let reusable = false
  for (const allowed of [true, false]) {
    if (!allowed)
      api.endDragPreview.mockResolvedValueOnce(null)
    drag.start(pointer('pointerdown', -75, 50), { ...source, kind, reuseWindow: () => kind === 'task' || reusable })
    send('pointermove', 1100, 700)
    tick()
    await flush()
    reusable = true
    send('pointerup', 1100, 700)
    await vi.waitFor(() => expect(drag.active.value).toBe(false))
    expect(api.attachDragWindow).toHaveBeenLastCalledWith('ticket', 'native-original', { x: 1100, y: 700 })
    expect(api.endDragPreview).toHaveBeenLastCalledWith('ticket', { x: 1100, y: 700 }, undefined, true)
    expect(source.move).not.toHaveBeenCalled()
  }
})

it('suppresses only the click from an activated gesture even when Escape precedes release', () => {
  const { start, send, tick } = fixture()
  start()
  send('pointermove', -5, 50)
  tick()
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(send('click', -5, 50, { detail: 0 })!.preventDefault).not.toHaveBeenCalled()
  expect(send('click', -5, 50, { detail: 1 })!.preventDefault).toHaveBeenCalledOnce()
  send('pointerdown')
  start()
  send('pointerup', -75, 50)
  expect(send('click', -75, 50, { detail: 1 })!.preventDefault).not.toHaveBeenCalled()
})

it('refuses ambiguous overlapping hosts and a window moved after sampling', async () => {
  const { start, send, tick, hosts, session, source } = fixture()
  start()
  send('pointermove', 814, 120)
  tick()
  await flush()
  session.hosts.push({ ...session.hosts[1]!, name: 'another' })
  send('pointerup', 814, 120)
  session.hosts.pop()
  start()
  send('pointermove', 814, 120)
  tick()
  await flush()
  Object.defineProperty(hosts[1]!.window, 'screenX', { configurable: true, value: 640 })
  send('pointerup', 814, 120)
  expect(source.move).not.toHaveBeenCalled()
})

it.each([[1100, 700, undefined], [200, 200, 'main']] as const)('creates a business window only after a trusted captured release and native placement approval (%d,%d)', async (x, y, overName) => {
  const { start, send, tick, api, placement, source } = fixture()
  start()
  send('pointermove', x, y)
  tick()
  await flush()
  tick()
  send('pointerup', x, y, { isTrusted: false })
  send('pointerup', x, y, { pointerId: 12 })
  expect(source.move).not.toHaveBeenCalled()
  send('pointerup', x, y)
  await flush()
  expect(api.endDragPreview).toHaveBeenCalledWith('ticket', { x, y }, overName, false)
  expect(source.move.mock.calls).toEqual([[null, { placement }]])
})

it.each(['Escape', 'pointercancel', 'blur', 'lostpointercapture', 'pagehide', 'unsupported'])('cancels without mutation and releases a late native ticket: %s', async (reason) => {
  const { start, send, tick, api, source, drag, hosts, session, captured } = fixture()
  let ready!: (result: ContentWindowDragSession) => void
  api.beginDragPreview.mockImplementation(() => new Promise((resolve) => {
    ready = resolve
  }))
  start()
  send('pointermove', 1100, 700)
  tick()
  if (reason === 'Escape')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  else if (reason === 'unsupported')
    drag.configure(hosts, null)
  else if (reason === 'blur' || reason === 'pagehide')
    window.dispatchEvent(new Event(reason))
  else send(reason)
  ready(session)
  await flush()
  send('pointerup', 1100, 700)
  expect(source.move).not.toHaveBeenCalled()
  expect(source.localDrop).not.toHaveBeenCalled()
  expect(api.endDragPreview.mock.calls).toEqual([['ticket']])
  expect(api.updateDragPreview).not.toHaveBeenCalled()
  expect(captured()).toBe(false)
  expect(drag.active.value).toBe(false)
})

it('distinguishes wrong-kind, chrome and uncorroborated screen positions from desktop, and will not seize an unsupported press', async () => {
  const { start, send, tick, api, hosts, drag, source } = fixture()
  hosts[1]!.kind = 'task'
  for (const [x, y, patch] of [[524, 120, {}], [520, 70, {}], [1100, 700, { clientX: 10 }]] as const) {
    start()
    send('pointermove', 1100, 700)
    tick()
    await flush()
    send('pointerup', x, y, patch)
    await flush()
  }
  expect(source.move).not.toHaveBeenCalled()
  expect(api.endDragPreview.mock.calls).toEqual([['ticket'], ['ticket'], ['ticket']])
  drag.configure(hosts, null)
  expect(start()).toBeUndefined()
})

it('keeps the task in its pane across the tear-off margin and commits only the final drop', async () => {
  const { drag, api, hosts, session, send, tick, pointer, child } = fixture()
  session.previewName = 'one-time-preview'
  const open = vi.spyOn(window, 'open').mockReturnValue(child)
  const paneA = element(document, document.body, rect(0, 40, 150, 180))
  const paneB = element(document, document.body, rect(160, 40, 150, 180))
  paneA.dataset.paneId = 'pane-a'
  paneB.dataset.paneId = 'pane-b'
  vContentWindowDrop.mounted(paneB, { value: { kind: 'task', paneId: 'pane-b' } })
  const origHit = document.elementFromPoint
  document.elementFromPoint = vi.fn((x, y) => {
    if (x >= 0 && x < 150 && y >= 40 && y < 220)
      return paneA
    if (x >= 160 && x < 310 && y >= 40 && y < 220)
      return paneB
    return document.body
  })
  const taskSource = {
    kind: 'task' as const,
    title: 'Main Task',
    move: vi.fn(),
    localHover: vi.fn(),
    localDrop: vi.fn(),
    clearPreview: vi.fn(),
  }
  hosts.splice(1)
  session.hosts.splice(1)
  drag.configure(hosts, api)
  const oldW = window.innerWidth
  const oldH = window.innerHeight
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 320 })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 224 })
  try {
    drag.start(pointer('pointerdown', -75, 50), taskSource)
    send('pointermove', 160, 140)
    tick()
    await flush()
    tick()
    expect(paneB.dataset.dropRegion).toBe('center')
    const surface = document.querySelector('[data-task-drag-preview]')
    expect(surface).not.toBeNull()
    send('pointermove', 306, 140)
    tick()
    await flush()
    tick()
    expect(api.beginDragPreview).toHaveBeenCalledWith(expect.objectContaining({ width: 420, height: 280, grabY: 18 }), 'task')
    expect(open).not.toHaveBeenCalled()
    expect(api.updateDragPreview).toHaveBeenLastCalledWith('ticket', null, false, undefined)
    send('pointermove', 340, 140)
    tick()
    await flush()
    expect(api.updateDragPreview).toHaveBeenLastCalledWith('ticket', { x: 340, y: 140 }, false, undefined)
    expect(open).toHaveBeenCalledWith('about:blank', 'one-time-preview')
    expect(child.document.querySelector('[data-task-drag-preview]')).toBe(surface)
    expect(api.attachDragWindow).not.toHaveBeenCalled()
    expect(taskSource.move).not.toHaveBeenCalled()
    send('pointermove', 160, 140)
    tick()
    expect(api.updateDragPreview).toHaveBeenLastCalledWith('ticket', null, true, 'main')
    send('pointerup', 160, 140)
    await flush()
    expect(document.querySelector('[data-task-drag-preview]')).toBeNull()
    expect(child.document.querySelector('[data-task-drag-preview]')).toBeNull()
    expect(taskSource.move).toHaveBeenCalledWith('main', { paneId: 'pane-b', position: 'center' })
  }
  finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: oldW })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: oldH })
    document.elementFromPoint = origHit
    paneA.remove()
    paneB.remove()
  }
})

it('transfers into the projected pane of a second task window using the same five regions, including center and the title edge', async () => {
  const { drag, source, pointer, send, tick, child, hosts } = fixture()
  hosts[1]!.kind = 'task'
  const pane = element(child.document, child.document.body, rect(0, 0, 180, 140))
  pane.dataset.paneId = 'detached-pane'
  vContentWindowDrop.mounted(pane, { value: { kind: 'task', paneId: 'detached-pane' } })
  const title = element(child.document, pane, rect(0, 0, 180, 30))
  title.dataset.contentTabStrip = 'task'
  vContentWindowDrop.mounted(title, { value: { kind: 'task' } })
  child.document.elementFromPoint = vi.fn((_x, y) => y < 30 ? title : pane)
  for (const [x, y, position] of [[10, 65, 'left'], [172, 70, 'right'], [90, 5, 'up'], [90, 134, 'down'], [90, 74, 'center']] as const) {
    drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task', planTaskReturn: (targetId, position) => ({ targetId, position, ratio: 0.5 }) })
    const sx = 504 + x * 2
    const sy = 100 + y * 2
    send('pointermove', sx, sy)
    tick()
    await flush()
    send('pointerup', sx, sy)
    await flush()
    expect(source.move).toHaveBeenLastCalledWith('group', { paneId: 'detached-pane', position })
  }
})

it.each([
  { scale: 1, x: 2650, y: 634, clientX: 3155, clientY: 1159, valid: true },
  { scale: 2, x: 1150, y: 550, clientX: -515.5, clientY: 184.5, valid: true },
  { scale: 1, x: 2650, y: 634, clientX: 3155, clientY: 1100, valid: false },
])('checks a mixed DPI release in physical pixels ($scale, $clientY)', async ({ scale, x, y, clientX, clientY, valid }) => {
  const { drag, session, pointer, send, tick, source, placement } = fixture()
  const bounds = scale === 1 ? rect(225, 110, 990, 680) : rect(2051, 90, 989, 680)
  session.hosts = [{ name: 'main', bounds, contentBounds: bounds, zoomFactor: 1 }]
  session.pixelMapping = {
    sourceOrigin: scale === 1 ? { x: 225, y: 110 } : { x: 2182, y: 181 },
    sourceScale: scale,
    displays: [
      { bounds: rect(0, 0, 1920, 1080), origin: { x: 0, y: 0 }, scale: 1 },
      { bounds: rect(1920, -35, 1536, 961), origin: { x: 1920, y: -69 }, scale: 2 },
    ],
  }
  drag.start(pointer('pointerdown', bounds.x + 20, bounds.y + 20), { ...source, kind: 'task' })
  send('pointermove', x, y, { clientX, clientY })
  tick()
  await flush()
  send('pointerup', x, y, { clientX, clientY })
  await flush()
  expect(source.move.mock.calls).toEqual(valid ? [[null, { placement }]] : [])
})

it('keeps the task preview across a 200% screen between two 100% screens and commits on the far screen', async () => {
  const { drag, api, session, pointer, send, tick, source, placement, child } = fixture()
  const bounds = rect(200, 100, 850, 640)
  session.hosts = [{ name: 'main', bounds, contentBounds: bounds, zoomFactor: 1 }]
  session.pixelMapping = {
    sourceOrigin: { x: 200, y: 100 },
    sourceScale: 1,
    displays: [
      { bounds: rect(0, 0, 1920, 1080), origin: { x: 0, y: 0 }, scale: 1 },
      { bounds: rect(1920, 0, 1920, 1080), origin: { x: 1920, y: 0 }, scale: 2 },
      { bounds: rect(3840, 0, 1920, 1080), origin: { x: 5760, y: 0 }, scale: 1 },
    ],
  }
  session.previewName = 'task-preview'
  vi.spyOn(window, 'open').mockReturnValue(child)
  drag.start(Object.assign(pointer('pointerdown', 220, 120), { clientX: 20, clientY: 20 }), { ...source, kind: 'task' })
  send('pointermove', 2520, 400, { clientX: 2920, clientY: 700 })
  tick()
  await flush()
  tick()
  expect(child.document.querySelector('[data-task-drag-preview]')).not.toBeNull()
  const client = { clientX: 6160, clientY: 300 }
  send('pointermove', 4440, 400, client)
  tick()
  expect.soft(api.updateDragPreview).toHaveBeenLastCalledWith(session.ticket, { x: 4440, y: 400 }, false, undefined)
  expect(source.move).not.toHaveBeenCalled()
  send('pointerup', 4440, 400, client)
  await flush()
  expect(source.move.mock.calls).toEqual([[null, { placement }]])
})

it('gives same-window pinned insertion priority, validates the release again and never detaches a canceled row', async () => {
  const { drag, source, api, pointer, send, tick, handle } = fixture()
  const commit = vi.fn()
  const pinnedInsertion = vi.fn((_point, hit) => hit === handle ? { element: handle, edge: 'after' as const, commit } : null)
  for (const confirm of [true, false]) {
    const onDragActive = vi.fn()
    drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task', pinnedInsertion, onDragActive })
    send('pointermove', -35, 50)
    tick()
    await flush()
    tick()
    expect(handle.dataset.contentInsert).toBe('after')
    if (!confirm)
      api.endDragPreview.mockResolvedValueOnce(null)
    send('pointerup', -35, 50)
    await flush()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(handle.dataset.contentInsert).toBeUndefined()
    expect(source.move).not.toHaveBeenCalled()
    expect(onDragActive.mock.calls).toEqual([[true], [false]])
  }
})

it('does not lift an entire multi-pane source or create a window on a non-pane drop, but detaches only its view on desktop release', async () => {
  const { drag, hosts, session, source, pointer, send, tick, api, placement } = fixture()
  hosts[0] = { id: 'secondary', nativeName: 'source', kind: 'task', window }
  session.hosts[0]!.name = 'source'
  const onDragActive = vi.fn()
  for (const [x, y] of [[100, 200], [520, 250], [520, 70], [1100, 700]] as const) {
    drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task', reuseWindow: () => false, onDragActive })
    send('pointermove', x, y)
    tick()
    await flush()
    tick()
    expect(source.move).not.toHaveBeenCalled()
    send('pointerup', x, y)
    await flush()
    expect(onDragActive.mock.calls.slice(-2)).toEqual([[true], [false]])
    expect(api.attachDragWindow).not.toHaveBeenCalled()
    if (x === 1100)
      expect(source.move).toHaveBeenCalledWith(null, { placement })
    else
      expect(source.move).not.toHaveBeenCalled()
  }
})

it('repositions the original task window over non-target chrome without opening a card or transferring the task', async () => {
  const { drag, hosts, session, source, pointer, send, tick, api } = fixture()
  hosts[0] = { id: 'original', nativeName: 'original', kind: 'task', window }
  session.hosts[0]!.name = 'original'
  drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task', reuseWindow: () => true })
  send('pointermove', 520, 70)
  tick()
  await flush()
  tick()
  await flush()
  expect(api.beginDragPreview).toHaveBeenCalledWith(expect.objectContaining({ windowAnchor: { name: 'original', point: { x: -75, y: 50 } } }), 'task-window')
  expect(api.attachDragWindow).toHaveBeenCalledWith('ticket', 'original', { x: 520, y: 70 })
  send('pointerup', 521, 75)
  await flush()
  expect(api.endDragPreview).toHaveBeenCalledWith('ticket', { x: 521, y: 75 }, undefined, true)
  expect(document.querySelector('[data-task-drag-preview]')).toBeNull()
  expect(source.move).not.toHaveBeenCalled()
})

it('cancels a moving window if another pane is added before release', async () => {
  const { drag, hosts, session, pointer, send, tick, source, api } = fixture()
  hosts[0] = { id: 'original', nativeName: 'original', kind: 'task', window }
  session.hosts[0]!.name = 'original'
  let single = true
  drag.start(pointer('pointerdown', -75, 50), { ...source, kind: 'task', reuseWindow: () => single })
  send('pointermove', 1100, 700)
  tick()
  await flush()
  tick()
  await flush()
  single = false
  send('pointerup', 1100, 700)
  await flush()
  expect(api.endDragPreview.mock.calls).toEqual([['ticket']])
  expect(source.move).not.toHaveBeenCalled()
})

it('returns a detached task to the sidebar on a history drop, showing only a title-row ghost and sorting on the target row', async () => {
  const { drag, hosts, session, source, api, child } = fixture()
  hosts[1]!.kind = 'task'
  session.hosts[1]!.name = 'native-group'
  const history = document.body.appendChild(document.createElement('aside'))
  history.dataset.taskHistory = ''
  const makeRow = (key: string, group: string, top: number) => {
    const wrapper = history.appendChild(document.createElement('div'))
    wrapper.dataset.rowKey = key
    wrapper.dataset.reorderGroup = group
    const row = wrapper.appendChild(document.createElement('div'))
    row.className = 'desktop-task-row'
    row.getBoundingClientRect = () => ({ left: 10, right: 210, top, bottom: top + 40, height: 40 }) as DOMRect
    return row
  }
  const targetRow = makeRow('conversation:task-2', 'tasks', 0)
  makeRow('conversation:task-1', 'tasks', 40)
  const oldPoint = document.elementFromPoint
  document.elementFromPoint = vi.fn(() => targetRow)
  const requests: unknown[] = []
  const unregister = registerTaskHistoryCrossWindowSort((request) => {
    requests.push(request)
    return true
  })
  const handle = child.document.createElement('button')
  child.document.body.appendChild(handle)
  let captured = false
  const captureRoot = child.document.documentElement
  captureRoot.setPointerCapture = () => {
    captured = true
  }
  captureRoot.hasPointerCapture = () => captured
  captureRoot.releasePointerCapture = () => {
    captured = false
  }
  vi.spyOn(child.document, 'hasFocus').mockReturnValue(true)
  let childFrame: FrameRequestCallback | undefined
  vi.spyOn(child, 'requestAnimationFrame').mockImplementation((callback) => {
    childFrame = callback
    return 9
  })
  vi.spyOn(child, 'cancelAnimationFrame').mockImplementation(() => {
    childFrame = undefined
  })
  const tickChild = () => {
    const callback = childFrame
    childFrame = undefined
    callback?.(0)
  }
  const childAdd = vi.spyOn(child.document, 'addEventListener')
  const childEvent = (type: string, screenX = 0, screenY = 50) => ({
    type,
    currentTarget: handle,
    target: handle,
    isTrusted: true,
    pointerId: 21,
    pointerType: 'mouse',
    isPrimary: true,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    view: child,
    screenX,
    screenY,
    clientX: (screenX - 504) / 2,
    clientY: (screenY - 100) / 2,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(),
  })
  const sendChild = (type: string, screenX = 20, screenY = 50) => {
    const call = childAdd.mock.calls.findLast(([event, , options]) => event === type && !(options as AddEventListenerOptions)?.signal?.aborted)
    if (call)
      (call[1] as EventListener)(childEvent(type, screenX, screenY) as unknown as Event)
  }
  onTestFinished(() => {
    unregister()
    history.remove()
    document.elementFromPoint = oldPoint
  })
  const taskSource = { ...source, kind: 'task' as const, title: '任务 A', taskId: 'task-1' }
  drag.start(childEvent('pointerdown') as unknown as PointerEvent, taskSource)
  sendChild('pointermove')
  tickChild()
  await flush()
  tickChild()
  const ghost = document.querySelector<HTMLElement>('[data-content-tab-ghost="task-title"]')
  expect(ghost?.textContent).toBe('任务 A')
  expect(document.querySelector('[data-task-drag-preview]')).toBeNull()
  expect(targetRow.dataset.contentInsert).toBe('before')
  expect(api.updateDragPreview).toHaveBeenLastCalledWith('ticket', null, false, undefined)
  expect(requests).toEqual([])
  sendChild('pointerup')
  await flush()
  expect(api.endDragPreview).toHaveBeenCalledWith('ticket')
  expect(requests).toEqual([{ sourceKey: 'conversation:task-1', targetKey: 'conversation:task-2', position: 'before' }])
  expect(taskSource.move).toHaveBeenCalledWith('main', {})
  expect(document.querySelector('[data-content-tab-ghost]')).toBeNull()
  expect(targetRow.dataset.contentInsert).toBeUndefined()
})
