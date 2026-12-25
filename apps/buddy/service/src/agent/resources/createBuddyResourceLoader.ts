import type { LoadExtensionsResult, ResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { BuddyApprovalPolicy } from '../../../../shared/permissions/approvalPolicy'
import type { BuddyExecutionProfile } from '../../../../shared/permissions/executionProfile'
import type { LocalSkill } from '../../../../shared/skills/skillApi'
import type { ImageReadingMaterialWriter } from '../../images/ImageReadingMaterialStore'
import type { ImageReader } from '../../images/ImageReadingService'
import type { ExecutionPermissionSettings } from '../../permissions/permissionContract'
import type { BuddyInputReferenceV1 } from '../context/BuddyInputReference'
import type { BuddyInProcessExtension } from '../extensions/BuddyInProcessExtension'
import type { BuddySessionResources } from './BuddySessionResources'
import type { BoundedContextFile } from './loadBoundedContextFiles'
import { dirname, posix } from 'node:path'
import process from 'node:process'

import { skillInvocationName } from '../../../../shared/skills/skillApi'
import { SHELL_SANDBOX_EXTENSION } from '../../sandbox/shellCapability'
import { isLinuxSkillPath } from '../../skills/linuxSkillSource'
import { CODEMODE_EXTENSION, CODEMODE_TOOL_NAME } from '../extensions/codemodeExtension'
import { FILE_MUTATION_EXTENSION } from '../extensions/fileMutationExtension'
import { LINUX_FILE_EXTENSION, LINUX_FILE_TOOLS } from '../extensions/linuxFileExtension'
import { getPiShellToolName, PI_BUILTIN_TOOL_NAME_SET } from '../extensions/piBuiltinTools'
import { createReadFileExtension, READ_FILE_EXTENSION } from '../extensions/readFileExtension'
import { createSystemSectionsExtension } from '../extensions/systemSectionsExtension'
import { BUDDY_MANUAL_APPROVAL_PROMPT, createBuddyExecutionPrompt, createBuddySystemPrompt } from './createBuddySystemPrompt'
import { createInlineExtensions } from './inlineExtensions'

export { createBuddySettingsManager } from './sessionSettings'

export interface CreateBuddyResourceLoaderOptions {
  linux?: BuddySessionResources['linux']
  readImage?: ImageReader
  writeImageMaterial?: ImageReadingMaterialWriter
  actorPrompt?: string
  getPermissionSettings?: () => ExecutionPermissionSettings
  getPendingInput?: () => BuddyInputReferenceV1 | null
  approvedSkills: readonly LocalSkill[]
  agentDir: string
  approvalPolicy: BuddyApprovalPolicy
  boundedContextFiles: readonly BoundedContextFile[]
  cwd: string
  directoryContext: string
  executionProfile: BuddyExecutionProfile
  inProcessExtensions: readonly BuddyInProcessExtension[]
  platform?: NodeJS.Platform
  settingsManager?: SettingsManager
}

export async function createBuddyResourceLoader(
  options: CreateBuddyResourceLoaderOptions,
): Promise<ResourceLoader> {
  validateInProcessExtensions(options.inProcessExtensions)
  const linux = !!options.linux
  if (linux !== options.inProcessExtensions.some(extension => extension.name === LINUX_FILE_EXTENSION))
    throw new BuddyResourceLoadError('BUDDY_EXTENSION_LOAD_FAILED')
  const workspace = options.linux
  if (workspace && options.approvedSkills.some(skill => skill.source !== 'directory' || skill.managedBy !== 'directory' || !isLinuxSkillPath(workspace.cwd, skill.filePath)))
    throw new BuddyResourceLoadError('UNTRUSTED_EXTENSION_LOADED')
  const systemPrompt = createBuddySystemPrompt({
    approvalPolicy: options.approvalPolicy,
    directoryContext: options.directoryContext,
    executionProfile: options.executionProfile,
    platform: options.platform,
    includePermissions: false,
  })
  // Buddy already resolves skills and bounded context against its permission
  // policy. Loading inline factories does not require a second package scan.
  const factories = [
    ...(linux ? [] : [createReadFileExtension(options.cwd, options.readImage, options.writeImageMaterial)]),
    ...options.inProcessExtensions,
    createSystemSectionsExtension(
      options.getPendingInput,
      toolNames => createPermissionPrompt(options.getPermissionSettings?.() ?? options, options.platform, toolNames, options.linux),
      () => options.actorPrompt ?? '',
      options.linux?.cwd,
    ),
  ]
  const agentsFiles = [...options.boundedContextFiles]
  const skills: ReturnType<ResourceLoader['getSkills']>['skills'] = options.approvedSkills.map(skill => ({
    name: skillInvocationName(skill),
    description: skill.description,
    filePath: skill.filePath,
    baseDir: linux ? posix.dirname(skill.filePath) : dirname(skill.filePath),
    disableModelInvocation: skill.status === 'manual_only',
    sourceInfo: {
      path: skill.filePath,
      source: 'lexora',
      scope: skill.source === 'directory' ? 'project' : 'user',
      origin: 'top-level',
    },
  }))

  async function loadInline() {
    const { load, result } = createInlineExtensions()
    try {
      for (const factory of factories)
        await load(factory)
      validateLoadedExtensions(result, options.linux)
      return result
    }
    catch (error) {
      result.runtime.invalidate('Buddy extension initialization failed')
      if (error instanceof BuddyResourceLoadError)
        throw error
      throw new BuddyResourceLoadError('BUDDY_EXTENSION_LOAD_FAILED')
    }
  }

  let extensions = await loadInline()
  const loader: ResourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills, diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    // Buddy resolves all approved resources before session entry. An inline
    // extension cannot expand the allowed roots or load desktop CLI themes.
    extendResources() {},
    async reload(reloadOptions) {
      const next = await loadInline()
      if (reloadOptions?.resolveProjectTrust) {
        const trusted = await reloadOptions.resolveProjectTrust({ extensionsResult: next })
        options.settingsManager?.setProjectTrusted(trusted)
      }
      extensions.runtime.invalidate()
      extensions = next
    },
  }
  return loader
}

export function createPermissionPrompt(settings: ExecutionPermissionSettings, platform?: NodeJS.Platform, activeToolNames?: readonly string[], linux?: BuddySessionResources['linux']): string {
  if (linux) {
    const { user, uid, home } = linux
    const transport = 'alias' in linux ? 'SSH' : 'WSL 2'
    const target = 'alias' in linux ? { alias: linux.alias } : { distributionName: linux.distributionName }
    const has = (name: string) => activeToolNames?.includes(name) === true
    const desktop = getPiShellToolName(platform ?? process.platform) === 'powershell' ? 'PowerShell' : 'Bash'
    const environment = [
      `Execution environment: ${transport} Linux. ${JSON.stringify({ ...target, user, uid, home })}`,
      'Workspace file tools use Linux paths. Web, browser, MCP, plugins and connected services run on Core; their localhost is not the Linux target.',
      ...settings.approvalPolicy === 'manual' && settings.executionProfile !== 'full_access' ? [BUDDY_MANUAL_APPROVAL_PROMPT] : [],
    ]
    if (settings.executionProfile === 'read_only' || settings.fileAccessLimit === 'read_only')
      return [...environment, 'Read-only access. Shell commands are unavailable.'].join('\n')
    if (!has('lexora_host_shell') && !has('lexora_desktop_shell'))
      return [...environment, 'Shell execution is unavailable in the current tool scope.'].join('\n')
    return [
      ...environment,
      ...has('lexora_host_shell') ? ['lexora_host_shell: /bin/bash on the Linux target.'] : [],
      ...has('lexora_desktop_shell') ? [`lexora_desktop_shell: ${desktop} on the local desktop.`] : [],
      'Preserve existing edits. Never restore, reset, stash or discard user files unless explicitly requested.',
      settings.executionProfile === 'full_access'
        ? 'Full access: tools are automatically approved. Commands run without sandboxing or automatic elevation.'
        : 'Unsandboxed commands require product approval.',
    ].join('\n')
  }
  return [createBuddyExecutionPrompt(settings.executionProfile, platform, activeToolNames, settings.fileAccessLimit), ...settings.executionProfile !== 'full_access' && settings.approvalPolicy === 'manual' ? [BUDDY_MANUAL_APPROVAL_PROMPT] : []].join('\n\n')
}

export class BuddyResourceLoadError extends Error {
  readonly code: 'BUDDY_EXTENSION_LOAD_FAILED' | 'UNTRUSTED_EXTENSION_LOADED'

  constructor(code: BuddyResourceLoadError['code']) {
    super('Lexora Buddy could not load its runtime resources')
    this.name = 'BuddyResourceLoadError'
    this.code = code
  }
}

function validateInProcessExtensions(extensions: readonly BuddyInProcessExtension[]): void {
  if (extensions.some(extension => !extension.name.startsWith('lexora-')))
    throw new BuddyResourceLoadError('UNTRUSTED_EXTENSION_LOADED')
}

function validateLoadedExtensions(result: LoadExtensionsResult, linux?: BuddySessionResources['linux']): void {
  // Tool and flag names have independent namespaces. Pi allows an owner
  // to update its own registration, but never to shadow another extension.
  for (const namespace of ['tools', 'flags'] as const) {
    const owners = new Map<string, string>()
    for (const extension of result.extensions) {
      for (const name of extension[namespace].keys()) {
        const owner = owners.get(name)
        if (owner !== undefined && owner !== extension.path)
          throw new BuddyResourceLoadError('BUDDY_EXTENSION_LOAD_FAILED')
        owners.set(name, extension.path)
      }
    }
  }
  const linuxFilesPath = `<inline:${LINUX_FILE_EXTENSION}>`
  if (linux) {
    const files = result.extensions.filter(extension => extension.path === linuxFilesPath)
    if (files.length !== 1 || LINUX_FILE_TOOLS.some(name => !files[0]!.tools.has(name)))
      throw new BuddyResourceLoadError('BUDDY_EXTENSION_LOAD_FAILED')
  }
  const hasInvalidToolName = result.extensions.some(extension => (
    [...extension.tools.keys()].some((toolName) => {
      if (PI_BUILTIN_TOOL_NAME_SET.has(toolName)) {
        if (linux)
          return !LINUX_FILE_TOOLS.includes(toolName) || extension.path !== linuxFilesPath
        return !(toolName === getPiShellToolName(process.platform) && extension.path === `<inline:${SHELL_SANDBOX_EXTENSION}>`)
          && !(toolName === 'read' && extension.path === `<inline:${READ_FILE_EXTENSION}>`)
          && !((toolName === 'write' || toolName === 'edit') && extension.path === `<inline:${FILE_MUTATION_EXTENSION}>`)
      }
      if (toolName === 'lexora_desktop_shell' || toolName === 'lexora_desktop_read')
        return !linux || extension.path !== '<inline:lexora-desktop>'
      if (linux && toolName === 'lexora_host_shell')
        return extension.path !== `<inline:lexora-${'alias' in linux ? 'ssh' : 'wsl'}-shell>`
      if (toolName.startsWith('mcp__'))
        return !!linux && extension.path !== '<inline:lexora-mcp>'
      return !toolName.startsWith('lexora_')
        && !(toolName === CODEMODE_TOOL_NAME && extension.path === `<inline:${CODEMODE_EXTENSION}>`)
    })
  ))
  const hasInvalidToolSchema = result.extensions.some(extension => (
    [...extension.tools.values()].some(tool => !isObjectRootToolSchema(tool.definition.parameters))
  ))
  if (result.errors.length || hasInvalidToolName || hasInvalidToolSchema)
    throw new BuddyResourceLoadError('BUDDY_EXTENSION_LOAD_FAILED')
  if (result.extensions.some(extension => !extension.path.startsWith('<inline:lexora-')))
    throw new BuddyResourceLoadError('UNTRUSTED_EXTENSION_LOADED')
}

function isObjectRootToolSchema(schema: unknown): boolean {
  return typeof schema === 'object'
    && schema !== null
    && (schema as { type?: unknown }).type === 'object'
}
