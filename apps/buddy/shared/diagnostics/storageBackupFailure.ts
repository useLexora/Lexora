import { z } from 'zod'

const categorySchema = z.enum(['workspace', 'attachments', 'drafts', 'changes', 'events', 'sessions', 'web_cache', 'artifacts', 'plugin_packages', 'plugin_data', 'skills', 'database', 'credentials', 'settings', 'other'])
type Category = z.infer<typeof categorySchema>
const topLimit = 5
const categoryCountSchema = z.object({ category: categorySchema, entries: z.int().positive() }).strict()

export const backupFileDetailSchema = z.object({
  category: categorySchema,
  stage: z.enum(['before_open', 'opened_stat', 'after_copy']).optional(),
}).strict()
export const backupEntryLimitDetailSchema = z.object({
  count: z.int().positive(),
  limit: z.int().positive(),
  topCategories: z.array(categoryCountSchema).max(topLimit),
}).strict()

const kind = z.literal('storage_backup')
export const storageBackupFailureSchema = z.union([
  backupFileDetailSchema.extend({ kind }),
  backupEntryLimitDetailSchema.omit({ count: true }).extend({ kind }),
])

export function storageBackupPathCategory(path: string): Category {
  const [root, group, owner, section] = path.split('/', 4)
  if (path === 'credentials.enc')
    return 'credentials'
  if (path === 'config.toml' || path === 'device/sync.json')
    return 'settings'
  if (root !== 'buddy')
    return 'other'
  switch (group) {
    case 'buddy.sqlite3': return 'database'
    case 'drafts': return 'drafts'
    case 'themes': case 'notification-sounds': return 'settings'
    case 'skills': return 'skills'
    case 'agent': return owner === 'skills' ? 'skills' : 'other'
    case 'extensions': return owner === 'packages' ? 'plugin_packages' : 'plugin_data'
    case 'spaces': return section === 'workspace' ? 'workspace' : section === 'skills' ? 'skills' : 'other'
    case 'conversations':
      switch (section) {
        case 'workspace': case 'changes': case 'events': case 'artifacts': return section
        case 'web-cache': return 'web_cache'
        case 'session': return 'sessions'
        case 'inputs': case 'image-inputs': case 'media': return 'attachments'
      }
  }
  return 'other'
}

export function summarizeStorageBackupCategories(entries: Iterable<{ path: string }>, withCredentials = false) {
  const counts = new Map<Category, number>()
  if (withCredentials)
    counts.set('credentials', 1)
  for (const entry of entries) {
    const category = storageBackupPathCategory(entry.path)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  return [...counts].sort(([a, n], [b, m]) => m - n || a.localeCompare(b)).slice(0, topLimit).map(([category, entries]) => ({ category, entries }))
}
