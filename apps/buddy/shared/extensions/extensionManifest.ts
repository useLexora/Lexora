import { satisfies, valid, validRange } from 'semver'
import { z } from 'zod'
import { fileOpeningExtensionSchema, fileOpeningLocationSchema } from '../files/fileOpening.ts'
import { fileIconThemeContributionSchema } from '../icons/fileIconTheme.ts'
import { workspaceProgramNameSchema } from '../spaces/workspaceProgram.ts'
import { themeContributionSchema } from '../theme/themeDocument.ts'
import { workbenchSlashSchema } from '../workbench/workbenchCommand.ts'
import { workbenchConditionSchema } from '../workbench/workbenchContext.ts'
import { workbenchAnchorSchema, workbenchControls, workbenchControlSchema, workbenchMenuSchema, workbenchMountTargetSchema, workbenchPresentationSchema, workbenchSlots, workbenchSlotSchema } from '../workbench/workbenchUi.ts'
import { extensionAgentSchema } from './extensionAgent.ts'
import { extensionConditionDefinitionSchema } from './extensionConditions.ts'
import { extensionDataSourceSchema } from './extensionData.ts'
import { extensionAuthorSchema } from './extensionIdentity.ts'
import { inferenceContributionSchema, inferenceOriginSchema } from './extensionInference.ts'
import { extensionLocalizationsSchema, extensionMetadataLocalizationsSchema, validateExtensionLocalizations } from './extensionLocalization.ts'
import { extensionMcpConnectorContributionSchema } from './extensionMcpConnectors.ts'
import { extensionMessageChannelSchema, messageChannelProtocolSchema } from './extensionMessageChannels.ts'
import { extensionPathSchema } from './extensionPath.ts'
import { extensionSettingsGroups, extensionSettingsModules, extensionSettingsSchema, validateExtensionSetting } from './extensionSettings.ts'
import { extensionShellContributionSchema } from './extensionShell.ts'
import { extensionSkillContributionSchema, extensionSkillRoots } from './extensionSkills.ts'
import { extensionSubagentContributionSchema, subagentConnectorReferences } from './extensionSubagents.ts'

export const EXTENSION_API_VERSION = 5
export const extensionExecutionScopeSchema = z.enum(['desktop', 'service'])
export type ExtensionExecutionScope = z.infer<typeof extensionExecutionScopeSchema>
export const EXTENSION_ICON_LIMIT = 64 * 1024
export const extensionIconUrlSchema = z.string().max(Math.ceil(EXTENSION_ICON_LIMIT / 3) * 4 + 40).regex(/^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
export const extensionIdSchema = z.string().max(120).regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/)
export const extensionVersionSchema = z.string().max(80).refine(value => valid(value) === value, 'Invalid semantic version')
export { extensionPathSchema } from './extensionPath.ts'

const contributionId = z.string().min(1).max(180).regex(/^[a-z][a-z0-9.-]+$/)
const fileHandlerBase = {
  id: contributionId,
  title: z.string().min(1).max(100),
  extensions: z.array(fileOpeningExtensionSchema).min(1).max(64).refine(values => new Set(values).size === values.length),
}
const fileHandlerViewSchema = z.object({ view: contributionId, requestDefault: z.boolean().default(true) }).strict()
const fileHandlerSchema = z.object({
  ...fileHandlerBase,
  preview: fileHandlerViewSchema.optional(),
  open: fileHandlerViewSchema.optional(),
}).strict().refine(handler => handler.preview || handler.open, 'File handlers require preview or open')
const legacyFileOpenerSchema = z.object({
  ...fileHandlerBase,
  view: contributionId,
  locations: z.array(fileOpeningLocationSchema).min(1).max(2).refine(values => new Set(values).size === values.length),
  requestDefault: z.boolean().default(true),
}).strict()
const placementBase = { id: contributionId, view: contributionId, when: workbenchConditionSchema.optional() }
export const extensionPlacementSchema = z.discriminatedUnion('kind', [
  z.object({
    ...placementBase,
    kind: z.literal('view'),
    interaction: z.enum(['regions', 'exclusive']).optional(),
    target: workbenchMountTargetSchema.optional(),
    presentation: workbenchPresentationSchema.omit({ target: true }).default({}),
    location: z.enum(['workbench.top', 'workbench.bottom', 'workbench.floating']).optional(),
    height: z.number().int().min(32).max(640).optional(),
    width: z.number().int().min(160).max(960).optional(),
  }).strict().superRefine((value, context) => {
    if (!!value.target === !!value.location || (value.target && (value.height !== undefined || value.width !== undefined)))
      context.addIssue({ code: 'custom', message: 'Declare a mount target and presentation, or a legacy location' })
  }).transform(({ id, view, kind, when, target, presentation, location, height, width, interaction }) => ({
    id,
    view,
    kind,
    ...(interaction ? { interaction } : {}),
    ...(when ? { when } : {}),
    target: target ?? 'workbench' as const,
    presentation: location ? { position: location === 'workbench.floating' ? 'absolute' as const : 'static' as const, order: location === 'workbench.top' ? -1 : 1, height: height ?? 56, ...(width === undefined ? {} : { width }), ...presentation } : presentation,
  })),
  z.object({ ...placementBase, kind: z.literal('decoration'), anchor: workbenchAnchorSchema }).strict(),
  z.object({ ...placementBase, kind: z.literal('control'), target: workbenchControlSchema, height: z.number().int().optional(), enabled: z.boolean().optional() }).strict(),
  z.object({ ...placementBase, kind: z.literal('slot'), target: workbenchSlotSchema, height: z.number().int().optional(), enabled: z.boolean().optional() }).strict(),
]).transform((placement, context) => {
  if (placement.kind !== 'slot' && placement.kind !== 'control')
    return placement
  const bounds = (placement.kind === 'slot' ? workbenchSlots[placement.target] : workbenchControls[placement.target]).height
  const height = placement.height ?? bounds.default
  if (height < bounds.min || height > bounds.max)
    context.addIssue({ code: 'custom', message: `Height for ${placement.target} must be ${bounds.min}-${bounds.max}` })
  return { ...placement, height }
})
export type ExtensionPlacement = z.infer<typeof extensionPlacementSchema>
const programNames = z.array(workspaceProgramNameSchema).max(16).refine(names => new Set(names).size === names.length)
export const extensionPermissionsSchema = z.object({
  programs: programNames.optional(),
  remotePrograms: programNames.optional(),
  shells: z.boolean().default(false),
  messageChannels: z.array(messageChannelProtocolSchema).min(1).max(messageChannelProtocolSchema.options.length).refine(protocols => new Set(protocols).size === protocols.length).optional(),
  inference: z.boolean().default(false),
  inferenceGpu: z.boolean().default(false),
  inferenceNetwork: z.array(inferenceOriginSchema).max(8).default([]),
  agent: z.boolean().default(false),
  models: z.boolean().default(false),
  tasks: z.enum(['none', 'read', 'title']).default('none'),
  taskMessages: z.boolean().default(false),
  legacyTaskCleanup: z.boolean().default(false),
  data: z.array(extensionDataSourceSchema).max(extensionDataSourceSchema.options.length).refine(sources => new Set(sources).size === sources.length).default([]),
  windowEffects: z.boolean().default(false),
  controls: z.array(workbenchControlSchema).max(workbenchControlSchema.options.length).default([]),
  notifications: z.boolean().default(false),
  schedules: z.boolean().default(false),
  selectedResource: z.enum(['none', 'read']).default('none'),
  selectedContent: z.boolean().default(false),
  references: z.boolean().default(false),
  clipboardRead: z.boolean().default(false),
  clipboardWrite: z.boolean().default(false),
  localResources: z.boolean().default(false),
  resourceExport: z.boolean().default(false),
  fileEditing: z.boolean().default(false),
  themeManagement: z.boolean().default(false),
  network: z.array(z.string().url().max(512).refine((value) => {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password
  }, 'Expected an HTTPS origin')).max(16).default([]),
})

const extensionPermissionDefaults: Record<string, unknown> = extensionPermissionsSchema.parse({})
export const extensionMetadataSchema = z.object({
  schemaVersion: z.number().int().positive(),
  id: extensionIdSchema,
  name: z.string().min(1).max(100),
  author: extensionAuthorSchema.optional(),
  description: z.string().max(500).default(''),
  icon: extensionPathSchema.refine(value => /\.(?:svg|png|jpe?g|webp)$/i.test(value), 'Expected an SVG, PNG, JPEG or WebP icon').optional(),
  categories: z.array(z.string().min(1).max(40)).max(8).default([]),
  tags: z.array(z.string().min(1).max(40)).max(16).default([]),
  localizations: extensionMetadataLocalizationsSchema,
  version: extensionVersionSchema,
  apiVersion: z.number().int().positive(),
  executionScope: extensionExecutionScopeSchema.optional(),
  engines: z.object({ lexora: z.string().max(100).refine(value => validRange(value) !== null) }).strict(),
})
export type ExtensionMetadata = z.infer<typeof extensionMetadataSchema>

export const extensionManifestSchema = extensionMetadataSchema.extend({
  schemaVersion: z.literal(1),
  localizations: extensionLocalizationsSchema,
  format: z.enum(['compiled', 'source']).default('compiled'),
  apiVersion: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(EXTENSION_API_VERSION)]),
  executionScope: extensionExecutionScopeSchema.default('desktop'),
  entry: extensionPathSchema.optional(),
  styles: z.object({
    uno: z.literal(true),
    safelist: z.array(z.string().min(1).max(256)).max(512).optional(),
  }).strict().optional(),
  dataVersion: z.number().int().min(1).max(10000).default(1),
  dependencies: z.record(extensionIdSchema, z.string().max(100).refine(value => validRange(value) !== null)).default({}),
  permissions: extensionPermissionsSchema.catchall(z.unknown()).prefault({}),
  contributes: z.object({
    skills: z.array(extensionSkillContributionSchema).max(32).default([]),
    mcpConnectors: z.array(extensionMcpConnectorContributionSchema).max(16).default([]),
    subagents: z.array(extensionSubagentContributionSchema).max(16).default([]),
    iconThemes: z.array(fileIconThemeContributionSchema).max(32).default([]),
    themes: z.array(themeContributionSchema).max(64).default([]),
    conditions: z.array(extensionConditionDefinitionSchema).max(32).default([]),
    agent: extensionAgentSchema.optional(),
    inference: inferenceContributionSchema.optional(),
    messageChannels: z.array(extensionMessageChannelSchema).min(1).max(messageChannelProtocolSchema.options.length).optional(),
    shells: extensionShellContributionSchema.optional(),
    settings: extensionSettingsSchema.prefault({}),
    commands: z.array(z.object({ id: contributionId, title: z.string().min(1).max(100), hidden: z.boolean().default(false), slash: workbenchSlashSchema.optional(), when: workbenchConditionSchema.optional() }).strict()).max(64).default([]),
    menus: z.array(z.object({ id: contributionId, command: contributionId, target: workbenchMenuSchema, order: z.number().int().min(-1000).max(1000).default(0), when: workbenchConditionSchema.optional() }).strict()).max(32).default([]),
    views: z.array(z.object({ id: contributionId, title: z.string().min(1).max(100), entry: extensionPathSchema, stateVersion: z.number().int().min(1).max(10000).default(1), resource: z.enum(['selected-file', 'optional-file', 'none']).default('selected-file'), location: z.enum(['context', 'page', 'window-overlay']).default('context'), when: workbenchConditionSchema.optional() }).strict()).max(16).default([]),
    fileHandlers: z.array(fileHandlerSchema).max(32).default([]),
    fileOpeners: z.array(legacyFileOpenerSchema).max(32).default([]),
    launchers: z.array(z.object({ id: contributionId, title: z.string().min(1).max(100), view: contributionId, target: z.enum(['files.sidebar', 'resource.header', 'resource.menu']).optional(), icon: z.enum(['branch', 'graph', 'folder', 'changes']).optional() }).strict()).max(16).default([]),
    placements: z.array(extensionPlacementSchema).max(16).default([]),
    navigation: z.object({ title: z.string().min(1).max(40), view: contributionId, showHeader: z.boolean().default(true), when: workbenchConditionSchema.optional() }).strict().optional(),
  }).transform(({ fileOpeners, ...contributes }) => ({
    ...contributes,
    fileHandlers: [...contributes.fileHandlers, ...fileOpeners.map(({ id, title, extensions, view, locations, requestDefault }) => ({
      id,
      title,
      extensions,
      ...(locations.includes('inline') ? { preview: { view, requestDefault } } : {}),
      ...(locations.includes('standalone') ? { open: { view, requestDefault } } : {}),
    }))],
  })).refine(contributes => contributes.fileHandlers.length <= 32, 'Too many file handlers'),
}).superRefine((manifest, context) => {
  if (manifest.permissions.repositoryWrite === true)
    context.addIssue({ code: 'custom', message: 'Retired extension permission' })
  if (manifest.apiVersion >= 5 && Object.keys(manifest.permissions).some(key => !Object.hasOwn(extensionPermissionsSchema.shape, key)))
    context.addIssue({ code: 'custom', message: 'Unknown API 5 permission' })
  if (manifest.executionScope === 'service' && (manifest.apiVersion < 5 || !manifest.entry || manifest.permissions.schedules))
    context.addIssue({ code: 'custom', message: 'Service execution requires API 5, an entry and no schedules permission' })
  const ids = new Set<string>()
  const settings = manifest.contributes.settings
  const agent = manifest.contributes.agent
  for (const contribution of [...manifest.contributes.skills, ...manifest.contributes.iconThemes, ...manifest.contributes.themes, ...manifest.contributes.conditions, ...manifest.contributes.commands, ...manifest.contributes.views, ...manifest.contributes.placements, ...manifest.contributes.menus, ...manifest.contributes.fileHandlers, ...manifest.contributes.launchers, ...settings.modules, ...settings.groups, ...settings.items, ...agent?.tools ?? [], ...agent?.actions ?? []]) {
    if (!contribution.id.startsWith(`${manifest.id}.`) || ids.has(contribution.id))
      context.addIssue({ code: 'custom', message: 'Contribution IDs must be unique and owned by the extension' })
    ids.add(contribution.id)
  }
  const issue = (message: string) => context.addIssue({ code: 'custom', message })
  const channels = manifest.contributes.messageChannels
  const protocols = manifest.permissions.messageChannels
  if (channels || protocols) {
    const entry = manifest.entry && (/\.m?js$/.test(manifest.entry) || (manifest.format === 'source' && /\.m?ts$/.test(manifest.entry)))
    if (manifest.apiVersion !== 5 || manifest.executionScope !== 'service' || !entry || !channels || !protocols)
      issue('Message channels require an API 5 service module and explicit protocol permissions')
    else if (new Set(channels.map(channel => channel.id)).size !== channels.length || channels.length !== protocols.length || protocols.some(protocol => !channels.some(channel => channel.protocol === protocol)))
      issue('Message channels require unique IDs and exactly one contribution per authorized protocol')
    // A formatter runs without the normal extension context. No second entry point may inherit its input.
    const mixedPermissions = Object.entries(manifest.permissions).some(([key, value]) => key !== 'messageChannels' && JSON.stringify(value) !== JSON.stringify(extensionPermissionDefaults[key]))
    const mixedContributions = Object.entries(manifest.contributes).some(([key, value]) => key !== 'messageChannels' && key !== 'settings' && (Array.isArray(value) ? value.length > 0 : value !== undefined))
    if (mixedPermissions || mixedContributions || settings.items.length || settings.modules.length || settings.groups.length || Object.keys(manifest.dependencies).length)
      issue('Message channel packages cannot declare other permissions, contributions or dependencies')
  }
  const skillRoots = extensionSkillRoots(manifest.contributes.skills)
  if (skillRoots.length && manifest.apiVersion < 4)
    issue('Skill contributions require API 4')
  const { mcpConnectors, subagents, skills } = manifest.contributes
  for (const [field, contributions] of [['mcpConnectors', mcpConnectors], ['subagents', subagents]] as const) {
    if (contributions.length && manifest.apiVersion < 4)
      context.addIssue({ code: 'custom', path: ['contributes', field], message: `${field} contributions require API 4` })
    if (new Set(contributions.map(contribution => contribution.id)).size !== contributions.length)
      context.addIssue({ code: 'custom', path: ['contributes', field], message: `${field} IDs must be unique within their contribution kind` })
  }
  if (manifest.apiVersion < 5 && mcpConnectors.some(connector => connector.transport === 'stdio'))
    issue('Bundled MCP executables require API 5')
  const connectorIds = new Set(mcpConnectors.map(connector => connector.id))
  const skillIds = new Set(skills.map(skill => skill.id))
  for (const [index, subagent] of subagents.entries()) {
    if (subagentConnectorReferences(subagent).some(id => !connectorIds.has(id)))
      context.addIssue({ code: 'custom', path: ['contributes', 'subagents', index, 'tools'], message: 'NPC tools may only reference MCP connectors declared by the same extension' })
    for (const field of ['skills', 'requiredSkills'] as const) {
      if (subagent[field].some(id => !skillIds.has(id)))
        context.addIssue({ code: 'custom', path: ['contributes', 'subagents', index, field], message: 'NPC skills must be declared by the same extension' })
    }
  }
  if (skillRoots.some((root, index) => skillRoots.some((other, otherIndex) => index !== otherIndex && root.startsWith(other))))
    issue('Skill directories must be distinct and must not contain one another')
  if ([manifest.entry, ...manifest.contributes.views.map(view => view.entry)].some(entry => entry && skillRoots.some(root => entry.startsWith(root))))
    issue('Extension entries must not be inside skill directories')
  if (manifest.apiVersion < 3 && (manifest.contributes.iconThemes.length || manifest.contributes.themes.length || manifest.permissions.themeManagement))
    issue('Theme contributions and management require API 3')
  if (manifest.apiVersion < 3 && (manifest.contributes.conditions.length || agent || settings.modules.length || settings.groups.length || settings.items.length || manifest.permissions.agent || manifest.permissions.models || manifest.permissions.taskMessages || manifest.permissions.tasks !== 'none'))
    issue('Agent capabilities and settings require API 3')
  if (manifest.permissions.legacyTaskCleanup && (manifest.apiVersion < 5 || manifest.executionScope !== 'desktop' || (!manifest.contributes.views.length && !manifest.contributes.menus.some(menu => menu.target === 'extension.actions'))))
    context.addIssue({ code: 'custom', message: 'Legacy task cleanup requires API 5 and a desktop view or plugin action' })
  if (manifest.apiVersion < 4 && (manifest.permissions.references || manifest.permissions.fileEditing))
    issue('References and file editing require API 4')
  if (manifest.apiVersion < 4 && (manifest.contributes.fileHandlers.length || manifest.contributes.launchers.length || manifest.contributes.views.some(view => view.resource === 'optional-file')))
    issue('File handlers, launchers and optional-file views require API 4')
  for (const handler of manifest.contributes.fileHandlers) {
    for (const target of [handler.preview, handler.open]) {
      if (!target)
        continue
      const view = manifest.contributes.views.find(view => view.id === target.view)
      if (!view || view.location !== 'context' || view.resource === 'none')
        issue('File handlers require an owned context file view')
    }
  }
  for (const launcher of manifest.contributes.launchers) {
    const view = manifest.contributes.views.find(view => view.id === launcher.view)
    if (!view || view.location !== 'context' || view.resource === 'selected-file')
      issue('Launchers require an owned context view accepting no resource')
  }
  const programs = manifest.permissions.programs ?? []
  if (manifest.permissions.remotePrograms?.some(name => !programs.includes(name)))
    issue('Remote programs must be declared in programs')
  if (programs.length && (manifest.apiVersion < 5 || manifest.executionScope !== 'desktop' || !manifest.contributes.launchers.some(item => item.target)))
    issue('Local programs require API 5 and a directory-bound desktop launcher')
  const executableSettings = new Set<string>()
  for (const item of settings.items) {
    if (item.type !== 'string' || !item.program)
      continue
    if (!programs.includes(item.program) || item.default !== '' || executableSettings.has(item.program))
      issue('Each declared program accepts one executable setting with an empty default')
    executableSettings.add(item.program)
  }
  const shells = manifest.contributes.shells
  if ((shells || manifest.permissions.shells) && (manifest.apiVersion < 4 || !shells || !manifest.permissions.shells))
    issue('Shell contributions require API 4 and shells permission')
  if (shells?.settingsGroup && !settings.groups.some(group => group.id === shells.settingsGroup))
    issue('Shell settingsGroup must reference an owned setting group')
  for (const candidate of shells?.candidates ?? []) {
    const enabled = settings.items.find(item => item.key === candidate.enabled)
    const executable = settings.items.find(item => item.key === candidate.executable)
    const priority = settings.items.find(item => item.key === candidate.priority)
    if (shells?.settingsGroup && [enabled, executable, priority].some(item => item?.group !== shells.settingsGroup))
      issue('Shell candidate settings must belong to settingsGroup')
    if (enabled?.type !== 'boolean' || enabled.default !== false)
      issue('Shell enabled must reference an initially disabled boolean setting')
    if (executable?.type !== 'string' || executable.default !== '')
      issue('Shell executable must reference an empty-default string setting')
    if (priority?.type !== 'number' || priority.default !== 0 || priority.min !== 0 || priority.max !== 100)
      issue('Shell priority must reference a number setting with default 0 and range 0-100')
  }
  if (manifest.contributes.inference?.runtimes.some(runtime => runtime.gpu) && !manifest.permissions.inferenceGpu)
    issue('GPU inference requires inferenceGpu permission')
  if (manifest.permissions.inferenceGpu && !manifest.permissions.inference)
    issue('GPU inference requires inference permission')
  if ((manifest.contributes.inference || manifest.permissions.inference || manifest.permissions.inferenceNetwork.length) && (manifest.apiVersion < 3 || !manifest.entry || !manifest.permissions.inference))
    issue('Inference requires API 3, an entry and inference permission')
  if (agent && (!manifest.entry || !manifest.permissions.agent))
    issue('Agent contributions require an entry and agent permission')
  if (typeof agent?.enabledWhen === 'string' && !settings.items.some(item => item.key === agent.enabledWhen && item.type === 'boolean'))
    issue('Agent enabledWhen must reference a boolean setting')
  const conditionReferences = [...settings.items.map(item => item.enabledWhen), ...agent?.actions.map(action => action.enabledWhen) ?? [], typeof agent?.enabledWhen === 'object' ? agent.enabledWhen : undefined].filter(reference => reference !== undefined)
  if (manifest.contributes.conditions.length && !manifest.entry)
    issue('Conditions require an extension entry')
  for (const reference of conditionReferences) {
    if (!manifest.contributes.conditions.some(condition => condition.id === reference.condition))
      issue('Condition references must be declared by the extension')
  }
  for (const condition of manifest.contributes.conditions) {
    if (condition.inputs.includes('runtime.models') && !manifest.permissions.models)
      issue('Model conditions require models permission')
    if (condition.inputs.includes('runtime.task') && manifest.permissions.tasks === 'none')
      issue('Task conditions require task permission')
  }
  validateExtensionLocalizations(manifest.localizations, manifest.contributes, issue)
  const keys = new Set<string>()
  for (const module of settings.modules) {
    if (module.view && !manifest.contributes.views.some(view => view.id === module.view && view.resource === 'none' && view.location === 'page'))
      issue('Setting module views must reference an owned resource-free page view')
    if (module.view && settings.groups.some(group => group.module === module.id))
      issue('Setting modules cannot combine a view with setting groups')
  }
  for (const group of settings.groups) {
    if (!settings.modules.some(module => module.id === group.module) && !extensionSettingsModules.includes(group.module))
      issue('Setting groups must reference an owned or built-in module')
  }
  for (const item of settings.items) {
    if (keys.has(item.key) || (!settings.groups.some(group => group.id === item.group) && !Object.hasOwn(extensionSettingsGroups, item.group)))
      issue('Setting keys must be unique and groups must be owned or built-in')
    keys.add(item.key)
    try {
      validateExtensionSetting(item, item.default)
    }
    catch { issue('Invalid setting default') }
  }
  if (manifest.contributes.commands.length && !manifest.entry)
    context.addIssue({ code: 'custom', message: 'Commands require an extension entry' })
  if (manifest.id in manifest.dependencies)
    context.addIssue({ code: 'custom', message: 'An extension cannot depend on itself' })
  if (manifest.contributes.views.some(view => view.resource !== 'none') && manifest.permissions.selectedResource !== 'read')
    context.addIssue({ code: 'custom', message: 'File views require selected-resource permission' })
  if (manifest.contributes.views.some(view => view.location !== 'context' && view.resource !== 'none'))
    context.addIssue({ code: 'custom', message: 'Page views cannot require a selected resource' })
  if (manifest.contributes.views.some(view => view.location === 'window-overlay') && !manifest.permissions.windowEffects)
    context.addIssue({ code: 'custom', message: 'Window overlays require windowEffects permission' })
  if (manifest.contributes.views.filter(view => view.location === 'window-overlay').length > 1)
    context.addIssue({ code: 'custom', message: 'An extension can provide one window overlay' })
  if (manifest.contributes.navigation && !manifest.contributes.views.some(view => view.id === manifest.contributes.navigation?.view && view.resource === 'none' && (view.location === 'page' || (manifest.apiVersion >= 2 && view.location === 'context'))))
    context.addIssue({ code: 'custom', message: 'Navigation must reference a page view' })
  if (manifest.apiVersion === 1 && (manifest.contributes.placements.length || manifest.permissions.controls.length))
    context.addIssue({ code: 'custom', message: 'UI placements and controls require API 2' })
  if (manifest.apiVersion < 3 && manifest.contributes.placements.some(placement => placement.kind === 'slot'))
    context.addIssue({ code: 'custom', message: 'Content slots require API 3' })
  if (manifest.apiVersion < 3 && (manifest.contributes.menus.length || manifest.permissions.selectedContent || manifest.contributes.placements.some(placement => placement.kind === 'view' && placement.target === 'workbench.pane')))
    context.addIssue({ code: 'custom', message: 'Menus, selected content and pane mounts require API 3' })
  const slashNames = new Set<string>()
  for (const command of manifest.contributes.commands) {
    if (!command.slash)
      continue
    if (manifest.apiVersion < 3 || command.hidden || slashNames.has(command.slash.name))
      context.addIssue({ code: 'custom', message: 'Slash commands require API 3, visible commands and unique names within the plugin' })
    slashNames.add(command.slash.name)
  }
  for (const menu of manifest.contributes.menus) {
    if (menu.target === 'extension.actions' && manifest.apiVersion < 4)
      issue('Plugin actions require API 4')
    if (!manifest.contributes.commands.some(command => command.id === menu.command))
      context.addIssue({ code: 'custom', message: 'Menus must reference an owned command' })
  }
  for (const placement of manifest.contributes.placements) {
    const view = manifest.contributes.views.find(view => view.id === placement.view)
    if (!view || view.resource !== 'none' || view.location !== 'context')
      context.addIssue({ code: 'custom', message: 'Placements require a resource-free view definition' })
    if (placement.kind === 'view' && placement.interaction && (manifest.apiVersion < 3 || !['workbench', 'workbench.pane'].includes(placement.target) || placement.presentation.position !== 'absolute'))
      context.addIssue({ code: 'custom', message: 'Interactions require API 3 and an absolute workbench or pane mount' })
    if (placement.kind === 'decoration' && !manifest.permissions.windowEffects)
      context.addIssue({ code: 'custom', message: 'Decorations require windowEffects permission' })
    if (placement.kind === 'control' && !manifest.permissions.controls.includes(placement.target))
      context.addIssue({ code: 'custom', message: 'Control replacement requires permission for its target' })
  }
  if (manifest.permissions.schedules && !manifest.entry)
    context.addIssue({ code: 'custom', message: 'Schedules require an extension entry' })
}).transform(manifest => ({ ...manifest, permissions: extensionPermissionsSchema.parse(manifest.permissions) }))
export type ExtensionManifest = z.infer<typeof extensionManifestSchema>
export type ExtensionPermissions = z.infer<typeof extensionPermissionsSchema>

export function extensionPackageManifest(manifest: ExtensionManifest) {
  const { navigation, ...contributes } = manifest.contributes
  const packagedNavigation = navigation && (() => {
    const { showHeader, ...value } = navigation
    return showHeader === false ? { ...value, showHeader } : value
  })()
  return { ...manifest, contributes: { ...contributes, ...(packagedNavigation ? { navigation: packagedNavigation } : {}) }, permissions: Object.fromEntries(Object.entries(manifest.permissions).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(extensionPermissionDefaults[key]))) }
}

export function extensionRetired(manifest: ExtensionMetadata) {
  return 'retired' in manifest && manifest.retired === true
}

export function extensionCompatible(manifest: ExtensionManifest, version: string): boolean {
  return !extensionRetired(manifest) && manifest.apiVersion <= EXTENSION_API_VERSION && satisfies(version, manifest.engines.lexora, { includePrerelease: true })
}

export function addedExtensionPermissions(previous: ExtensionPermissions | undefined, next: ExtensionPermissions): string[] {
  return [
    ...(next.programs ?? []).filter(name => !previous?.programs?.includes(name)).map(name => `programs:${name}`),
    ...(next.remotePrograms ?? []).filter(name => !previous?.remotePrograms?.includes(name)).map(name => `remotePrograms:${name}`),
    ...(next.shells && !previous?.shells ? ['shells'] : []),
    ...(next.messageChannels ?? []).filter(protocol => !previous?.messageChannels?.includes(protocol)).map(protocol => `messageChannels:${protocol}`),
    ...(next.inferenceGpu && !previous?.inferenceGpu ? ['inferenceGpu'] : []),
    ...(next.inference && !previous?.inference ? ['inference'] : []),
    ...next.inferenceNetwork.filter(origin => !previous?.inferenceNetwork?.includes(origin)).map(origin => `inferenceNetwork:${origin}`),
    ...(next.themeManagement && !previous?.themeManagement ? ['themeManagement'] : []),
    ...(next.taskMessages && !previous?.taskMessages ? ['taskMessages'] : []),
    ...(next.legacyTaskCleanup && !previous?.legacyTaskCleanup ? ['legacyTaskCleanup'] : []),
    ...next.data.filter(source => !previous?.data?.includes(source)).map(source => `data:${source}`),
    ...(next.agent && !previous?.agent ? ['agent'] : []),
    ...(next.models && !previous?.models ? ['models'] : []),
    ...(next.tasks !== 'none' && next.tasks !== previous?.tasks && previous?.tasks !== 'title' ? [`tasks:${next.tasks}`] : []),
    ...(next.windowEffects && !previous?.windowEffects ? ['windowEffects'] : []),
    ...next.controls.filter(target => !previous?.controls?.includes(target)).map(target => `controls:${target}`),
    ...(next.notifications && !previous?.notifications ? ['notifications'] : []),
    ...(next.schedules && !previous?.schedules ? ['schedules'] : []),
    ...(next.selectedResource === 'read' && previous?.selectedResource !== 'read' ? ['selectedResource:read'] : []),
    ...(next.selectedContent && !previous?.selectedContent ? ['selectedContent'] : []),
    ...(next.references && !previous?.references ? ['references'] : []),
    ...(next.clipboardRead && !previous?.clipboardRead ? ['clipboardRead'] : []),
    ...(next.clipboardWrite && !previous?.clipboardWrite ? ['clipboardWrite'] : []),
    ...(next.localResources && !previous?.localResources ? ['localResources'] : []),
    ...(next.resourceExport && !previous?.resourceExport ? ['resourceExport'] : []),
    ...(next.fileEditing && !previous?.fileEditing ? ['fileEditing'] : []),
    ...next.network.filter(origin => !previous?.network.includes(origin)).map(origin => `network:${origin}`),
  ]
}
