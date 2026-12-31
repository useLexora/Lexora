import type { LocalConnector } from '@buddy-shared/connectors/connectorApi'
import type { ConnectorErrorCode } from '@buddy-shared/connectors/connectorState'
import type { BuddyI18nKey } from '@/i18n/buddyI18n'

export function connectorErrorKey(connector: LocalConnector, code: ConnectorErrorCode): BuddyI18nKey {
  if (connector.managed && connector.transport === 'stdio') {
    if (code === 'MCP_ACCESS_DENIED')
      return 'desktop.mcp.managed.programBlocked'
    if (code === 'MCP_COMMAND_NOT_FOUND' || code === 'MCP_SERVER_UNAVAILABLE')
      return 'desktop.mcp.managed.programUnavailable'
  }
  return `desktop.mcp.error.${code}`
}

export function connectorUserEnabled(connector: LocalConnector): boolean {
  return connector.managed?.userEnabled ?? connector.enabled
}

export function connectorCanEnable(connector: LocalConnector): boolean {
  return !connector.managed || (connector.managed.state === 'enabled' && !connector.managed.unavailableReason)
}

export function connectorCanLogin(connector: LocalConnector): boolean {
  if (connector.runtime.authorization !== 'oauth' || (connector.managed && connector.managed.state !== 'enabled'))
    return false
  return (!!connector.managed && (!connector.credentialConfigured || !!connector.managed.unavailableReason))
    || ['MCP_AUTHENTICATION_REQUIRED', 'MCP_AUTHENTICATION_FAILED', 'MCP_AUTHENTICATION_CANCELLED', 'MCP_ACCESS_DENIED'].includes(connector.runtime.errorCode ?? '')
}
