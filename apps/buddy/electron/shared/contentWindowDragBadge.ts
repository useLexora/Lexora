export const DRAG_BADGE = { minWidth: 96, maxWidth: 256, height: 36, radius: 8, scale: 2 } as const
export const TASK_DRAG_CARD = { width: 420, height: 280, grabX: 118, grabY: 18 } as const

export function taskDragCardPosition(point: { x: number, y: number }, scale = 1) {
  return {
    x: Math.round(point.x - TASK_DRAG_CARD.grabX * scale),
    y: Math.round(point.y - TASK_DRAG_CARD.grabY * scale),
  }
}
