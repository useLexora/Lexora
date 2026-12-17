import type { LocalSkill, SkillReference } from '../../../shared/skills/skillApi'
import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { isSensitivePath } from '../changes/changeFileContent'
import { createSensitivePathMatcher } from '../permissions/sensitivePaths'
import { MAX_SKILL_BYTES, requireSkillPath, SkillError } from './skillFiles'
import { validateArchivePath } from './skillImport'

export interface DesktopSkillReference extends Readonly<SkillReference> {
  readonly description: string
  readonly owner: 'application' | 'global' | 'space' | `plugin:${string}`
  readonly manualOnly: boolean
  readonly read: (path: string, signal: AbortSignal) => Promise<string>
}

const sensitive = createSensitivePathMatcher()

export async function assertDesktopSkillEntry(entry: LocalSkill, allowedRoot: string | null) {
  const path = entry.filePath
  if (!allowedRoot || !['application', 'user', 'plugin'].includes(entry.managedBy) || !entry.enabled || basename(path) !== 'SKILL.md')
    throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
  await assertDesktopSkillFile(allowedRoot, path)
}

export async function assertDesktopSkillFile(root: string, path: string) {
  if (sensitive.matches(path) || await requireSkillPath(root, path) !== path)
    throw new SkillError('SKILL_INVALID')
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1)
    throw new SkillError('SKILL_INVALID')
  if (stat.size > MAX_SKILL_BYTES)
    throw new SkillError('SKILL_TOO_LARGE')
}

export function isDesktopSkillPath(path: string): boolean {
  if (!path || path.length > 4096 || isSensitivePath(path))
    return false
  const parts = path.split('/')
  if (parts.length > 17 || parts.some(part => part.startsWith('.') || part.startsWith('~') || /^(?:auth|credentials?|secrets?|tokens?|_netrc|node_modules)(?:\.|$)|\.(?:pfx|jks|kdbx)$/i.test(part)))
    return false
  try {
    return validateArchivePath(path) === path
  }
  catch { return false }
}

export function assertDesktopSkillText(text: string, privateRoots: readonly string[]): void {
  const normalize = (value: string) => value.replaceAll(/[\\/]+/g, '/').toLowerCase()
  const normalized = normalize(text)
  if (text.includes('\uFFFD') || /[^\P{Cc}\t\r\n]/u.test(text) || privateRoots.some(root => root && normalized.includes(normalize(root))))
    throw new SkillError('SKILL_SOURCE_UNAVAILABLE')
}
