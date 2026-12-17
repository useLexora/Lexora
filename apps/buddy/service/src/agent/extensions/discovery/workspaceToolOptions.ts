import type { BuddyToolOption } from '../../../../../shared/buddies/buddyApi'
import type { BuddyToolDisclosurePolicy } from './toolDiscoveryContract'
import { REFERENCE_TOOL_SOURCE, REFERENCE_TOOLS } from '../../../conversations/referenceSnapshotToolContract'
import { DESKTOP_DISCLOSURE } from '../../../sandbox/desktopCapability'
import { LINUX_SHELL_DISCLOSURE } from '../../../sandbox/linuxShellCapability'
import { DESKTOP_SKILL_DISCLOSURE } from '../../../skills/desktopSkillCapability'
import { RESULT_TOOLS } from '../../../toolResults/toolResultContract'
import { toolCatalogId } from './toolCatalog'

const groups: Pick<BuddyToolDisclosurePolicy, 'source' | 'tools'>[] = [
  LINUX_SHELL_DISCLOSURE,
  DESKTOP_DISCLOSURE,
  DESKTOP_SKILL_DISCLOSURE,
  {
    source: REFERENCE_TOOL_SOURCE,
    tools: [{ ...REFERENCE_TOOLS.materialize, title: 'Copy saved attachment to Linux workspace' }],
  },
  {
    source: { kind: 'builtin', id: 'workspace', title: 'Linux workspace preview' },
    tools: [{ name: 'lexora_workspace_preview' }],
  },
  {
    source: { kind: 'builtin', id: 'tool_result', title: 'Temporary tool results' },
    tools: [{ ...RESULT_TOOLS.copy, title: 'Copy a tool result to Linux' }],
  },
]

export const workspaceToolOptions: readonly BuddyToolOption[] = groups.flatMap(({ source, tools }) => tools.map(tool => ({
  id: toolCatalogId(source, tool),
  name: tool.name,
  title: tool.title ?? tool.name,
  source,
})))
