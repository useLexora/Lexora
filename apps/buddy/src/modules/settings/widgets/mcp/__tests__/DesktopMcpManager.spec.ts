// @vitest-environment jsdom
import type { LexoraDesktopApi } from '@buddy-electron/shared/desktopApi'
import type { LocalConnector } from '@buddy-shared/connectors/connectorApi'
import { formatLocalChatPublicError } from '@buddy-shared/runtime/localChatError'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApp, h, nextTick, shallowRef } from 'vue'
import { useMcpSettingsCapability } from '../../../state/useMcpSettingsCapability'
import DesktopMcpManager from '../DesktopMcpManager.vue'

type Api = LexoraDesktopApi['localChat']['connectors']
const source = { extensionId: 'fixture.plugin', extensionName: 'Fixture Plugin', contributionId: 'bridge', revision: 'a'.repeat(64), state: 'enabled', userEnabled: false, unavailableReason: null } as const
const program = {
  id: 'bridge',
  name: 'Local Bridge',
  toolNamespace: 'bridge',
  toolExposure: 'deferred',
  managed: source,
  transport: 'stdio',
  command: 'bin/windows-x64/bridge.exe',
  args: [],
  cwd: null,
  enabled: false,
  credentialConfigured: false,
  executionConfirmed: false,
  runtime: { status: 'disabled', authorization: null, errorCode: null, toolCount: 0, updatedAt: null },
} as const satisfies LocalConnector

function button(label: string) {
  return [...document.querySelectorAll('button')].find(item => item.textContent.trim() === label)!
}
function toggle() {
  return document.querySelector<HTMLElement>('[role="switch"]')!
}
async function mount(connector: LocalConnector) {
  const list = vi.fn<Api['list']>().mockResolvedValue([connector])
  const mutate = async () => ({ ok: true as const })
  const confirmExecution = vi.fn<Api['confirmExecution']>(mutate)
  const setEnabled = vi.fn<Api['setEnabled']>(mutate)
  const test = vi.fn<Api['test']>().mockResolvedValue({ ...program.runtime, status: 'ready' })
  const api: Api = {
    list,
    confirmExecution,
    setEnabled,
    test,
    onChanged: () => () => {},
    tools: async () => [],
    upsert: async () => [],
    login: mutate,
    cancelLogin: mutate,
    remove: mutate,
    setCredential: mutate,
    clearCredential: mutate,
  }
  let mcp!: ReturnType<typeof useMcpSettingsCapability>
  const app = createApp({ setup() {
    mcp = useMcpSettingsCapability({ language: shallowRef('en-US'), api })
    return () => h(DesktopMcpManager, { mcp, codemodeEnabled: true })
  } })
  const root = document.createElement('div')
  document.body.append(root)
  app.mount(root)
  onTestFinished(() => {
    app.unmount()
    root.remove()
  })
  await vi.waitFor(() => expect(toggle()).not.toBeNull())
  return { list, confirmExecution, setEnabled, test, mcp }
}

it('shows the plugin and actual executable before enabling and never offers managed program edits', async () => {
  const { confirmExecution, setEnabled } = await mount(program)
  expect(button('Edit connection')).toBeUndefined()
  expect(button('Test connection').disabled).toBe(true)
  toggle().click()
  await nextTick()
  expect(document.body.textContent).toContain('fixture.plugin')
  expect(document.body.textContent).toContain('outside the command sandbox')
  expect(document.body.textContent).not.toContain('experimental')
  expect(document.querySelector('pre')?.textContent).toContain(program.command)
  expect(setEnabled).not.toHaveBeenCalled()
  button('Confirm and continue').click()
  await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(program.id, true))
  expect(confirmExecution).toHaveBeenCalledWith(program.id, source.revision)
  expect(confirmExecution).toHaveBeenCalledBefore(setEnabled)
})

it.each(['before', 'during'])('rejects a replacement under the same ID %s execution confirmation', async (when) => {
  const { list, confirmExecution, setEnabled, mcp } = await mount(program)
  toggle().click()
  await nextTick()
  list.mockResolvedValue([{ ...program, managed: { ...source, revision: 'b'.repeat(64) } }])
  if (when === 'before')
    await mcp.load()
  button('Confirm and continue').click()
  await vi.waitFor(() => expect(button('Confirm and continue').disabled).toBe(true))
  expect(document.body.textContent).toContain('Configuration changed')
  expect(confirmExecution).toHaveBeenCalledTimes(when === 'before' ? 0 : 1)
  expect(setEnabled).not.toHaveBeenCalled()
})

it('reports a rejected revision and does not enable the program', async () => {
  const { confirmExecution, setEnabled } = await mount(program)
  confirmExecution.mockRejectedValue(new Error(formatLocalChatPublicError({ code: 'MCP_CONNECTOR_CHANGED', retryable: true })))
  toggle().click()
  await nextTick()
  button('Confirm and continue').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Configuration changed'))
  expect(setEnabled).not.toHaveBeenCalled()
})

it('blocks unsupported platforms instead of presenting another platform’s program as runnable', async () => {
  await mount({ ...program, managed: { ...source, unavailableReason: 'dependency_unavailable' } })
  expect(toggle().getAttribute('aria-disabled')).toBe('true')
  expect(document.body.textContent).toContain('no program for your operating system')
  expect(document.body.textContent).not.toContain(program.command)
})

it('reports launch and test failures without suggesting URL or API key edits, and permits disabling', async () => {
  const { test, setEnabled, confirmExecution } = await mount({
    ...program,
    managed: { ...source, userEnabled: true },
    enabled: true,
    executionConfirmed: true,
    runtime: { ...program.runtime, status: 'error', errorCode: 'MCP_ACCESS_DENIED' },
  })
  expect(document.body.textContent).toContain('Check the plugin source and your system permissions')
  test.mockResolvedValue({ ...program.runtime, status: 'error', errorCode: 'MCP_SERVER_UNAVAILABLE' })
  button('Test connection').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Cannot start or connect to the local program'))
  toggle().click()
  await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(program.id, false))
  expect(confirmExecution).not.toHaveBeenCalled()
})

it('keeps managed HTTP configuration available without a local program prompt', async () => {
  const { confirmExecution, setEnabled } = await mount({
    ...program,
    transport: 'streamable-http',
    url: 'https://example.test/mcp?token=secret',
  })
  expect(document.body.textContent).not.toContain('secret')
  expect(button('Edit connection').disabled).toBe(false)
  toggle().click()
  await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(program.id, true))
  expect(confirmExecution).not.toHaveBeenCalled()
})

it('keeps manual stdio editable and allows a confirmed test without enabling', async () => {
  const { confirmExecution, test, setEnabled } = await mount({ ...program, managed: undefined })
  expect(button('Edit connection').disabled).toBe(false)
  button('Test connection').click()
  await nextTick()
  expect(document.body.textContent).toContain('Run this local command?')
  expect(document.body.textContent).not.toContain('outside the command sandbox')
  button('Confirm and continue').click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Connection successful'))
  expect(confirmExecution).toHaveBeenCalledWith(program.id, undefined)
  expect(test).toHaveBeenCalledWith(program.id)
  expect(setEnabled).not.toHaveBeenCalled()
})
