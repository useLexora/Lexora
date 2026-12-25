import type { DiscoveryCatalog, DiscoveryTool } from '@earendil-works/pi-codemode/discovery'
import type { ToolInfo, ToolNamespace } from '@earendil-works/pi-coding-agent'

// Discovery and execution must expose the same schema and authorization scope.
// Buddy has already resolved its providers when a tool snapshot is taken.
export function codemodeCatalog(tools: ToolInfo[], includeDeferred = false): DiscoveryCatalog {
  const namespaces = new Map<string, ToolNamespace>()
  const declarations: DiscoveryTool[] = []
  for (const tool of tools) {
    if (tool.namespace)
      namespaces.set(tool.namespace.name, tool.namespace)
    if (!includeDeferred && tool.exposure === 'deferred')
      continue
    const rules = tool.promptGuidelines?.map(rule => rule.trim()).filter(Boolean)
    declarations.push({
      name: tool.name,
      namespace: tool.namespace?.name,
      description: rules?.length
        ? [tool.description.trim(), '', ...rules.map(rule => `- ${rule}`)].join('\n')
        : tool.description,
      inputSchema: tool.parameters as DiscoveryTool['inputSchema'],
      outputSchema: (tool.outputSchema ?? { type: 'string' }) as DiscoveryTool['outputSchema'],
    })
  }
  return { tools: declarations, namespaces: [...namespaces.values()] }
}
