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
    const environment = [
      `Execution environment: ${transport} Linux. ${JSON.stringify({ ...target, user, uid, home })}`,
      'File tools operate only in authorized directories on this Linux target. Use paths relative to its workspace root or absolute Linux paths in additional authorized directories. Never reuse desktop paths from earlier messages or attachments as Linux paths or reach the desktop through mounts or interoperability commands.',
      'Web, interactive browsing, HTTP MCP and other connected services, when available, run on Core. Their localhost is not the workspace. Do not send private files to a service or copy attachments into the workspace without the user’s authorization.',
      ...settings.approvalPolicy === 'manual' && settings.executionProfile !== 'full_access' ? [BUDDY_MANUAL_APPROVAL_PROMPT] : [],
    ]
    if (settings.executionProfile === 'read_only' || settings.fileAccessLimit === 'read_only')
      return [...environment, 'Read-only access. Shell commands are unavailable.'].join('\n')
    if (!activeToolNames?.includes('lexora_host_shell'))
      return [...environment, 'Shell execution is unavailable in the current tool scope.'].join('\n')
    return [
      ...environment,
      'Use lexora_host_shell for noninteractive Bash (/bin/bash) on this target. Commands run as the selected Linux user without sandboxing or automatic elevation.',
      'Each command starts a new shell. For a project in a subfolder set workdir to that folder on every call, e.g. {"workdir":"my app","command":"git status"}. Use "." only at the workspace root. A previous cd does not persist.',
      'For a service test, use a single Bash script in one tool call. Start the server in the background with &, save its PID using $!, wait for readiness, send all requests, then stop it. A foreground server blocks the call. No process survives between calls.',
      'Check /etc/os-release for the distribution and command -v for installed tools. Verify edits on disk and run tests after the change. Report failures accurately.',
      'Preserve existing edits. Leave unrelated changes alone and continue the task. Never restore, reset, stash or discard user files unless the user explicitly requests that action.',
      settings.executionProfile === 'full_access'
        ? 'Full access is enabled. Commands are automatically approved within the user task.'
        : `${transport} commands require product approval. Use the tool and let the approval card handle consent.`,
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
