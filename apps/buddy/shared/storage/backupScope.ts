import { z } from 'zod'
import { notificationSoundAssetIdSchema } from '../notifications/notificationSound'

export const backupScopeSchema = z.enum(['tasks', 'workspaces', 'buddies', 'providers', 'connections', 'skills', 'plugins', 'automations', 'settings'])
export type BackupScope = z.infer<typeof backupScopeSchema>
export const backupScopes = backupScopeSchema.options
export const backupSelectionSchema = z.array(backupScopeSchema).min(1).refine(items => new Set(items).size === items.length)
export const backupRequestSchema = z.object({ scopes: backupSelectionSchema, password: z.string().min(8).max(1024).optional(), credentials: z.boolean().default(false) }).strict()
export const backupOptionsSchema = backupRequestSchema.refine(value => !value.credentials || !!value.password)
export type BackupOptions = z.infer<typeof backupOptionsSchema>

export function backupPathScope(path: string): BackupScope | null {
  const soundId = /^buddy\/notification-sounds\/([^/]+)\.audio$/.exec(path)?.[1]
  if (soundId && notificationSoundAssetIdSchema.safeParse(soundId).success)
    return 'settings'
  if (path === 'config.toml' || /^buddy\/themes\/(?:user-themes\.json|assets\/[a-f0-9]{64})$/.test(path))
    return 'settings'
  if (path === 'device/sync.json')
    return 'connections'
  if (/^buddy\/extensions\/(?:installed\.json|schedules\.json|packages\/.+|data\/[^/]+\/(?:(?:configuration|state|owned-resources)\.json|files\/[a-f0-9]{64}))$/.test(path))
    return 'plugins'
  if (/^buddy\/(?:skills|agent\/skills|spaces\/[^/]+\/skills)(?:\/|$)/.test(path))
    return 'skills'
  if (/^buddy\/(?:conversations|spaces)\/[^/]+\/workspace(?:\/|$)/.test(path))
    return 'workspaces'
  if (/^buddy\/(?:conversations|drafts|spaces)(?:\/|$)/.test(path))
    return 'tasks'
  return null
}
export function backupPathAllowed(path: string, scopes: readonly BackupScope[]): boolean {
  if (path === 'buddy/buddy.sqlite3' || path === 'credentials.enc')
    return true
  const scope = backupPathScope(path)
  return scope !== null && scopes.includes(scope)
}
export function backupDirectoryAllowed(path: string, scopes: readonly BackupScope[]): boolean {
  return backupPathAllowed(path, scopes) || path === 'buddy'
    || (scopes.includes('settings') && (path === 'buddy/notification-sounds' || /^buddy\/themes(?:\/assets)?$/.test(path)))
    || (scopes.includes('connections') && path === 'device')
    || (scopes.includes('skills') && (path === 'buddy/agent' || /^buddy\/spaces(?:\/[^/]+)?$/.test(path)))
    || (scopes.includes('workspaces') && /^buddy\/(?:conversations|spaces)(?:\/[^/]+)?$/.test(path))
    || (scopes.includes('plugins') && /^buddy\/extensions(?:\/(?:data|packages)(?:\/[^/]+(?:\/files)?)?)?$/.test(path))
}

const WORKSPACE_EXCLUDED_SEGMENTS = new Set(['node_modules', '.pnpm-store', '.venv', '__pycache__'])

export interface BackupCollectionPolicy {
  sqliteAuthority?: boolean
  migratedSessionPaths?: ReadonlySet<string>
  keepWorkspaceArtifact?: (path: string) => boolean
  activePluginRevisions?: ReadonlyMap<string, ReadonlySet<string>>
}

export function isBackupWorkspaceExcludedPath(path: string): boolean {
  const match = /^buddy\/(?:conversations|spaces)\/[^/]+\/workspace\/(.+)$/.exec(path)
  if (!match)
    return false
  const segments = match[1]!.split('/')
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!
    if (WORKSPACE_EXCLUDED_SEGMENTS.has(segment))
      return true
    if (segment === '.playwright' && segments[index + 1] === 'runs')
      return true
  }
  return false
}

export function isBackupVolatilePath(path: string, policy?: Pick<BackupCollectionPolicy, 'sqliteAuthority' | 'migratedSessionPaths'>): boolean {
  if (/^buddy\/conversations\/[^/]+\/web-cache(?:\/|$)/.test(path))
    return true
  if (policy?.migratedSessionPaths?.has(path) && /^buddy\/conversations\/[^/]+\/session\/.+\.jsonl$/.test(path))
    return true
  if (policy?.sqliteAuthority && /^buddy\/conversations\/[^/]+\/events(?:\/|$)/.test(path))
    return true
  return false
}

export function isBackupUnusedPluginPackagePath(path: string, activePluginRevisions?: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  if (!activePluginRevisions)
    return false
  const match = /^buddy\/extensions\/packages\/([^/]+)(?:\/([^/]+)(?:\/|$))?/.exec(path)
  if (!match)
    return false
  const extensionId = match[1]!
  const revisions = activePluginRevisions.get(extensionId)
  if (!revisions || !revisions.size)
    return true
  const revision = match[2]
  if (!revision)
    return false
  return !revisions.has(revision)
}

export function backupCollectionAllowed(path: string, scopes: readonly BackupScope[], policy?: BackupCollectionPolicy): boolean {
  if (!backupDirectoryAllowed(path, scopes))
    return false
  if (isBackupWorkspaceExcludedPath(path) && policy?.keepWorkspaceArtifact?.(path) === false)
    return false
  if (isBackupVolatilePath(path, policy))
    return false
  if (isBackupUnusedPluginPackagePath(path, policy?.activePluginRevisions))
    return false
  return true
}
