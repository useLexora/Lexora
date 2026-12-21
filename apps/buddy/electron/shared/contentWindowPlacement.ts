import { z } from 'zod'

export const contentWindowPlacementSchema = z.object({
  x: z.number().int().min(-2147483648).max(2147483647).optional(),
  y: z.number().int().min(-2147483648).max(2147483647).optional(),
  width: z.number().int().positive().max(32768),
  height: z.number().int().positive().max(32768),
}).strict().refine(value => (value.x === undefined) === (value.y === undefined))

export const contentOverlayRegionsSchema = z.array(z.object({
  x: z.number().min(-32768).max(32768),
  y: z.number().min(-32768).max(32768),
  width: z.number().positive().max(32768),
  height: z.number().positive().max(32768),
  radius: z.number().nonnegative().max(32768),
}).strict()).max(32)

export type ContentOverlayRegion = z.infer<typeof contentOverlayRegionsSchema>[number]

export const contentWindowDragPointSchema = z.object({
  x: z.number().int().min(-2147483648).max(2147483647),
  y: z.number().int().min(-2147483648).max(2147483647),
}).strict()

export const contentWindowOpenOptionsSchema = z.object({
  inactive: z.boolean().optional(),
  dropInOpener: contentWindowDragPointSchema.optional(),
})

export const contentWindowDragGeometrySchema = z.object({
  width: z.number().int().positive().max(32768),
  height: z.number().int().positive().max(32768),
  grabX: z.number().int().nonnegative(),
  grabY: z.number().int().nonnegative(),
  captureOrigin: contentWindowDragPointSchema.optional(),
  captureSource: z.string().min(1).max(128).optional(),
  windowAnchor: z.object({ name: z.string().min(1).max(128), point: contentWindowDragPointSchema }).strict().optional(),
  commitWidth: z.number().int().positive().max(32768).optional(),
  commitHeight: z.number().int().positive().max(32768).optional(),
  commitGrabX: z.number().int().nonnegative().optional(),
  commitGrabY: z.number().int().nonnegative().optional(),
}).strict().refine(value =>
  value.grabX < value.width
  && value.grabY < value.height
  && (value.commitWidth === undefined) === (value.commitHeight === undefined)
  && (value.commitGrabX === undefined || value.commitGrabX < (value.commitWidth ?? value.width))
  && (value.commitGrabY === undefined || value.commitGrabY < (value.commitHeight ?? value.height)),
)

export type ContentWindowOpenOptions = z.infer<typeof contentWindowOpenOptionsSchema>
export type ContentWindowPlacement = z.infer<typeof contentWindowPlacementSchema>
export type ContentWindowDragMode = 'task' | 'task-window' | 'task-cursor' | 'task-native' | null
export type ContentWindowDragPoint = z.infer<typeof contentWindowDragPointSchema>
export type ContentWindowDragGeometry = z.infer<typeof contentWindowDragGeometrySchema>
export interface ContentWindowDragHost {
  name: string
  bounds: Required<ContentWindowPlacement>
  contentBounds: Required<ContentWindowPlacement>
  zoomFactor: number
  focused?: boolean
  alwaysOnTop?: boolean
  blocker?: boolean
}

export function frontmostDragHost(candidates: ContentWindowDragHost[]) {
  const top = candidates.filter(host => host.alwaysOnTop)
  const layer = top.length ? top : candidates
  if (layer.some(host => host.blocker))
    return undefined
  if (layer.length === 1)
    return layer[0]
  return layer.find(host => host.focused)
}
export interface ContentWindowDragSession {
  ticket: string
  hosts: ContentWindowDragHost[]
  /** Windows captured pointer events use source pixels for client coordinates and destination DIP for screen coordinates. */
  pixelMapping?: {
    sourceOrigin: ContentWindowDragPoint
    sourceScale: number
    displays: { bounds: Required<ContentWindowPlacement>, origin: ContentWindowDragPoint, scale: number }[]
  }
  /** Single-use about:blank window name, valid only during this task drag. */
  previewName?: string
}
