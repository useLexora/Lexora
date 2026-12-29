import type { DropdownOption } from 'naive-ui'
import { computed, shallowRef } from 'vue'

interface MenuPoint { x: number, y: number }
interface MenuDropdown extends MenuPoint {
  'trigger': 'manual'
  'show': boolean
  'options': DropdownOption[]
  'onUpdate:show': (show: boolean) => void
}

export function useContextMenu<T = void>() {
  const current = shallowRef<(MenuPoint & { target: T }) | null>(null)
  const target = computed(() => current.value?.target ?? null)

  function open({ x, y }: MenuPoint, target: T) {
    current.value = { x, y, target }
  }

  function close() {
    current.value = null
  }

  function dropdown(resolve: (target: T) => DropdownOption[], dismiss = close) {
    const controls = {
      'trigger': 'manual' as const,
      'onUpdate:show': (show: boolean) => {
        if (!show && current.value)
          dismiss()
      },
    }
    return computed<MenuDropdown>((previous) => {
      const request = current.value
      const options = request && resolve(request.target)
      if (request && options?.length)
        return { ...controls, show: true, x: request.x, y: request.y, options }
      return previous ? { ...previous, show: false } : { ...controls, show: false, x: 0, y: 0, options: [] }
    })
  }

  return { target, open, close, dropdown }
}
