import { z } from 'zod'

export const cdpHeapUsageSchema = z.object({
  usedSize: z.number().nonnegative(),
  totalSize: z.number().nonnegative(),
})

export const cdpDomCountersSchema = z.object({
  documents: z.number().int().nonnegative(),
  nodes: z.number().int().nonnegative(),
  jsEventListeners: z.number().int().nonnegative(),
})

export const cdpAxValueSchema = z.object({
  value: z.unknown().optional(),
}).passthrough()

export const cdpAxPropertySchema = z.object({
  name: z.string(),
  value: cdpAxValueSchema,
}).passthrough()

export const cdpAxNodeSchema = z.object({
  backendDOMNodeId: z.number().int().positive().optional(),
  description: cdpAxValueSchema.optional(),
  frameId: z.string().min(1).optional(),
  ignored: z.boolean(),
  name: cdpAxValueSchema.optional(),
  nodeId: z.string().min(1),
  parentId: z.string().min(1).optional(),
  properties: z.array(cdpAxPropertySchema).optional(),
  role: cdpAxValueSchema.optional(),
  value: cdpAxValueSchema.optional(),
}).passthrough()

export const cdpAxTreeSchema = z.object({
  nodes: z.array(cdpAxNodeSchema),
}).passthrough()

export const cdpDocumentSchema = z.object({
  root: z.object({
    backendNodeId: z.number().int().positive().optional(),
    frameId: z.string().min(1).optional(),
    nodeId: z.number().int().positive().optional(),
  }).passthrough(),
}).passthrough()

export const cdpFrameTreeNodeSchema = z.object({
  childFrames: z.array(z.unknown()).optional(),
  frame: z.object({
    id: z.string().min(1),
    parentId: z.string().optional(),
    loaderId: z.string().optional(),
    securityOrigin: z.string().optional(),
    url: z.string().optional(),
  }).passthrough(),
}).passthrough()

export const cdpFrameTreeSchema = z.object({
  frameTree: z.unknown(),
}).passthrough()

export const cdpRectangleSchema = z.tuple([
  z.number(),
  z.number(),
  z.number(),
  z.number(),
])

const cdpRareStringsSchema = z.object({
  index: z.array(z.number().int().nonnegative()),
  value: z.array(z.number().int().min(-1)),
})

export const cdpDomSnapshotSchema = z.object({
  documents: z.array(z.object({
    frameId: z.number().int().nonnegative(),
    layout: z.object({
      bounds: z.array(cdpRectangleSchema),
      nodeIndex: z.array(z.number().int().nonnegative()),
      text: z.array(z.number().int()).optional(),
    }),
    nodes: z.object({
      attributes: z.array(z.array(z.number().int().min(-1))).optional(),
      backendNodeId: z.array(z.number().int().nonnegative()),
      inputValue: cdpRareStringsSchema.optional(),
      textValue: cdpRareStringsSchema.optional(),
      nodeName: z.array(z.number().int().nonnegative()).optional(),
      parentIndex: z.array(z.number().int()).optional(),
    }),
  })),
  strings: z.array(z.string()),
})

export const cdpLayoutMetricsSchema = z.object({
  cssContentSize: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional(),
  visualViewport: z.object({ clientHeight: z.number().nonnegative() }).optional(),
  cssVisualViewport: z.object({
    zoom: z.number().positive().optional(),
    clientHeight: z.number().nonnegative(),
    clientWidth: z.number().nonnegative(),
    pageX: z.number(),
    pageY: z.number(),
  }),
})

export const cdpIsolatedWorldSchema = z.object({ executionContextId: z.number().int().positive() })

export const cdpQuerySelectorSchema = z.object({ nodeId: z.number().int().nonnegative() })

export const cdpDescribeNodeSchema = z.object({
  node: z.object({
    backendNodeId: z.number().int().positive(),
    frameId: z.string().min(1).optional(),
    nodeName: z.string().optional(),
  }),
})

export const cdpAttachedFrameSchema = z.object({
  sessionId: z.string().min(1),
  targetInfo: z.object({
    type: z.literal('iframe'),
    targetId: z.string().min(1),
    parentFrameId: z.string().min(1).optional(),
  }),
})

export const cdpFrameOwnerSchema = z.object({ backendNodeId: z.number().int().positive() })

export const cdpResolveNodeSchema = z.object({
  object: z.object({
    objectId: z.string().min(1),
  }).passthrough(),
}).passthrough()

export const cdpRuntimeResultSchema = z.object({
  exceptionDetails: z.unknown().optional(),
  result: z.object({
    value: z.unknown().optional(),
  }).passthrough(),
}).passthrough()

export const cdpBoxModelSchema = z.object({
  model: z.object({
    border: z.array(z.number()).length(8),
    content: z.array(z.number()).length(8),
  }).passthrough(),
}).passthrough()

export const browserTargetFieldMetadataSchema = z.object({
  ariaLabel: z.string().max(1_024),
  autocomplete: z.string().max(1_024),
  id: z.string().max(1_024),
  label: z.string().max(1_024),
  name: z.string().max(1_024),
  placeholder: z.string().max(1_024),
  type: z.string().max(1_024),
}).strict()

export const browserTargetActionabilitySchema = z.object({
  connected: z.boolean(),
  covered: z.boolean(),
  disabled: z.boolean(),
  editable: z.boolean(),
  fieldMetadata: browserTargetFieldMetadataSchema,
  focusable: z.boolean(),
  readOnly: z.boolean(),
  selectable: z.boolean(),
  stable: z.boolean(),
  visible: z.boolean(),
}).strict()

export type CdpAxNode = z.infer<typeof cdpAxNodeSchema>
export type CdpAxProperty = z.infer<typeof cdpAxPropertySchema>
