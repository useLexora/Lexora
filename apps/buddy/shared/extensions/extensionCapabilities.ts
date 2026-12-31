import { z } from 'zod'
import { connectorRuntimeStateSchema } from '../connectors/connectorState.ts'
import { extensionMcpConnectorContributionSchema } from './extensionMcpConnectors.ts'
import { extensionSubagentContributionSchema } from './extensionSubagents.ts'

export const extensionCapabilityDescriptorSchema = z.object({
  extensionId: z.string().min(1),
  extensionName: z.string().min(1),
  revision: z.string().min(1),
  enabled: z.boolean(),
  programsSuspended: z.literal(true).optional(),
  mcpConnectors: z.array(extensionMcpConnectorContributionSchema),
  subagents: z.array(extensionSubagentContributionSchema),
  skills: z.array(z.string().min(1)).default([]),
}).strict()

export type ExtensionCapabilityDescriptor = z.infer<typeof extensionCapabilityDescriptorSchema>

export const extensionCapabilityImpactSchema = z.object({
  retained: z.array(z.object({ kind: z.enum(['mcp', 'subagent']), name: z.string() }).strict()),
  dependents: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
}).strict()
export type ExtensionCapabilityImpact = z.infer<typeof extensionCapabilityImpactSchema>

export const extensionCapabilityImpactRpc = {
  method: 'extensions.capabilities.impact',
  input: z.object({ extensionId: z.string().min(1).max(120) }).strict(),
  response: extensionCapabilityImpactSchema,
} as const

export const extensionMcpViewInputSchema = z.object({ contributionId: z.string().min(1).max(64) }).strict()
const extensionMcpTargetSchema = extensionMcpViewInputSchema.extend({
  extensionId: z.string().min(1).max(120),
  revision: z.string().min(1),
})
const mcpJsonObject = z.record(z.string(), z.json())
const request = mcpJsonObject.refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 16 * 1024, 'MCP view request is too large')
export const extensionMcpViewRequestSchema = extensionMcpViewInputSchema.extend({ request })
export const extensionMcpViewTargetSchema = extensionMcpTargetSchema.extend({ request })
export const extensionMcpViewResultSchema = z.object({ data: mcpJsonObject }).strict().refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 6 * 1024 * 1024, 'MCP view response is too large')
export type ExtensionMcpViewTarget = z.infer<typeof extensionMcpViewTargetSchema>
export type ExtensionMcpViewResult = z.infer<typeof extensionMcpViewResultSchema>

const extensionMcpStatusSchema = z.object({
  enabled: z.boolean(),
  executionConfirmed: z.boolean(),
  status: connectorRuntimeStateSchema.shape.status,
}).strict()
export type ExtensionMcpTarget = z.infer<typeof extensionMcpTargetSchema>
export type ExtensionMcpStatus = z.infer<typeof extensionMcpStatusSchema>
export type ExtensionMcpHandler = (input: ExtensionMcpTarget, signal?: AbortSignal) => Promise<ExtensionMcpStatus>

export const extensionMcpViewRpc = {
  'mcp.getStatus': { method: 'extensions.capabilities.mcpStatus', input: extensionMcpTargetSchema, response: extensionMcpStatusSchema },
  'mcp.stop': { method: 'extensions.capabilities.stopMcp', input: extensionMcpTargetSchema, response: extensionMcpStatusSchema },
  'mcp.view': { method: 'extensions.capabilities.mcpView', input: extensionMcpViewTargetSchema, response: extensionMcpViewResultSchema },
} as const

export const extensionCapabilityApplyRpc = {
  method: 'extensions.capabilities.apply',
  input: z.object({
    descriptors: z.array(extensionCapabilityDescriptorSchema).max(512),
    clearExtensionId: z.string().min(1).max(120).optional(),
  }).strict(),
  response: z.null(),
} as const

export const extensionCapabilitiesRpc = {
  apply: extensionCapabilityApplyRpc.method,
  list: 'extensions.capabilities.list',
  changed: 'extensions.capabilities.changed',
  impact: extensionCapabilityImpactRpc.method,
} as const
