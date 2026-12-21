import { h } from 'vue'

export { Window20Regular as ExistingWindowIcon } from '@vicons/fluent'

function windowTransferIcon(top: number, wing: string, dock?: string) {
  return () => h('svg', {
    'viewBox': '0 0 24 24',
    'fill': 'none',
    'stroke': 'currentColor',
    'stroke-width': 1.2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': true,
  }, [
    h('rect', { x: 5.5, y: top, width: 13, height: 13.75, rx: 3 }),
    h('path', { d: `M5.5 ${top + 3.5}h13` }),
    h('path', { d: wing }),
    h('path', { d: wing, transform: 'translate(24 0) scale(-1 1)' }),
    dock && h('path', { d: dock }),
  ])
}

export const DetachWindowIcon = windowTransferIcon(
  6,
  'M6.75 6.55C4 1.8 1 2.9 3.75 6.25C1.1 5.25 2.25 9 5.5 9.75',
)

export const ReturnToMainWindowIcon = windowTransferIcon(
  3.25,
  'M5.5 6.25C.25 12.25 2.5 16.25 5.5 12',
  'M3.25 16.75v.5a3 3 0 0 0 3 3h11.5a3 3 0 0 0 3-3v-.5',
)
