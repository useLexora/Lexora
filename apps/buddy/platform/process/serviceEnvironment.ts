import type { ServiceResourceLocation } from '../service/serviceResources'
import type { StorageProtection } from '../storage/ProfileLocations'
import { userInfo } from 'node:os'
import process from 'node:process'
import { resolveBuddyPlatform } from '../../shared/platform'
import { isWindows } from '../../shared/platform/identifiers'
import { runEventStorage } from '../../shared/service/runEventStorage'
import { filePathAdapters } from '../filesystem/filePaths'
import searchTools from '../native/searchTools.json'
import { createChildProcessEnvironment } from '../process/childProcessEnvironment'
import { createProxyEnvironment } from '../process/proxyEnvironment'
import { createToolchainEnvironment } from '../process/toolchainEnvironment'
import { createWindowsHostShellDirectoryHandoff } from '../process/windowsHostShellDirectories'
import { resolveServiceResource } from '../service/serviceResources'
import { resolveBuddyTarget } from '../target'

export function resolveBuddySearchToolsDirectory(options: ServiceResourceLocation): string {
  const platform = resolveBuddyPlatform(options.platform ?? process.platform)
  const { id: target } = resolveBuddyTarget(platform.id, options.architecture ?? process.arch)
  if (!Object.values(searchTools.tools).every(tool => Object.hasOwn(tool.targets, target)))
    throw new Error(`Unsupported search tools target: ${target}`)
  return filePathAdapters[platform.id].resolveInput(resolveServiceResource(options, searchTools.resource.to, `${searchTools.resource.from}/${target}`))
}

export function createBuddyServiceEnvironment(
  source: NodeJS.ProcessEnv,
  buddyHome: string,
  platform: NodeJS.Platform = process.platform,
  proxyUrl?: string,
  storageProtection?: StorageProtection,
): NodeJS.ProcessEnv {
  const targetPlatform = resolveBuddyPlatform(platform)
  const environmentSource = !isWindows(targetPlatform.id) && !source.HOME
    ? { ...source, HOME: userInfo().homedir }
    : source
  const storage = runEventStorage(environmentSource.LEXORA_BUDDY_PROFILE, environmentSource.LEXORA_BUDDY_STORAGE_AUTHORITY)
  const recoveryMode = Object.entries(environmentSource).find(([name]) => (
    (targetPlatform.environment.caseSensitive ? name : name.toUpperCase()) === 'LEXORA_BUDDY_EVENT_RECOVERY'
  ))?.[1]
  const environment = createChildProcessEnvironment({
    source: environmentSource,
    platform: targetPlatform,
    additions: {
      ...createToolchainEnvironment(environmentSource, targetPlatform.id),
      ...createWindowsHostShellDirectoryHandoff(environmentSource, targetPlatform.id),
      LEXORA_BUDDY_HOME: buddyHome,
      SSH_AUTH_SOCK: environmentSource.SSH_AUTH_SOCK,
      LEXORA_BUDDY_STORAGE_PROTECTION: storageProtection ? JSON.stringify(storageProtection.sensitiveRoots) : undefined,
      LEXORA_BUDDY_EVENT_RECOVERY: recoveryMode === 'full' ? 'full' : undefined,
      LEXORA_BUDDY_STORAGE_AUTHORITY: storage,
      LEXORA_BUDDY_PROFILE: storage === 'legacy_jsonl' ? 'test' : undefined,
      NODE_USE_ENV_PROXY: '1',
      PI_CODING_AGENT_DIR: filePathAdapters[targetPlatform.id].resolveInput('agent', buddyHome),
    },
  })
  if (proxyUrl) {
    for (const key of Object.keys(environment)) {
      if (/^(?:https?|all|no)_proxy$/i.test(key))
        delete environment[key]
    }
    Object.assign(environment, createProxyEnvironment(proxyUrl))
  }
  return environment
}
