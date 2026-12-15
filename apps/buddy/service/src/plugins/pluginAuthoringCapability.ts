import type { BuddyCapability, BuddyCapabilityContext } from '../agent/extensions/BuddyCapability'
import type { PluginAuthoringService } from './PluginAuthoringService'
import type { PluginAuthoringHost } from './PluginHost'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { extensionIdentityRequestSchema } from '../../../shared/extensions/extensionAuthoring'
import { workbenchCapabilityKinds } from '../../../shared/workbench/workbenchContributionCatalog'
import { toPiToolGroup } from '../agent/extensions/piToolGroup'

const PLUGIN_TOOLS = toPiToolGroup({ name: 'lexora_plugin', description: 'Inspect workbench plugins and prepare plugin identities. Building requires a local workspace.', tools: [{ name: 'build' }, { name: 'inspect' }, { name: 'capabilities' }, { name: 'identity' }] })

const name = PLUGIN_TOOLS.build.name
const inspectName = PLUGIN_TOOLS.inspect.name
const capabilitiesName = PLUGIN_TOOLS.capabilities.name
const identityName = PLUGIN_TOOLS.identity.name
const identityParameters = Type.Object({
  slug: Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9-]*$', description: 'A short readable plugin command namespace, chosen from its purpose. This is not an author name and need not be unique.' }),
  author: Type.Optional(Type.String({ maxLength: 1024, description: 'Optional author display name, at most 80 visible characters. Unicode is supported. Omit to use the saved default; empty means unsigned. Do not infer from OS or Git accounts.' })),
}, { additionalProperties: false })
const capabilitiesParameters = Type.Object({
  kind: Type.Optional(Type.Union(workbenchCapabilityKinds.map(kind => Type.Literal(kind)))),
  target: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'Exact target from the host catalog. Omit both filters for a compact index; specify either for detailed contracts.' })),
}, { additionalProperties: false })
const inspectParameters = Type.Object({ id: Type.String({ maxLength: 120, pattern: '^[a-z][a-z0-9-]*\\.[a-z][a-z0-9-]*$', description: 'Plugin ID to inspect. This only reads host status; it does not start or install the plugin.' }) }, { additionalProperties: false })
const parameters = Type.Object({
  source: Type.String({ minLength: 1, maxLength: 4096, description: 'Plugin source directory containing extension.json, relative to the workspace or absolute.' }),
  output: Type.String({ minLength: 1, maxLength: 4096, description: 'New .lexora-extension file outside the source directory. Existing files are never overwritten.' }),
  review: Type.Optional(Type.Boolean({ description: 'Show the user an installation review after building. Never installs automatically.' })),
}, { additionalProperties: false })

export function createPluginAuthoringCapability(context: BuddyCapabilityContext, host: PluginAuthoringHost, builder: PluginAuthoringService): BuddyCapability {
  const canBuild = !context.linuxWorkspace
  const tools = canBuild ? Object.values(PLUGIN_TOOLS) : [PLUGIN_TOOLS.inspect, PLUGIN_TOOLS.capabilities, PLUGIN_TOOLS.identity]
  const keywords = 'plugin extension create identity author inspect capabilities 插件 创建 身份 作者 诊断 插槽'
  return {
    classify(event) {
      if (event.toolName === identityName)
        return Check(identityParameters, event.input) ? { access: 'read', paths: [] } : { blocked: true, reason: 'VALIDATION_FAILED' }
      if (event.toolName === capabilitiesName)
        return Check(capabilitiesParameters, event.input) ? { access: 'read', paths: [] } : { blocked: true, reason: 'VALIDATION_FAILED' }
      if (event.toolName === inspectName)
        return Check(inspectParameters, event.input) ? { access: 'read', paths: [] } : { blocked: true, reason: 'VALIDATION_FAILED' }
      if (event.toolName !== name)
        return null
      if (!canBuild)
        return { blocked: true, reason: 'EXTENSION_BUILD_REQUIRES_LOCAL_WORKSPACE' }
      if (!Check(parameters, event.input))
        return { blocked: true, reason: 'VALIDATION_FAILED' }
      return { access: 'write', paths: [{ path: event.input.source, mode: 'existing' }, { path: event.input.output, mode: 'create' }] }
    },
    disclosure: [{ source: { kind: 'builtin', id: 'plugins', title: 'Plugin authoring' }, exposure: 'on_demand', keywords: canBuild ? `${keywords} build 编译 校验 安装` : keywords, tools }],
    extension: {
      name: 'lexora-plugin-authoring',
      factory(pi) {
        pi.registerTool(defineTool({
          ...PLUGIN_TOOLS.identity,
          label: 'Prepare plugin identity',
          parameters: identityParameters,
          description: 'Generate a new stable plugin ID and read the default author signature. Call only when creating a new independent plugin, then save the returned identity and engine requirement into extension.json. For edits or rebuilding, reuse the existing manifest ID. If a supplied author or slug is invalid, explain the rule and ask the user to choose a suitable name; never silently replace it. Does not write files, install or authenticate an author.',
          async execute(_toolCallId, input, signal) {
            const parsed = extensionIdentityRequestSchema.safeParse(input)
            if (!parsed.success)
              return response({ ok: false, code: 'EXTENSION_IDENTITY_INVALID', diagnostics: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`), nextAction: 'Explain the invalid fields and ask the user to choose suitable names before retrying. Do not silently replace or truncate them.' })
            try {
              const abort = signal ? AbortSignal.any([signal, context.signal]) : context.signal
              const identity = await host.identity(parsed.data, abort)
              return response({ ok: true, ...identity })
            }
            catch { return response({ ok: false, code: 'EXTENSION_IDENTITY_FAILED' }) }
          },
        }))
        pi.registerTool(defineTool({
          ...PLUGIN_TOOLS.capabilities,
          label: 'Discover plugin capabilities',
          parameters: capabilitiesParameters,
          description: 'Query the actual Lexora host for contribution targets and runtime capabilities. No filters returns a compact index; filter by kind or exact target for sizing, selection, scope and interaction rules. Read-only.',
          async execute(_toolCallId, input, signal) {
            if (!Check(capabilitiesParameters, input))
              return response({ ok: false, code: 'VALIDATION_FAILED' })
            try {
              const abort = signal ? AbortSignal.any([signal, context.signal]) : context.signal
              const capabilities = await host.capabilities(input, abort)
              return response({ ok: true, ...capabilities })
            }
            catch { return response({ ok: false, code: 'EXTENSION_CAPABILITIES_FAILED' }) }
          },
        }))
        pi.registerTool(defineTool({
          ...PLUGIN_TOOLS.inspect,
          label: 'Inspect plugin',
          parameters: inspectParameters,
          description: 'Read a Lexora plugin installation, pending update, runtime views, errors and available entry commands from the actual desktop host. Does not install, activate, execute commands, read private plugin data or prove visual and media behavior.',
          async execute(_toolCallId, input, signal) {
            if (!Check(inspectParameters, input))
              return response({ ok: false, code: 'VALIDATION_FAILED' })
            try {
              const abort = signal ? AbortSignal.any([signal, context.signal]) : context.signal
              const status = await host.inspect(input.id, abort)
              return response({ ok: true, ...status })
            }
            catch { return response({ ok: false, code: 'EXTENSION_INSPECTION_FAILED' }) }
          },
        }))
        if (canBuild) {
          pi.registerTool(defineTool({
            ...PLUGIN_TOOLS.build,
            label: 'Build plugin',
            parameters,
            description: 'Validate and compile a self-contained Lexora TS/JS plugin using the isolated built-in compiler, and write an installable package. Returns the actual id, name, author (empty means unsigned), version and diagnostics. Author signature is the manifest author field, independent of the ID prefix; changing an author must not regenerate or rename the ID. Does not run plugin code, install dependencies or install plugins. Optionally opens the user installation review.',
            async execute(toolCallId, input, signal) {
              if (!Check(parameters, input))
                return response({ ok: false, code: 'VALIDATION_FAILED', diagnostics: [] })
              return response(await builder.build(context, toolCallId, input, signal))
            },
          }))
        }
        pi.on('tool_result', (event) => {
          if (tools.some(tool => tool.name === event.toolName) && event.details && typeof event.details === 'object' && 'ok' in event.details && event.details.ok === false)
            return { isError: true }
        })
      },
    },
  }
}

function response(value: Record<string, unknown> & { ok: boolean }) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: value, isError: !value.ok }
}
