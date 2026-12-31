import type { LocalConnector } from '@buddy-shared/connectors/connectorApi'
import type { ConnectorRuntimeState } from '@buddy-shared/connectors/connectorState'
import type { McpSettingsCapability } from './useMcpSettingsCapability'
import { computed, shallowReadonly, shallowRef } from 'vue'
import { connectorCanEnable } from '../model/desktopConnectorManaged'

export function useMcpConnectionActions(mcp: McpSettingsCapability) {
  const executionConfirmation = shallowRef<{ connector: LocalConnector, next: 'test' | 'enable' } | null>(null)
  const executionChanged = computed(() => {
    const pending = executionConfirmation.value?.connector
    if (!pending?.managed)
      return false
    const current = mcp.connectors.value.find(connector => connector.id === pending.id)
    return current?.transport !== 'stdio' || current.managed?.revision !== pending.managed.revision || !connectorCanEnable(current)
  })
  const testResult = shallowRef<{ connector: LocalConnector, state: ConnectorRuntimeState } | null>(null)

  function clearTestResult() {
    testResult.value = null
  }

  function cancelExecution() {
    executionConfirmation.value = null
  }

  async function test(connector: LocalConnector) {
    if (connector.managed && !connector.enabled)
      return
    if (connector.transport === 'stdio' && !connector.executionConfirmed) {
      executionConfirmation.value = { connector, next: 'test' }
      return
    }
    const state = await mcp.test(connector.id)
    if (state)
      testResult.value = { connector, state }
    return state
  }

  async function toggle(connector: LocalConnector, enabled: boolean) {
    clearTestResult()
    if (enabled && connector.transport === 'stdio' && !connector.executionConfirmed) {
      executionConfirmation.value = { connector, next: 'enable' }
      return
    }
    return mcp.setEnabled(connector.id, enabled)
  }

  async function confirmExecution() {
    const pending = executionConfirmation.value
    if (!pending || executionChanged.value)
      return
    const { id, managed } = pending.connector
    if (!await mcp.confirmExecution(id, managed?.revision)) {
      if (managed)
        cancelExecution()
      return null
    }
    // The confirmation refreshes the list; never enable a replacement under the same ID.
    if (executionConfirmation.value !== pending || executionChanged.value)
      return
    cancelExecution()
    return pending.next === 'enable'
      ? mcp.setEnabled(id, true)
      : test({ ...pending.connector, executionConfirmed: true })
  }

  return { executionConfirmation: shallowReadonly(executionConfirmation), executionChanged, testResult: shallowReadonly(testResult), clearTestResult, cancelExecution, test, toggle, confirmExecution }
}
