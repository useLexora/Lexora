import { h } from 'vue'

export { Window20Regular as ExistingWindowIcon } from '@vicons/fluent'

function windowTransferIcon(arrow: string) {
  return () => h('svg', {
    'viewBox': '0 0 24 24',
    'fill': 'none',
    'stroke': 'currentColor',
    'stroke-width': 1.25,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': true,
  }, [
    h('path', { d: 'M15.75 8.25V6a2.25 2.25 0 0 0-2.25-2.25H6A2.25 2.25 0 0 0 3.75 6v12A2.25 2.25 0 0 0 6 20.25h7.5A2.25 2.25 0 0 0 15.75 18M3.75 8.25h12' }),
    h('path', { d: arrow }),
  ])
}

export const DetachWindowIcon = windowTransferIcon('M9.75 13.5h10.5m-3.25-3.25 3.25 3.25-3.25 3.25')
export const ReturnToMainWindowIcon = windowTransferIcon('M20.25 13.5H9.75m3.25-3.25-3.25 3.25 3.25 3.25')
