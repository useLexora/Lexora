import type { SettingsManager } from '@earendil-works/pi-coding-agent'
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

import {
  DefaultResourceLoader,
  SettingsManager as PiSettingsManager,
} from '@earendil-works/pi-coding-agent'
import { DEFAULT_MODEL_RETRY_LIMIT } from '../../../../shared/runtime/runtimePreferences'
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

export function createBuddySettingsManager(): SettingsManager {
  return PiSettingsManager.inMemory({
    cacheWarming: 'off',
    retry: {
      enabled: true,
      maxRetries: DEFAULT_MODEL_RETRY_LIMIT,
      baseDelayMs: 2_000,
      maxAgentDelayMs: 60_000,
      provider: { maxRetries: 0 },
    },
    enableAnalytics: false,
    extensions: [],
    packages: [],
    prompts: [],
    skills: [],
    themes: [],
  }, { projectTrusted: false })
}

export async function createBuddyResourceLoader(
  options: CreateBuddyResourceLoaderOptions,
): Promise<DefaultResourceLoader> {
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
  const loader = new DefaultResourceLoader({
    additionalExtensionPaths: [],
    additionalPromptTemplatePaths: [],
    additionalSkillPaths: [],
    additionalThemePaths: [],
    agentDir: options.agentDir,
    agentsFilesOverride: () => ({ agentsFiles: [...options.boundedContextFiles] }),
    appendSystemPromptOverride: () => [],
    cwd: options.cwd,
    extensionFactories: [
      ...(linux ? [] : [createReadFileExtension(options.cwd, options.readImage, options.writeImageMaterial)]),
      ...options.inProcessExtensions,
      createSystemSectionsExtension(
        options.getPendingInput,
        toolNames => createPermissionPrompt(options.getPermissionSettings?.() ?? options, options.platform, toolNames, options.linux),
        () => options.actorPrompt ?? '',
        options.linux?.cwd,
      ),
    ],
    noContextFiles: true,
    noExtensions: true,
    noPromptTemplates: true,
    noSkills: true,
    skillsOverride: () => ({
      skills: options.approvedSkills.map(skill => ({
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
      })),
      diagnostics: [],
    }),
    noThemes: true,
    settingsManager: options.settingsManager ?? createBuddySettingsManager(),
    systemPrompt,
    systemPromptOverride: () => systemPrompt,
  })
  await loader.reload()
  validateLoadedExtensions(loader, options.linux)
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
      'The default file tools (read, write, edit, find, grep, ls) use Linux workspace paths. Never interpret an attachment or desktop path as a target path, or reach the desktop through mounts or interoperability commands.',
      'Web, browser, MCP, desktop plugins and connected services run on Core when available. Their localhost is not the Linux workspace. Never switch environments to retry a denied or failed action. Verify unknown outcomes before taking further action.',
      ...has('lexora_desktop_read') ? ['For a local desktop file, prefer lexora_desktop_read with its absolute path. It does not upload the file.'] : [],
      'A resultId is temporary session data, not a path. If a tool provides one, use lexora_result_read to continue reading, not the source tool. Only transfer data to Linux when requested. Discover lexora_result_copy for results or lexora_reference_materialize for saved attachments if available. Both require a new file.',
      ...has('lexora_workspace_preview') ? ['Use lexora_workspace_preview to inspect an existing target loopback HTTP service or serve a static project directory in the desktop browser. Use the returned URL unchanged, then close the preview.'] : [],
      ...settings.approvalPolicy === 'manual' && settings.executionProfile !== 'full_access' ? [BUDDY_MANUAL_APPROVAL_PROMPT] : [],
    ]
    if (settings.executionProfile === 'read_only' || settings.fileAccessLimit === 'read_only')
      return [...environment, 'Read-only access. Shell commands are unavailable.'].join('\n')
    if (!has('lexora_host_shell') && !has('lexora_desktop_shell'))
      return [...environment, 'Shell execution is unavailable in the current tool scope.'].join('\n')
    return [
      ...environment,
      ...has('lexora_host_shell')
        ? [
            'Use lexora_host_shell for noninteractive Bash (/bin/bash) on this target as the selected Linux user. Set workdir on every call, e.g. {"workdir":"my app","command":"git status"}. Use "." at the workspace root. A previous cd does not persist.',
            'Background processes stop at command exit. Start, test and stop a temporary server in the same script.',
          ]
        : [],
      ...has('lexora_desktop_shell') ? [`Use lexora_desktop_shell for local desktop ${desktop} commands, including explicitly requested file checks. It starts in local scratch, not the project. Use absolute desktop paths.`] : [],
      ...has('lexora_desktop_shell') && has('lexora_host_shell') ? ['You may use both shells in one task, including in a single script when CodeMode is enabled.'] : [],
      'Preserve existing edits. Never restore, reset, stash or discard user files unless explicitly requested.',
      settings.executionProfile === 'full_access'
        ? 'Full access is enabled. Tools are automatically approved across environments. Commands run without sandboxing or automatic elevation. Stay within the user task.'
        : 'Unsandboxed commands require product approval. Use the tool and let the approval card handle consent.',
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

function validateLoadedExtensions(loader: DefaultResourceLoader, linux?: BuddySessionResources['linux']): void {
  const result = loader.getExtensions()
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
