import { describe, expect, it } from 'vitest'
import { shallowRef } from 'vue'
import { useContextMenu } from '../useContextMenu'

describe('coordinate menu lifecycle', () => {
  it('releases the action target immediately but keeps the last visible position and rows through dismissal', () => {
    const menu = useContextMenu<{ id: string }>()
    const dropdown = menu.dropdown(target => [{ key: target.id }])
    const point = { x: 420, y: 280 }
    const target = { id: 'first' }
    menu.open(point, target)
    expect(menu.target.value).toBe(target)
    const visible = dropdown.value
    expect(visible).toMatchObject({ show: true, ...point, options: [{ key: 'first' }] })

    visible['onUpdate:show'](false)
    expect(menu.target.value).toBeNull()
    expect(dropdown.value).toEqual({ ...visible, show: false })
    menu.open({ x: 0, y: 80 }, { id: 'next' })
    expect(dropdown.value).toMatchObject({ show: true, x: 0, y: 80, options: [{ key: 'next' }] })
  })

  it('does not move a leaving menu to an unready target or show a cancelled result', () => {
    const menu = useContextMenu<string>()
    const ready = shallowRef('first')
    const dropdown = menu.dropdown(id => ready.value === id ? [{ key: id }] : [])
    menu.open({ x: 90, y: 120 }, 'first')
    const first = dropdown.value
    menu.open({ x: 300, y: 400 }, 'pending')
    expect(dropdown.value).toEqual({ ...first, show: false })
    menu.close()
    ready.value = 'pending'
    expect(dropdown.value).toEqual({ ...first, show: false })
  })
})
