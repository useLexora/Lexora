// @vitest-environment jsdom
import type { ContentDragKind, ContentDragWindow } from '../contentWindowDrop'
import type { DropPosition, PaneReturnPlan } from '@/workbench/common/workbench'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createContentWindowDrag, vContentWindowDrop } from '../contentWindowDrag'
import { registerTaskHistoryCrossWindowSort } from '../taskHistorySortBridge'

function fixture(childKind: ContentDragKind = 'context') {
  const target = document.implementation.createHTMLDocument()
  const main: ContentDragWindow = { id: 'main', kind: 'main', window }
  const child: ContentDragWindow = { id: 'group', kind: childKind, window: Object.assign(new EventTarget(), { document: target }) as Window }
  const drag = createContentWindowDrag()
  drag.configure([main, child])
  function attach(host: ContentDragWindow) {
    const add = vi.spyOn(host.window.document, 'addEventListener')
    const off = drag.listen(host)
    const handlers = new Map(add.mock.calls.map(([type, callback]) => [type, callback as EventListener]))
    onTestFinished(off)
    return (type: string, event: object = {}) => handlers.get(type)!({ ...event, type } as Event)
  }
  const send = attach(main)
  const receive = attach(child)
  const handle = document.createElement('button')
  const zone = target.body.appendChild(target.createElement('div'))
  vContentWindowDrop.mounted(zone, { value: { kind: 'context', beforeId: 'second' } })
  const items = new Map<string, string>()
  const dataTransfer = {
    clearData: () => items.clear(),
    setData: (type: string, value: string) => items.set(type, value),
    getData: (type: string) => items.get(type),
    get types() { return [...items.keys()] },
  }
  const start = { type: 'dragstart', isTrusted: true, currentTarget: handle, dataTransfer } as unknown as DragEvent
  const event = { isTrusted: true, dataTransfer, target: zone, preventDefault: vi.fn(), stopPropagation: vi.fn() }
  const delivered: unknown[] = []
  const source = { kind: 'context' as const, move: (id: string | null, zone: object) => delivered.push([id, zone]) }
  return { drag, main, child, handle, zone, start, source, items, event, delivered, send, receive }
}
afterEach(() => vi.restoreAllMocks())

it('does not tear out when an explicit-drop fallback sensor releases off-window', () => {
  const { drag, handle, source, delivered } = fixture()
  const pointer = { type: 'pointerup', isTrusted: true, button: 0, buttons: 0, pointerId: 4, pointerType: 'mouse', view: window, clientX: -80, clientY: 48 } as unknown as PointerEvent
  const previousHit = document.elementFromPoint
  document.elementFromPoint = () => null
  try {
    drag.startPointer({ ...pointer, type: 'pointermove' } as PointerEvent, handle, source)
    expect(drag.finishPointer(pointer, false)).toBe(false)
    expect(delivered).toEqual([])
  }
  finally { document.elementFromPoint = previousHit }
})

it.each([false, true])('transfers one opaque receipt at a registered destination (Chromium drag metadata: %s)', (chromiumMetadata) => {
  const { drag, start, source, items, event, receive, zone, delivered } = fixture()
  expect(drag.startNative(start, source)).toBe(true)
  expect([...items.keys()]).toEqual(['application/x-lexora-content-window'])
  expect([...items.values()][0]).toMatch(/^[\da-f-]{36}$/)
  if (chromiumMetadata)
    items.set('chromium/x-drag-id', 'native')
  receive('dragenter', event)
  expect(zone.hasAttribute('data-content-drop-active')).toBe(false)
  receive('dragover', event)
  expect(zone.hasAttribute('data-content-drop-active')).toBe(true)
  receive('drop', event)
  receive('drop', event)
  expect(delivered).toEqual([['group', { kind: 'context', beforeId: 'second' }]])
  expect(zone.hasAttribute('data-content-drop-active')).toBe(false)
})

it('marks the actual native tab edge and rechecks its slot before the drop', () => {
  const { drag, handle, start, source, zone: strip, event, receive, delivered } = fixture()
  handle.dataset.resourceTab = 'source'
  strip.dataset.contentTabStrip = 'context'
  const neighbor = strip.appendChild(strip.ownerDocument.createElement('div'))
  neighbor.dataset.resourceTab = 'neighbor'
  neighbor.getBoundingClientRect = () => ({ left: 10, right: 110 }) as DOMRect
  let allowed = true
  vContentWindowDrop.updated(strip, { value: { kind: 'context', acceptsTab: (id, before) => allowed && id === 'source' && (before === null || before === 'neighbor') } })
  drag.startNative(start, source)
  receive('dragover', { ...event, target: neighbor, clientX: 25 })
  expect(neighbor.dataset.nativeInsert).toBe('before')
  expect(neighbor.hasAttribute('data-content-drop-active')).toBe(true)
  receive('dragover', { ...event, target: neighbor, clientX: 80 })
  expect(neighbor.dataset.nativeInsert).toBe('after')
  allowed = false
  receive('drop', { ...event, target: neighbor, clientX: 80 })
  expect(neighbor.hasAttribute('data-native-insert')).toBe(false)
  expect(neighbor.hasAttribute('data-content-drop-active')).toBe(false)
  expect(delivered).toEqual([])
})

it('does not accept external files, forged or stale receipts, untrusted starts, or a canceled native drag', () => {
  const { drag, start, source, event, items, receive, send, delivered } = fixture()
  expect(drag.startNative({ ...start, isTrusted: false } as DragEvent, source)).toBe(false)
  drag.startNative(start, source)
  const [type, token] = [...items.entries()][0]!
  items.set('Files', 'file')
  receive('drop', event)
  items.delete('Files')
  receive('drop', { ...event, isTrusted: false })
  items.set(type, 'forged')
  receive('drop', event)
  items.set(type, token)
  send('dragend')
  receive('drop', event)
  drag.startNative(start, source)
  send('keydown', { key: 'Escape' })
  receive('drop', event)
  expect(delivered).toEqual([])
})

it('requires an actual uncanceled release of the captured pointer for the new-window drop', () => {
  const { drag, main, handle, source, delivered, send } = fixture()
  const zone = document.createElement('div')
  vContentWindowDrop.mounted(zone, { value: { kind: 'context', newWindow: true } })
  const original = document.elementFromPoint
  document.elementFromPoint = () => zone
  const pointer = { type: 'pointerup', isTrusted: true, button: 0, buttons: 0, pointerId: 2, pointerType: 'mouse', view: window } as unknown as PointerEvent
  const begin = () => drag.startPointer({ ...pointer, type: 'pointermove' } as PointerEvent, handle, source)
  try {
    begin()
    drag.finishPointer(pointer, true)
    begin()
    drag.finishPointer({ ...pointer, type: 'pointercancel' } as PointerEvent, false)
    begin()
    send('keydown', { key: 'Escape' })
    drag.finishPointer(pointer, false)
    begin()
    window.dispatchEvent(new Event('blur'))
    drag.finishPointer(pointer, false)
    expect(delivered).toEqual([])
    drag.configure([main])
    begin()
    expect(drag.finishPointer(pointer, false)).toBe(true)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toEqual([null, { kind: 'context', newWindow: true }])
  }
  finally {
    document.elementFromPoint = original
  }
})

it('retains the outside dragend fallback for context resources only', () => {
  const { drag, start, source, event, send, delivered, handle } = fixture()
  const outside = { ...source, detachOnOutsideDrop: true }
  drag.startNative(start, outside)
  send('dragend', { dataTransfer: { dropEffect: 'none' } })
  expect(delivered).toEqual([])

  drag.startNative(start, outside)
  send('dragenter', { ...event, target: document.body })
  send('dragenter', { ...event, target: handle })
  send('dragleave', { relatedTarget: null, clientX: 50, clientY: 50 })
  send('dragend', { dataTransfer: { dropEffect: 'none' } })
  expect(delivered).toEqual([])

  drag.startNative(start, outside)
  send('dragleave', { relatedTarget: null, clientX: -10, clientY: 10 })
  send('dragend', { dataTransfer: { dropEffect: 'none' } })
  expect(delivered).toEqual([[null, {}]])
})

function taskPane(host: ContentDragWindow) {
  const doc = host.window.document
  const pane = doc.body.appendChild(doc.createElement('section'))
  pane.dataset.paneId = `${host.id}-pane`
  pane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect
  vContentWindowDrop.mounted(pane, { value: { kind: 'task', paneId: pane.dataset.paneId } })
  onTestFinished(() => pane.remove())
  return pane
}

it.each(['main', 'group'] as const)('previews and commits native task drops to the actual region in %s panes', (target) => {
  const { drag, main, child, start, source, event, items, send, receive, delivered } = fixture('task')
  const pane = taskPane(target === 'main' ? main : child)
  const paneId = pane.dataset.paneId!
  const deliver = target === 'main' ? send : receive
  const handle = (target === 'main' ? child.window.document : document).createElement('strong')
  const planTaskReturn = vi.fn((targetId: string, position: DropPosition): PaneReturnPlan => position === 'center' ? { targetId, position } : { targetId, position, ratio: 0.5 })
  const showTaskReturn = vi.fn()
  for (const [clientX, clientY, position] of [[200, 150, 'center'], [20, 150, 'left'], [380, 150, 'right'], [200, 10, 'up'], [200, 290, 'down']] as const) {
    expect(drag.startNative({ ...start, currentTarget: handle } as unknown as DragEvent, { ...source, kind: 'task', planTaskReturn, showTaskReturn })).toBe(true)
    items.set('chromium/x-drag-id', 'native')
    const e = { ...event, target: pane, clientX, clientY }
    deliver('dragover', { ...e, dataTransfer: { types: [...items.keys()], getData: () => '' } })
    expect(planTaskReturn).toHaveBeenLastCalledWith(paneId, position, target)
    expect(showTaskReturn.mock.lastCall?.[0]).toMatchObject({ targetId: paneId, position })
    deliver('drop', e)
    expect(delivered.pop()).toEqual([target, { paneId, position }])
  }
})

it('accepts a matching receiver drop after the source has already ended the same native move', () => {
  const { drag, main, child, start, source, event, send, receive, delivered } = fixture('task')
  const pane = taskPane(child)
  drag.startNative(start, { ...source, kind: 'task' })
  drag.configure([main, child], true)
  send('dragend', { isTrusted: true, dataTransfer: { dropEffect: 'move' } })
  expect(delivered).toEqual([])
  receive('drop', { ...event, target: pane, clientX: 200, clientY: 150 })
  receive('drop', { ...event, target: pane, clientX: 200, clientY: 150 })
  expect(delivered).toEqual([['group', { paneId: 'group-pane', position: 'center' }]])
  expect(drag.session.value).toBeNull()
})

it.each(['verified', 'occluded', 'next-press', 'pane-changed', 'untrusted-release'])('uses the confirmed Wayland release destination only while the original gesture remains valid (%s)', async (outcome) => {
  const { drag, main, child, start, source, send, receive, delivered } = fixture('task')
  const pane = taskPane(child)
  const verification = Promise.withResolvers<boolean>()
  const doc = child.window.document
  doc.elementFromPoint = () => pane
  drag.startNative(start, { ...source, kind: 'task' })
  drag.configure([main, child], true)
  vi.stubGlobal('lexoraDesktop', { contentWindows: { verifyTaskReturn: () => verification.promise } })
  onTestFinished(() => {
    drag.cancel()
    vi.unstubAllGlobals()
  })
  const pointer = { pointerId: 3, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, isTrusted: true }
  send('pointerup', { ...pointer, clientX: -180, clientY: 100, isTrusted: outcome !== 'untrusted-release' })
  const checked = receive('pointerover', { ...pointer, target: pane, clientX: 200, clientY: 150 })
  if (outcome === 'next-press')
    receive('pointerdown', { ...pointer, buttons: 1 })
  if (outcome === 'pane-changed')
    doc.elementFromPoint = () => doc.body
  verification.resolve(outcome !== 'occluded')
  await checked
  expect(delivered).toEqual(outcome === 'verified' ? [['group', { paneId: 'group-pane', position: 'center' }]] : [])
})

it('does not move a task for an unrelated or mismatched native drop in another workbench window', () => {
  const { drag, child, start, source, items, event, receive, delivered } = fixture('task')
  const target = taskPane(child)
  drag.startNative(start, { ...source, kind: 'task' })
  const incoming = { ...event, target, clientX: 200, clientY: 150 }
  receive('dragover', incoming)
  items.clear()
  items.set('text/plain', 'unrelated')
  receive('drop', incoming)
  items.set('application/x-lexora-content-window', 'not-this-gesture')
  receive('drop', incoming)
  expect(delivered).toEqual([])
})

it('prioritizes a local pin insertion, but rechecks the final row or pane before committing', () => {
  const { drag, main, child, start, source, send, receive, event, delivered } = fixture('task')
  const pane = taskPane(main)
  const remotePane = taskPane(child)
  const row = document.createElement('div')
  const order: string[] = []
  const pinnedInsertion = (point: { x: number, y: number }, hit: Element | null) => hit === row && point.y < 8
    ? { element: row, edge: 'before' as const, commit: () => order.push('before') }
    : null
  const begin = () => {
    drag.startNative(start, { ...source, kind: 'task', pinnedInsertion })
    send('dragover', { ...event, target: row, clientX: 5, clientY: 2 })
    expect(row.dataset.nativeInsert).toBe('before')
  }
  begin()
  send('drop', { ...event, target: row, clientX: 5, clientY: 2 })
  expect(order).toEqual(['before'])
  expect(delivered).toEqual([])
  expect(row.dataset.nativeInsert).toBeUndefined()
  begin()
  send('drop', { ...event, target: row, clientX: 5, clientY: 22 })
  expect(drag.session.value).toBeNull()
  begin()
  send('drop', { ...event, target: pane, clientX: 200, clientY: 150 })
  begin()
  receive('drop', { ...event, target: remotePane, clientX: 200, clientY: 10 })
  expect(order).toEqual(['before'])
  expect(delivered).toEqual([['main', { paneId: 'main-pane', position: 'center' }], ['group', { paneId: 'group-pane', position: 'up' }]])
})

it('returns a task dragged from a detached window over the main history to its original workspace slot, sorting it when dropped on a row of its own list', () => {
  const { drag, child, start, source, event, send, delivered } = fixture('task')
  const history = document.body.appendChild(document.createElement('aside'))
  history.dataset.taskHistory = ''
  const row = (key: string, group: string, top: number) => {
    const wrapper = history.appendChild(document.createElement('div'))
    wrapper.dataset.rowKey = key
    wrapper.dataset.reorderGroup = group
    const rowElement = wrapper.appendChild(document.createElement('div'))
    rowElement.className = 'desktop-task-row'
    rowElement.getBoundingClientRect = () => ({ left: 10, right: 210, top, bottom: top + 34, height: 34 }) as DOMRect
    return rowElement
  }
  const sourceRow = row('conversation:task-1', 'space:a', 10)
  const targetRow = row('conversation:task-2', 'space:a', 100)
  const otherGroup = row('conversation:task-3', 'space:b', 190)
  const requests: unknown[] = []
  const unregister = registerTaskHistoryCrossWindowSort((request) => {
    requests.push(request)
    return true
  })
  onTestFinished(() => {
    unregister()
    history.remove()
  })
  const taskSource = { ...source, kind: 'task' as const, taskId: 'task-1' }
  const begin = () => drag.startNative({ ...start, currentTarget: child.window.document.createElement('strong') } as unknown as DragEvent, taskSource)
  begin()
  send('dragover', { ...event, target: targetRow, clientX: 60, clientY: 105 })
  expect(targetRow.dataset.nativeInsert).toBe('before')
  expect(targetRow.hasAttribute('data-content-drop-active')).toBe(true)
  send('drop', { ...event, target: targetRow, clientX: 60, clientY: 105 })
  expect(requests).toEqual([{ sourceKey: 'conversation:task-1', targetKey: 'conversation:task-2', position: 'before' }])
  expect(delivered).toEqual([['main', {}]])
  expect(targetRow.hasAttribute('data-native-insert')).toBe(false)
  begin()
  send('dragover', { ...event, target: otherGroup, clientX: 60, clientY: 195 })
  expect(otherGroup.dataset.nativeInsert).toBeUndefined()
  send('drop', { ...event, target: otherGroup, clientX: 60, clientY: 195 })
  expect(delivered).toEqual([['main', {}], ['main', {}]])
  expect(requests).toHaveLength(1)
  begin()
  send('dragover', { ...event, target: sourceRow, clientX: 60, clientY: 15 })
  send('drop', { ...event, target: sourceRow, clientX: 60, clientY: 15 })
  expect(requests).toHaveLength(1)
  expect(sourceRow.dataset.nativeInsert).toBeUndefined()
})

it('never treats a native task leaving, ending with dropEffect none, or landing on history/window chrome as a new window', () => {
  const { drag, main, start, source, event, send, delivered } = fixture('task')
  const pane = taskPane(main)
  const history = pane.appendChild(document.createElement('aside'))
  history.dataset.taskHistory = ''
  const newWindow = document.createElement('div')
  vContentWindowDrop.mounted(newWindow, { value: { kind: 'task', newWindow: true } })
  const onDragActive = vi.fn()
  for (const target of [newWindow, history, document.body]) {
    drag.startNative(start, { ...source, kind: 'task', detachOnOutsideDrop: true, onDragActive })
    send('dragleave', { relatedTarget: null, clientX: -10, clientY: 12 })
    send('drop', { ...event, target, clientX: 200, clientY: 150 })
    send('dragend', { dataTransfer: { dropEffect: 'none' } })
  }
  drag.startNative(start, { ...source, kind: 'task', detachOnOutsideDrop: true, onDragActive })
  send('dragleave', { relatedTarget: null, clientX: -10, clientY: 12 })
  send('dragend', { dataTransfer: { dropEffect: 'none' } })
  expect(onDragActive.mock.calls.flat()).toEqual([true, false, true, false, true, false, true, false])
  expect(delivered).toEqual([])
})

it('uses an inert compact task surface for the native drag image without moving the source or retaining a temporary surface', () => {
  vi.useFakeTimers()
  const { drag, start, handle } = fixture()
  const source = document.body.appendChild(document.createElement('section'))
  source.append(handle, document.createElement('textarea'))
  const draft = source.querySelector('textarea')!
  draft.value = 'Unsent draft'
  const setDragImage = vi.fn<(element: HTMLElement, x: number, y: number) => void>()
  try {
    expect(drag.startNative({ ...start, dataTransfer: { ...start.dataTransfer, setDragImage } } as unknown as DragEvent, { kind: 'task', title: 'Task', move: vi.fn() })).toBe(true)
    const [surface] = setDragImage.mock.calls[0]!
    expect(surface.matches('[data-task-drag-preview]')).toBe(true)
    expect([surface.inert, surface.style.width, surface.style.height]).toEqual([true, '420px', '280px'])
    expect(surface.querySelector('textarea, [contenteditable=true]')).toBeNull()
    vi.runOnlyPendingTimers()
    expect(surface.isConnected).toBe(false)
    expect(draft.isConnected && draft.value).toBe('Unsent draft')
  }
  finally {
    source.remove()
    vi.useRealTimers()
  }
})

it('uses the cloned real view with restored scroll position as native drag image without skeleton bars', () => {
  const { drag, start, source } = fixture()
  const preview = document.body.appendChild(document.createElement('section'))
  preview.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 500, width: 600, height: 500, x: 0, y: 0 }) as DOMRect
  const scroller = preview.appendChild(document.createElement('div'))
  scroller.textContent = 'Real conversation transcript'
  scroller.scrollTop = 180
  const overlay = preview.appendChild(document.createElement('div'))
  overlay.dataset.dropPosition = 'left'
  const setDragImage = vi.fn()
  const dataTransfer = { ...start.dataTransfer, setDragImage }
  try {
    expect(drag.startNative({ ...start, dataTransfer } as unknown as DragEvent, {
      ...source,
      title: 'Task Title',
      previewElement: () => preview,
    })).toBe(true)
    expect(setDragImage).toHaveBeenCalledOnce()
    const captured = setDragImage.mock.calls[0]?.[0] as HTMLElement | undefined
    expect(captured).toBeTruthy()
    expect(Number.parseInt(captured!.style.width, 10)).toBeLessThanOrEqual(248)
    expect(Number.parseInt(captured!.style.height, 10)).toBeLessThanOrEqual(158)
    expect(captured!.textContent).toContain('Real conversation transcript')
    expect(captured!.querySelector('[data-drop-position]')).toBeNull()
    expect(captured!.querySelector('section > div')!.scrollTop).toBe(180)
  }
  finally {
    ;(setDragImage.mock.calls[0]?.[0] as HTMLElement | undefined)?.remove()
    preview.remove()
  }
})
