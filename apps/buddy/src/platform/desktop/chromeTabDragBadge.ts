import { DRAG_BADGE } from '@buddy-electron/shared/contentWindowDragBadge'

const glyphs = {
  task: 'M8 1.5 14.5 8 8 14.5 1.5 8Z M8 5 11 8 8 11 5 8Z',
  file: 'M3.5 2h5.75L13 5.75V14H3.5Z M9 2.5V6h3.5 M6 9h4.5 M6 11.5h3.5',
  folder: 'M1.5 4a1 1 0 0 1 1-1h3.75L8 5h5.5a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z',
  browser: 'M14.3 8a6.3 6.3 0 1 1-12.6 0 6.3 6.3 0 1 1 12.6 0Z M1.8 8h12.4 M8 1.7c-3.7 3.3-3.7 9.3 0 12.6 3.7-3.3 3.7-9.3 0-12.6Z',
  changes: 'M5.5 4.5 2 8l3.5 3.5 M10.5 4.5 14 8l-3.5 3.5 M9 3.5l-2 9',
  terminal: 'M2 3h12v10H2Z M4.25 6l2 2-2 2 M8 10h3.5',
  extension: 'M2 2h4.5v4.5H2Z M9.5 2H14v4.5H9.5Z M2 9.5h4.5V14H2Z M9.5 9.5H14V14H9.5Z',
} as const

export function dragBadgeIconPath(icon: string): string {
  return Object.hasOwn(glyphs, icon) ? glyphs[icon as keyof typeof glyphs] : glyphs.file
}

function fitTitle(ctx: CanvasRenderingContext2D, value: string, space: number) {
  const title = value.slice(0, 320).replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, ' ').trim() || 'Lexora'
  if (ctx.measureText(title).width <= space)
    return title
  const clusters = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(title)].map(s => s.segment)
  let lo = 0
  let hi = clusters.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(`${clusters.slice(0, mid).join('')}…`).width <= space)
      lo = mid
    else hi = mid - 1
  }
  return `${clusters.slice(0, lo).join('')}…`
}

export function createChromeTabDragBadge(handle: Element, title: string, icon: string): HTMLCanvasElement | null {
  const doc = handle.ownerDocument
  const win = doc.defaultView
  if (!win || typeof win.Path2D !== 'function')
    return null
  const style = win.getComputedStyle(handle)
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx)
    return null
  const color = (token: string, fallback: string) => style.getPropertyValue(`--buddy-${token}`).trim() || fallback
  const font = `500 13px ${style.getPropertyValue('--buddy-font-ui').trim() || style.fontFamily || 'system-ui'}`
  ctx.font = font
  const textX = 38
  const right = 12
  const label = fitTitle(ctx, title, DRAG_BADGE.maxWidth - textX - right)
  const width = Math.max(DRAG_BADGE.minWidth, Math.min(DRAG_BADGE.maxWidth, Math.ceil(ctx.measureText(label).width) + textX + right))
  const { height, radius, scale } = DRAG_BADGE
  canvas.width = width * scale
  canvas.height = height * scale
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  ctx.scale(scale, scale)
  ctx.beginPath()
  ctx.roundRect(0, 0, width, height, radius)
  ctx.fillStyle = 'Canvas'
  ctx.fill()
  ctx.fillStyle = color('surface-raised', 'Canvas')
  ctx.fill()
  ctx.fillStyle = color('accent-surface-subtle', 'transparent')
  ctx.fill()
  ctx.beginPath()
  ctx.roundRect(0.5, 0.5, width - 1, height - 1, radius - 0.5)
  ctx.strokeStyle = color('border-strong', 'GrayText')
  ctx.stroke()
  ctx.beginPath()
  ctx.roundRect(7, 7, 22, 22, 5)
  ctx.fillStyle = color('accent-surface', 'ButtonFace')
  ctx.fill()
  ctx.save()
  ctx.translate(10, 10)
  ctx.lineWidth = 1.4
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.strokeStyle = color('accent-text', 'CanvasText')
  ctx.stroke(new win.Path2D(dragBadgeIconPath(icon)))
  ctx.restore()
  ctx.fillStyle = color('text-strong', style.color || 'CanvasText')
  ctx.font = font
  ctx.textBaseline = 'middle'
  ctx.fillText(label, textX, height / 2 + 0.5)
  return canvas
}
