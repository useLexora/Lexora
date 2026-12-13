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
import { dirname } from 'node:path'
import process from 'node:process'

import {
  DefaultResourceLoader,
  SettingsManager as PiSettingsManager,
} from '@earendil-works/pi-coding-agent'
import { DEFAULT_MODEL_RETRY_LIMIT } from '../../../../shared/runtime/runtimePreferences'
import { skillInvocationName } from '../../../../shared/skills/skillApi'
import { SHELL_SANDBOX_EXTENSION } from '../../sandbox/shellCapability'
import { CODEMODE_EXTENSION, CODEMODE_TOOL_NAME } from '../extensions/codemodeExtension'
import { FILE_MUTATION_EXTENSION } from '../extensions/fileMutationExtension'
import { getPiShellToolName, PI_BUILTIN_TOOL_NAME_SET } from '../extensions/piBuiltinTools'
import { createReadFileExtension, READ_FILE_EXTENSION } from '../extensions/readFileExtension'
import { createSystemSectionsExtension } from '../extensions/systemSectionsExtension'
import { WSL_FILE_EXTENSION, WSL_FILE_TOOLS } from '../extensions/wslFileExtension'
import { BUDDY_MANUAL_APPROVAL_PROMPT, createBuddyExecutionPrompt, createBuddySystemPrompt } from './createBuddySystemPrompt'

export interface CreateBuddyResourceLoaderOptions {
  wsl?: BuddySessionResources['wsl']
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
    enableInstallTelemetry: false,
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
      ...(options.inProcessExtensions.some(extension => extension.name === WSL_FILE_EXTENSION) ? [] : [createReadFileExtension(options.cwd, options.readImage, options.writeImageMaterial)]),
      ...options.inProcessExtensions,
      createSystemSectionsExtension(
        options.getPendingInput,
        toolNames => createPermissionPrompt(options.getPermissionSettings?.() ?? options, options.platform, toolNames, options.wsl),
        () => options.actorPrompt ?? '',
        options.wsl?.cwd,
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
        baseDir: dirname(skill.filePath),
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
  validateLoadedExtensions(loader)
  return loader
}

export function createPermissionPrompt(settings: ExecutionPermissionSettings, platform?: NodeJS.Platform, activeToolNames?: readonly string[], wsl?: BuddySessionResources['wsl']): string {
  if (wsl) {
    const { distributionName, user, uid, home } = wsl
    const environment = [
      `Execution environment: WSL 2 Linux. ${JSON.stringify({ distributionName, user, uid, home })}`,
      'Use Linux paths relative to the workspace root. ls and read are limited to authorized directories.',
    ]
    if (settings.executionProfile === 'read_only' || settings.fileAccessLimit === 'read_only')
      return [...environment, 'Read-only access. Shell commands are unavailable.'].join('\n')
    if (!activeToolNames?.includes('lexora_host_shell'))
      return [...environment, 'Shell execution is unavailable in the current tool scope.'].join('\n')
    return [
      ...environment,
      'Use lexora_host_shell for noninteractive Bash (/bin/bash), including writing and editing files. Commands run as the selected Linux user without sandboxing or automatic elevation.',
      'Each command starts a new shell. For a project in a subfolder set workdir to that folder on every call, e.g. {"workdir":"my app","command":"git status"}. Use "." only at the workspace root. A previous cd does not persist.',
      'For a service test, use a single Bash script in one tool call. Start the server in the background with &, save its PID using $!, wait for readiness, send all requests, then stop it. A foreground server blocks the call. No process survives between calls.',
      'Check /etc/os-release for the distribution and command -v for installed tools. Verify edits on disk and run tests after the change. Report failures accurately.',
      'Preserve existing edits. Leave unrelated changes alone and continue the task. Never restore, reset, stash or discard user files unless the user explicitly requests that action.',
      settings.executionProfile === 'full_access'
        ? 'Full access is enabled. Commands are automatically approved within the user task.'
        : 'WSL commands require product approval. Use the tool and let the approval card handle consent.',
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

function validateLoadedExtensions(loader: DefaultResourceLoader): void {
  const result = loader.getExtensions()
  const hasInvalidToolName = result.extensions.some(extension => (
    [...extension.tools.keys()].some(toolName => (
      (PI_BUILTIN_TOOL_NAME_SET.has(toolName)
        && !(toolName === getPiShellToolName(process.platform) && extension.path === `<inline:${SHELL_SANDBOX_EXTENSION}>`)
        && !(WSL_FILE_TOOLS.includes(toolName) && extension.path === `<inline:${WSL_FILE_EXTENSION}>`)
        && !(toolName === 'read' && extension.path === `<inline:${READ_FILE_EXTENSION}>`)
        && !((toolName === 'write' || toolName === 'edit') && extension.path === `<inline:${FILE_MUTATION_EXTENSION}>`))
      || (!toolName.startsWith('lexora_') && !toolName.startsWith('mcp__') && !PI_BUILTIN_TOOL_NAME_SET.has(toolName)
        && !(toolName === CODEMODE_TOOL_NAME && extension.path === `<inline:${CODEMODE_EXTENSION}>`))
    ))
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
