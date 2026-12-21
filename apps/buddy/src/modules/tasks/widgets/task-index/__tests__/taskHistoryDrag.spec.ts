// @vitest-environment jsdom
import type { DesktopTaskPinnedItem } from '@buddy-electron/shared/desktopApi'
import { expect, it } from 'vitest'
import { pinnedHistoryInsertion } from '../taskHistoryInsertion'
import { reorderDesktopTaskPinnedItems } from '../taskPinnedItems'

it('only resolves insertion edges on a different top-level pin in the source list', () => {
  const list = document.createElement('section')
  const row = (key?: string) => {
    const el = list.appendChild(document.createElement('div'))
    if (key)
      el.dataset.historyPin = key
    el.getBoundingClientRect = () => ({ left: 10, right: 210, top: 20, bottom: 60, height: 40 }) as DOMRect
    return el.appendChild(document.createElement('button'))
  }
  let items: DesktopTaskPinnedItem[] = [{ kind: 'conversation', id: 'a' }, { kind: 'space', id: 'b' }, { kind: 'conversation', id: 'c' }]
  const insertion = pinnedHistoryInsertion(() => list, 'conversation:a', (source, target, edge) => {
    items = reorderDesktopTaskPinnedItems(items, source, target, edge)
  })
  const source = row('conversation:a')
  const space = row('space:b')
  const task = row('conversation:c')
  const nested = row()
  const otherList = document.createElement('section')
  const other = otherList.appendChild(row('conversation:c').parentElement!)
  const at = (y: number, hit: Element, x = 70) => insertion({ x, y }, hit)
  for (const miss of [at(21, source), at(21, nested), at(21, other), at(40, space), at(21, task, 240), at(60, task)])
    expect(miss).toBeNull()
  expect(at(22, space)?.edge).toBe('before')
  const slot = at(58, task)
  expect(slot?.edge).toBe('after')
  expect(items.map(item => item.id)).toEqual(['a', 'b', 'c'])
  slot?.commit()
  expect(items.map(item => item.id)).toEqual(['b', 'c', 'a'])
})
