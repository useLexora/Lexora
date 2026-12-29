import { h } from 'vue'

const outline = {
  'viewBox': '0 0 24 24',
  'stroke': 'currentColor',
  'stroke-width': 1.85,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'fill': 'none',
  'aria-hidden': true,
}

function SplitDiffIcon() {
  return h('svg', outline, [
    h('rect', { x: 2.75, y: 4.5, width: 18.5, height: 15, rx: 2.5 }),
    h('path', { d: 'M12 5v14' }),
    h('path', { d: 'M3.6 6h7.5v12H3.6z', fill: 'currentColor', opacity: 0.13, stroke: 'none' }),
  ])
}

function InlineDiffIcon() {
  return h('svg', outline, [
    h('rect', { x: 3, y: 3.75, width: 18, height: 6.25, rx: 1.7 }),
    h('rect', { x: 3, y: 14, width: 18, height: 6.25, rx: 1.7 }),
    h('rect', { x: 4, y: 14.75, width: 16, height: 4.75, rx: 1, fill: 'currentColor', opacity: 0.15, stroke: 'none' }),
  ])
}

export function diffLayoutIcon(sideBySide: boolean) {
  return sideBySide ? SplitDiffIcon : InlineDiffIcon
}
