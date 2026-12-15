import type { BuddyLocale } from '@/i18n/buddyI18n'
import type { TaskResourcePanel } from '@/modules/tasks/contracts'
import type { ContributionRegistry } from '@/workbench/services/ContributionRegistry'
import { translateBuddy } from '@/i18n/buddyI18n'

export function registerResourceContributions(registry: ContributionRegistry, panel: () => TaskResourcePanel, language: () => BuddyLocale) {
  return registry.register('lexora.resource-panel', (scope) => {
    const entries = [
      { id: 'changes', icon: 'changes', enabled: () => panel().canAddChanges.value, execute: (groupId?: string) => panel().openChanges(undefined, undefined, undefined, groupId) },
      { id: 'files', icon: 'folder', enabled: () => Boolean(panel().fileEntry.value), execute: (groupId?: string) => panel().requestFiles(groupId) },
      { id: 'browser', icon: 'browser', enabled: () => true, execute: (groupId?: string) => panel().addBrowser(groupId) },
      { id: 'terminal', icon: 'terminal', enabled: () => true, execute: (groupId?: string) => panel().addTerminal(groupId) },
    ] as const
    for (const [index, entry] of entries.entries()) {
      const label = () => translateBuddy(language(), `desktop.context.${entry.id}`)
      const command = `resource.${entry.id}`
      scope.command({ id: command, label, enabled: entry.enabled, execute: ({ contextTarget }) => entry.execute(contextTarget?.groupId) })
      scope.launcher({ id: entry.id, label, command, icon: entry.icon, order: index - entries.length, when: entry.enabled })
    }
  })
}
