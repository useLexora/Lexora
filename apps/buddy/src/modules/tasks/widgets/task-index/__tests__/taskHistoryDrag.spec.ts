// @vitest-environment jsdom
import type { DesktopTaskPinnedItem } from '@buddy-electron/shared/desktopApi'
import { expect, it } from 'vitest'
import { historyAutoScrollStep } from '../taskHistoryAutoScroll'
import { outsideHistorySideBorders, pinnedHistoryInsertion, sortInsertionEdge } from '../taskHistoryInsertion'
import { reorderDesktopTaskPinnedItems, reorderTaskRowKeys } from '../taskPinnedItems'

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

it('starts window tear-off only beyond the history side borders', () => {
  const bounds = { left: 10, right: 210 }
  expect(outsideHistorySideBorders({ x: 9 }, bounds)).toBe(true)
  expect(outsideHistorySideBorders({ x: 211 }, bounds)).toBe(true)
  for (const x of [10, 70, 210])
    expect(outsideHistorySideBorders({ x }, bounds)).toBe(false)
})

it('reorders row keys within the same list', () => {
  const keys = ['conversation:a', 'conversation:b', 'conversation:c']
  expect(reorderTaskRowKeys(keys, 'conversation:a', 'conversation:c', 'after')).toEqual(['conversation:b', 'conversation:c', 'conversation:a'])
  expect(reorderTaskRowKeys(keys, 'conversation:c', 'conversation:a', 'before')).toEqual(['conversation:c', 'conversation:a', 'conversation:b'])
  expect(reorderTaskRowKeys(keys, 'conversation:a', 'conversation:a', 'after')).toEqual(keys)
})

it('sorts from anywhere inside a history row, splitting on its midpoint', () => {
  const row = document.createElement('div')
  row.getBoundingClientRect = () => ({ left: 10, right: 210, top: 20, bottom: 54, height: 34 }) as DOMRect
  const at = (x: number, y: number) => sortInsertionEdge(row, { x, y })
  expect(at(70, 20)).toBe('before')
  expect(at(70, 36)).toBe('before')
  expect(at(70, 37)).toBe('after')
  expect(at(70, 53.9)).toBe('after')
  for (const miss of [at(9, 30), at(210, 30), at(70, 19), at(70, 54)])
    expect(miss).toBeNull()
})

it('auto-scrolls the history viewport near its top and bottom edges', () => {
  const bounds = { top: 100, bottom: 500 }
  expect(historyAutoScrollStep(bounds, 250)).toBe(0)
  expect(historyAutoScrollStep(bounds, 100 + 36)).toBe(0)
  expect(historyAutoScrollStep(bounds, 100 + 18)).toBe(-6)
  expect(historyAutoScrollStep(bounds, 100)).toBe(-12)
  expect(historyAutoScrollStep(bounds, 500 - 18)).toBe(6)
  expect(historyAutoScrollStep(bounds, 500)).toBe(12)
  expect(historyAutoScrollStep({ top: 100, bottom: 160 }, 100)).toBe(0)
})
