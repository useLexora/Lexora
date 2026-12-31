import type { ExtensionMcpRemote } from '../extensions/extensionMcpConnectors'

export function managedMcpCredentialTarget(definition: ExtensionMcpRemote): string {
  return JSON.stringify([definition.transport, new URL(definition.url).href, definition.authentication])
}
