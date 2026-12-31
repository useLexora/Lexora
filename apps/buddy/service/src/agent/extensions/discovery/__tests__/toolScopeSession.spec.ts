import type { Api, AssistantMessage, Model, ToolCall } from '@earendil-works/pi-ai'
import type { BuddySettings } from '../../../../../../shared/buddies/buddySettings'
import type { BuddyExecutionProfile } from '../../../../../../shared/permissions/executionProfile'
import type { CodemodeMode } from '../../../../../../shared/runtime/runtimePreferences'
import type { BuddyCapability, BuddyCapabilityContext } from '../../BuddyCapability'
import type { BuddySessionExtensionServices } from '../../createBuddySessionExtensions'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { defineTool, ModelRuntime } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as userHomePaths from '../../../../../../platform/filesystem/userHomePaths'
import { DEFAULT_NETWORK_PERMISSIONS } from '../../../../../../shared/permissions/networkPermissions'
import { readBuddyToolOptions } from '../../../../buddies/readBuddyToolOptions'
import { MutationCoordinator } from '../../../../changes/MutationCoordinator'
import { FileResourceCoordinator } from '../../../../files/FileResourceCoordinator'
import { NativeFileEngine } from '../../../../files/NativeFileEngine'
import { createSandboxFilesystemPolicy } from '../../../../sandbox/sandboxFilesystemPolicy'
import { ShellSelection } from '../../../../sandbox/ShellSelection'
import { CodemodeWorkerPool } from '../../../execution/CodemodeWorkerPool'
import { createIsolatedBuddySession } from '../../../sessions/__tests__/isolatedBuddySession'
import { createBuddySessionExtensions } from '../../createBuddySessionExtensions'
import { getPiShellToolName } from '../../piBuiltinTools'

const allowedMcp = 'mcp__scope__read'
const deniedMcp = 'mcp__scope__mutate'
const pluginTool = 'lexora_plugin_scope'
const editTool = 'lexora_scope_document'
const networkTool = 'lexora_scope_fetch'
const marker = 'UNSELECTED_TOOL_DETAILS'
const stableId = (kind: string, source: string, tool: string) => JSON.stringify([kind, source, tool])
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

describe('role tool scope in real Pi sessions', () => {
  it.each(['off', 'on', 'only'] as const)('updates shell schemas and guidelines between requests and after recovery, codemode=%s', async (codemode) => {
    const f = await fixture({ executionProfile: 'workspace_write', codemode, shells: true })
    const search = { name: 'lexora_tool_search', arguments: { toolNames: ['lexora_host_shell', 'lexora_shell'] } }
    const call = codemode !== 'off' ? scriptCall(search.name, search.arguments) : search
    await f.turn(call, () => f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'full_access' }))
    const instructions = (request: typeof f.requests[number]) => [request.prompt, ...JSON.parse(request.tools).map((tool: { description: string }) => tool.description)].join('\n')
    expect(instructions(f.requests[0]!)).toContain('Use readOnly=true only')
    expect(instructions(f.requests.at(-1)!)).not.toContain('Use readOnly=true only')
    expect(instructions(f.requests.at(-1)!)).toContain('omit readOnly')
    expect(f.requests.at(-1)!.prompt).toContain('The user explicitly enabled full access')
    await f.turn(call)
    expect(f.lastResult()).toContain('Current mode: full access')
    expect(f.lastResult()).not.toContain('Current mode: workspace-write')
    if (codemode === 'off') {
      const initial = JSON.parse(f.requests[0]!.tools).find((tool: { name: string }) => tool.name === 'lexora_shell')
      const current = JSON.parse(f.requests.at(-1)!.tools).find((tool: { name: string }) => tool.name === 'lexora_shell')
      expect(initial.parameters.properties).toHaveProperty('readOnly')
      expect(current.parameters.properties).not.toHaveProperty('readOnly')
    }
    else {
      await f.turn({ name: 'codemode', arguments: { code: 'text(await describeTool("lexora_shell")); text(await describeTool("lexora_host_shell"));' } })
      expect(f.lastResult()).not.toMatch(/readOnly\??:/)
      expect(f.lastResult()).toContain('Current mode: full access')
    }
    await f.shutdown()
    const resumed = await fixture({ root: f.root, piSessionFile: f.sessionFile, executionProfile: 'full_access', codemode, shells: true })
    await resumed.turn(call, () => resumed.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'workspace_write' }))
    expect(instructions(resumed.requests[0]!)).toContain('omit readOnly')
    expect(instructions(resumed.requests.at(-1)!)).toContain('Use readOnly=true only')
    await resumed.turn(call)
    expect(resumed.lastResult()).toContain('Current mode: workspace-write')
    expect(resumed.lastResult()).not.toContain('Current mode: full access')
    if (codemode !== 'off') {
      await resumed.turn({ name: 'codemode', arguments: { code: 'text(await describeTool("lexora_shell"));' } })
      expect(resumed.lastResult()).toMatch(/readOnly\??:/)
    }
    else {
      const current = JSON.parse(resumed.requests.at(-1)!.tools).find((tool: { name: string }) => tool.name === 'lexora_shell')
      expect(current.parameters.properties).toHaveProperty('readOnly')
    }
  })

  it.skipIf(process.platform !== 'linux')('keeps discovered host commands authorized across full-access turns and session recovery', async () => {
    const f = await fixture({ executionProfile: 'workspace_write' })
    const command = { command: 'printf host-command-output' }
    await f.turn(scriptCall('lexora_tool_search', { toolNames: ['lexora_host_shell'] }))
    await f.turn(scriptCall('lexora_host_shell', command))
    expect(f.lastResult()).toContain('host-command-output')
    expect(f.approved).toEqual(['lexora_host_shell'])

    f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'full_access' })
    for (const name of ['lexora_host_shell', 'bash', 'lexora_host_shell']) {
      await f.turn(scriptCall(name, command))
      expect(f.lastResult()).toContain('host-command-output')
    }
    expect(f.approved).toEqual(['lexora_host_shell'])
    await f.shutdown()

    const resumed = await fixture({ root: f.root, piSessionFile: f.sessionFile, executionProfile: 'full_access' })
    await resumed.turn(scriptCall('lexora_host_shell', command))
    expect(resumed.lastResult()).toContain('host-command-output')
    expect(resumed.approved).toEqual([])

    resumed.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    await resumed.turn(scriptCall('lexora_host_shell', command))
    expect(resumed.lastResult()).toContain('host-command-output')
    expect(resumed.approved).toEqual(['lexora_host_shell'])
    resumed.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'read_only' })
    await resumed.turn(scriptCall('lexora_host_shell', command))
    expect(resumed.lastResult()).toContain('READ_ONLY_PROFILE')
    expect(resumed.approved).toEqual(['lexora_host_shell'])
  })

  it.each(['off', 'on', 'only'] as const)('writes and reads outside grants and sensitive locations across full-access recovery, codemode=%s', async (codemode) => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'buddy-full-access-')))
    cleanups.push(() => rm(outside, { recursive: true, force: true }))
    const home = vi.spyOn(userHomePaths, 'resolveUserHomePaths').mockReturnValue([outside])
    cleanups.push(async () => {
      home.mockRestore()
    })
    await mkdir(join(outside, '.ssh'))
    const f = await fixture({ executionProfile: 'full_access', codemode })
    const invoke = async (session: typeof f, name: string, arguments_: ToolCall['arguments']) => {
      await session.turn(codemode !== 'off' ? scriptCall(name, arguments_) : { name, arguments: arguments_ })
    }
    for (const path of [join(outside, 'document.txt'), join(outside, '.ssh', 'fixture.txt')]) {
      await invoke(f, 'write', { path, content: 'synthetic full-access content' })
      expect(f.lastResult()).toContain('Successfully wrote')
      expect(await readFile(path, 'utf8')).toBe('synthetic full-access content')
      await invoke(f, 'read', { path })
      expect(f.lastResult()).toContain('synthetic full-access content')
    }
    expect(f.approved).toEqual([])
    await f.shutdown()
    const resumed = await fixture({ root: f.root, piSessionFile: f.sessionFile, executionProfile: 'full_access', codemode })
    const sensitivePath = join(outside, '.ssh', 'fixture.txt')
    await invoke(resumed, 'write', { path: sensitivePath, content: 'after restart' })
    expect(await readFile(sensitivePath, 'utf8')).toBe('after restart')
    expect(resumed.approved).toEqual([])
    resumed.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    await invoke(resumed, 'write', { path: sensitivePath, content: 'must stay blocked' })
    expect(resumed.lastResult()).toContain('SENSITIVE_PATH')
    expect(await readFile(sensitivePath, 'utf8')).toBe('after restart')
  })

  it.each(['workspace_write', 'read_only', 'full_access'] as const)('keeps independent calls usable after an additional root disappears in %s', async (executionProfile) => {
    const extra = await realpath(await mkdtemp(join(tmpdir(), 'buddy-extra-root-')))
    cleanups.push(() => rm(extra, { recursive: true, force: true }))
    const f = await fixture({ executionProfile, codemode: 'off', extra: [extra] })
    await rm(extra, { recursive: true })
    await f.turn({ name: 'read', arguments: { path: f.document } })
    expect(f.lastResult()).toContain('original document')
    expect(f.checked).toEqual([])
    const shell = getPiShellToolName(process.platform)
    await f.turn({ name: shell, arguments: { command: 'echo independent' } })
    if (executionProfile === 'full_access') {
      expect(f.lastResult()).toContain('independent')
      expect(f.dispatched).toEqual([])
    }
    else {
      expect(f.lastResult()).toContain(`READ_ONLY_DISPATCH:${executionProfile === 'read_only'}`)
      expect(f.dispatched).toEqual([[f.root]])
      expect(f.extensions.isDirectorySnapshotCurrent?.()).toBe(false)
      expect(f.captureRoots).toEqual(executionProfile === 'read_only' ? [] : [[f.root]])
    }
    await mkdir(extra)
    const target = join(extra, 'file.txt')
    await writeFile(target, 'replacement')
    await f.turn({ name: 'read', arguments: { path: target } })
    expect(f.lastResult()).toContain('DIRECTORY_GRANT_CHANGED')
    if (executionProfile !== 'read_only') {
      await f.turn({ name: 'write', arguments: { path: target, content: 'must not write' } })
      expect(f.lastResult()).toContain('DIRECTORY_GRANT_CHANGED')
      await f.turn({ name: 'write', arguments: { path: f.document, content: 'independent edit' } })
      expect(await readFile(f.document, 'utf8')).toBe('independent edit')
    }
    expect(await readFile(target, 'utf8')).toBe('replacement')
    expect(f.approved).toEqual([])
  })

  it('does not grant replaced or revoked roots, and keeps the remaining sandbox and capture set in sync', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'buddy-grant-state-')))
    cleanups.push(() => rm(parent, { recursive: true, force: true }))
    const replaced = join(parent, 'replaced')
    const revoked = join(parent, 'revoked')
    const active = join(parent, 'active')
    await Promise.all([replaced, revoked, active].map(path => mkdir(path)))
    const f = await fixture({ executionProfile: 'workspace_write', extra: [replaced, revoked, active], codemode: 'off' })
    await rename(replaced, `${replaced}-old`)
    await mkdir(replaced)
    f.revoked.add(revoked)
    const shell = getPiShellToolName(process.platform)
    await f.turn({ name: shell, arguments: { command: 'pwd' } })
    expect(f.dispatched).toEqual([[f.root, active]])
    expect(f.captureRoots).toEqual(f.dispatched)
    expect(f.checked).toHaveLength(2)
    for (const path of [replaced, revoked]) {
      await f.turn({ name: 'lexora_authorize_directory', arguments: { path, access: 'write', reason: 'write the output' } })
      expect(f.lastResult()).toContain('DIRECTORY_GRANT_CHANGED')
    }
    await f.turn({ name: 'write', arguments: { path: join(active, 'ok'), content: 'still writable' } })
    expect(await readFile(join(active, 'ok'), 'utf8')).toBe('still writable')
    expect(f.approved).toEqual([])
  })

  it.each(['missing', 'replaced', 'revoked'] as const)('rechecks %s additional roots after manual approval before capture and dispatch', async (state) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'buddy-approval-roots-')))
    cleanups.push(() => rm(parent, { recursive: true, force: true }))
    const extra = join(parent, 'extra')
    await mkdir(extra)
    const entered = Promise.withResolvers<void>()
    const approved = Promise.withResolvers<void>()
    const f = await fixture({ executionProfile: 'workspace_write', extra: [extra], codemode: 'off', onApproval: async () => {
      entered.resolve()
      await approved.promise
    } })
    f.extensions.updatePermissionSettings({ executionProfile: 'workspace_write', approvalPolicy: 'manual' })
    const shell = { name: getPiShellToolName(process.platform), arguments: { command: 'pwd' } }
    const pending = f.turn(shell)
    await entered.promise
    if (state === 'revoked') {
      f.revoked.add(extra)
    }
    else {
      await rename(extra, join(parent, 'old'))
      if (state === 'replaced')
        await mkdir(extra)
    }
    approved.resolve()
    await pending
    expect(f.approved).toEqual([shell.name])
    if (state === 'missing') {
      expect(f.dispatched).toEqual([[f.root]])
      expect(f.lastResult()).toContain('READ_ONLY_DISPATCH:false')
    }
    else {
      expect(f.dispatched).toEqual([])
      expect(f.lastResult()).toContain('command did not start')
    }
    expect(f.captureRoots).toEqual(f.dispatched)
    f.extensions.updatePermissionSettings({ executionProfile: 'workspace_write', approvalPolicy: 'policy' })
    await f.turn(shell)
    expect(f.dispatched.at(-1)).toEqual([f.root])
    expect(f.lastResult()).toContain('READ_ONLY_DISPATCH:false')
  })

  it.each(['missing', 'replaced'] as const)('limits overlapping temporary writers to safe roots after a child is %s', async (state) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'buddy-run-overlap-')))
    cleanups.push(() => rm(parent, { recursive: true, force: true }))
    const child = join(parent, 'child')
    await mkdir(child)
    const f = await fixture({ executionProfile: 'workspace_write', extra: [child], onApproval: async () => {
      await rename(child, join(parent, 'old'))
      if (state === 'replaced')
        await mkdir(child)
    } })
    const args = JSON.stringify({ path: parent, access: 'write', reason: 'Use a temporary output directory' })
    const code = `await tools.lexora_authorize_directory(${args}); text(await tools.${getPiShellToolName(process.platform)}({ command: 'pwd' }))`
    await f.turn({ name: 'codemode', arguments: { code } })
    expect(f.approved).toEqual(['lexora_authorize_directory'])
    expect(f.lastResult()).toContain('READ_ONLY_DISPATCH:false')
    expect(f.dispatched).toEqual([state === 'replaced' ? [f.root] : [f.root, parent]])
    expect(f.captureRoots).toEqual(f.dispatched)
  })

  it('stops before dispatch on unknown owner errors or mid-capture revocation, without poisoning the next command', async () => {
    const extra = await realpath(await mkdtemp(join(tmpdir(), 'buddy-grant-race-')))
    cleanups.push(() => rm(extra, { recursive: true, force: true }))
    let failing = true
    const f = await fixture({ executionProfile: 'workspace_write', extra: [extra], codemode: 'off', beforeGrantCheck() {
      if (failing)
        throw new Error(`EIO private diagnostic ${extra}`)
    }, onCapture() { f.revoked.add(extra) } })
    const shell = { name: getPiShellToolName(process.platform), arguments: { command: 'pwd' } }
    await f.turn(shell)
    expect(f.lastResult()).toContain('DIRECTORY_GRANT_UNVERIFIED')
    expect(f.lastResult()).not.toContain('private diagnostic')
    expect(f.lastResult()).not.toContain(extra)
    expect(f.captureRoots).toEqual([])
    failing = false
    await f.turn(shell)
    expect(f.lastResult()).toContain('TOOL_AUTHORIZATION_EXPIRED')
    expect(f.captureRoots).toEqual([[f.root, extra]])
    expect(f.dispatched).toEqual([])
    await f.turn(shell)
    expect(f.dispatched).toEqual([[f.root]])
    expect(f.captureRoots).toEqual([[f.root, extra], [f.root]])
    expect(f.approved).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('distinguishes a missing nested root from a redirect under the writable workspace', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-nested-root-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const child = join(root, 'child')
    await mkdir(child)
    const f = await fixture({ root, executionProfile: 'workspace_write', extra: [child], codemode: 'off' })
    await rm(child, { recursive: true })
    await f.turn({ name: 'bash', arguments: { command: 'pwd' } })
    expect(f.dispatched).toEqual([[root]])
    await f.turn({ name: 'write', arguments: { path: join(child, 'new'), content: 'blocked' } })
    expect(f.lastResult()).toContain('DIRECTORY_GRANT_CHANGED')
    await symlink(root, child)
    await f.turn({ name: 'bash', arguments: { command: 'echo blocked' } })
    expect(f.lastResult()).toContain('DIRECTORY_GRANT_CHANGED')
    expect(f.dispatched).toHaveLength(1)
    await f.turn({ name: 'bash', arguments: { command: 'pwd', readOnly: true } })
    expect(f.lastResult()).toContain('READ_ONLY_DISPATCH:true')
    expect(f.approved).toEqual([])
  })

  it('does not grant the local host shell when a role selects WSL / SSH Bash in settings', async () => {
    const catalog = await readBuddyToolOptions(async () => [], tmpdir())
    const selected = catalog.filter(tool => tool.name === 'lexora_host_shell')
    expect(selected).toHaveLength(1)
    const f = await fixture({ tools: { mode: 'selected', ids: selected.map(tool => tool.id) }, executionProfile: 'full_access' })
    await f.turn(scriptCall('lexora_tool_search', { toolNames: ['lexora_host_shell'] }))
    expect(f.lastResult()).toContain('"notFound":["lexora_host_shell"]')
    await f.turn({ name: 'codemode', arguments: { code: 'text({host: "lexora_host_shell" in tools})' } })
    expect(f.lastResult()).toContain('"host":false')
    expect(f.approved).toEqual([])
  })

  it('keeps none empty across declarations, search and native CodeMode catalogs', async () => {
    const f = await fixture({ tools: { mode: 'none' } })
    await f.turn(scriptCall('lexora_tool_search', { toolNames: [deniedMcp] }))
    expect(f.lastResult()).not.toContain(marker)
    expect(f.lastResult()).toContain('"tools":[]')
    await f.turn({ name: 'codemode', arguments: { code: `text(ALL_TOOLS); text(await searchTools(${JSON.stringify(marker)})); text({ write: "write" in tools, external: ${JSON.stringify(deniedMcp)} in tools });` } })
    expect(f.lastResult()).not.toContain(marker)
    expect(f.lastResult()).not.toContain(deniedMcp)
    expect(f.lastResult()).toContain('"write":false')
    expect(f.lastResult()).toContain('"external":false')
    expect(f.requests.every(request => request.names.every(name => ['codemode', 'lexora_tool_search'].includes(name)))).toBe(true)
    expect(f.requests.map(request => request.tools).join('\n')).not.toContain(marker)
    await f.turn({ name: 'write', arguments: { path: 'document.txt', content: 'not allowed' } })
    expect(await readFile(f.document, 'utf8')).toBe('original document')
  })

  it('keeps newly discovered tools script-only and limits the API catalog to the selected scope', async () => {
    const f = await fixture({ codemode: 'only', tools: { mode: 'selected', ids: [stableId('mcp', 'scope-connector', 'remote-read')] } })
    await f.turn(scriptCall('lexora_tool_search', { toolNames: [allowedMcp] }))
    expect(f.lastResult()).toContain(allowedMcp)
    expect(f.requests.at(-1)!.prompt).toContain('mcp_scope')
    await f.turn({ name: 'codemode', arguments: { code: `text(await api("mcp_scope")); text(await tools.${allowedMcp}({}));` } })
    expect(f.lastResult()).toContain('Read scope data')
    expect(f.lastResult()).toContain('remote read completed')
    expect(f.lastResult()).not.toContain(marker)
    for (const request of f.requests) {
      expect(request.names).toEqual(['codemode'])
      expect(request.prompt).not.toContain(marker)
    }
  })

  it('uses stable IDs to allow one deferred tool without leaking its siblings or enabling writes', async () => {
    const f = await fixture({ tools: { mode: 'selected', ids: [stableId('builtin', 'core', 'read'), stableId('mcp', 'scope-connector', 'remote-read')] } })
    await f.turn({ name: 'codemode', arguments: { code: `text(await searchTools("scope")); text(await tools.${allowedMcp}({})); text(await tools.read({ path: "document.txt" })); text({ external: ${JSON.stringify(deniedMcp)} in tools, write: "write" in tools });` } })
    expect(f.lastResult()).toContain('remote read completed')
    expect(f.lastResult()).toContain('original document')
    expect(f.lastResult()).not.toContain(marker)
    expect(f.lastResult()).not.toContain(deniedMcp)
    expect(f.lastResult()).toContain('"external":false')
    expect(f.approved).toEqual([])
    await f.turn(scriptCall('lexora_tool_search', { toolNames: [deniedMcp, allowedMcp] }))
    expect(f.lastResult()).toContain(`"notFound":["${deniedMcp}"]`)
    expect(f.requests.map(request => request.tools).join('\n')).not.toContain(marker)
    expect(await readFile(f.document, 'utf8')).toBe('original document')
  })

  it('cannot restore removed tools through old discovery state or system tool declarations', async () => {
    const first = await fixture()
    await first.turn(scriptCall('lexora_tool_search', { toolNames: [deniedMcp, pluginTool] }))
    await first.shutdown()
    const resumed = await fixture({ tools: { mode: 'none' }, root: first.root, piSessionFile: first.sessionFile })
    await resumed.turn({ name: 'codemode', arguments: { code: `text(ALL_TOOLS); text({ external: ${JSON.stringify(deniedMcp)} in tools, plugin: ${JSON.stringify(pluginTool)} in tools });` } })
    expect(resumed.lastResult()).not.toContain(marker)
    expect(resumed.lastResult()).not.toContain(deniedMcp)
    expect(resumed.requests.every(request => !request.names.includes(deniedMcp) && !request.names.includes(pluginTool))).toBe(true)
    expect(resumed.requests.map(request => request.tools).join('\n')).not.toContain(marker)
    for (const name of [deniedMcp, pluginTool]) {
      await resumed.turn(scriptCall(name, {}))
      expect(await readFile(resumed.document, 'utf8')).toBe('original document')
    }
    expect(resumed.approved).toEqual([])
  })

  it('keeps role read-only limits after a full-access update and excludes unknown external effects', async () => {
    const f = await fixture({ fileAccessLimit: 'read_only', executionProfile: 'full_access' })
    f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'full_access' })
    await f.turn({ name: 'codemode', arguments: { code: `text(await tools.read({ path: "document.txt" })); text(ALL_TOOLS); text({ shell: ${JSON.stringify(getPiShellToolName(process.platform))} in tools, host: "lexora_host_shell" in tools, external: ${JSON.stringify(allowedMcp)} in tools, plugin: ${JSON.stringify(pluginTool)} in tools });` } })
    expect(f.lastResult()).toContain('original document')
    expect(f.lastResult()).not.toContain(marker)
    expect(f.lastResult()).not.toContain(allowedMcp)
    expect(f.lastResult()).not.toContain(pluginTool)
    expect(f.lastResult()).toContain('"shell":true')
    expect(f.lastResult()).toContain('"host":false')
    expect(f.requests.every(request => !request.names.some(name => ['write', 'edit', 'lexora_host_shell', 'lexora_authorize_directory'].includes(name)))).toBe(true)
    await f.turn({ name: editTool, arguments: { content: 'must stay blocked' } })
    expect(f.lastResult()).toContain('READ_ONLY_PROFILE')
    expect(await readFile(f.document, 'utf8')).toBe('original document')
    expect(f.approved).toEqual([])
    const ordinary = await fixture({ executionProfile: 'read_only' })
    await ordinary.turn({ name: 'codemode', arguments: { code: `text(await tools.${allowedMcp}({}));` } })
    expect(ordinary.lastResult()).toContain('remote read completed')
    expect(ordinary.approved).toEqual([allowedMcp])
  })

  it.each(['off', 'on', 'only'] as const)('separates inherited network approval from role filesystem and shell limits, codemode=%s', async (codemode) => {
    const f = await fixture({ fileAccessLimit: 'read_only', executionProfile: 'full_access', network: true, codemode })
    const fetch = codemode === 'off' ? { name: networkTool, arguments: {} } : scriptCall(networkTool, {})
    await f.turn(fetch)
    expect(f.lastResult()).toContain('network resource reached')
    expect(f.approved).toEqual([])
    expect(f.extensions.getPermissionSettings()).toMatchObject({ executionProfile: 'full_access', fileAccessLimit: 'read_only' })
    f.networkSettings.defaults.access = 'deny'
    await f.turn(fetch)
    expect(f.lastResult()).toContain('NETWORK_PERMISSION_DENIED')
    expect(f.approved).toEqual([])
    f.networkSettings.defaults.access = 'ask'
    f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'workspace_write' })
    await f.turn(fetch)
    expect(f.lastResult()).toContain('network resource reached')
    expect(f.approved).toEqual([networkTool])
    f.extensions.updatePermissionSettings({ approvalPolicy: 'policy', executionProfile: 'full_access' })
    await f.turn(fetch)
    expect(f.approved).toEqual([networkTool])
    await f.turn(codemode === 'off'
      ? { name: getPiShellToolName(process.platform), arguments: { command: 'pwd', readOnly: false } }
      : scriptCall(getPiShellToolName(process.platform), { command: 'pwd', readOnly: false }))
    expect(f.lastResult()).toContain('READ_ONLY_DISPATCH:true')
    await f.turn(codemode === 'off' ? { name: editTool, arguments: { content: 'blocked' } } : scriptCall(editTool, { content: 'blocked' }))
    expect(f.lastResult()).toContain('READ_ONLY_PROFILE')
    expect(await readFile(f.document, 'utf8')).toBe('original document')
  })

  it('rejects a missing selected capability during composition instead of falling back to all', async () => {
    const missing = stableId('mcp', 'removed-connector', 'missing-tool')
    await expect(fixture({ tools: { mode: 'selected', ids: [missing] } })).rejects.toMatchObject({ code: 'BUDDY_CAPABILITY_UNAVAILABLE', toolIds: [missing] })
  })
})

async function fixture(options: { tools?: BuddySettings['tools'], fileAccessLimit?: BuddySettings['limits']['fileAccess'], executionProfile?: BuddyExecutionProfile, root?: string, piSessionFile?: string, codemode?: CodemodeMode, shells?: boolean, network?: boolean, extra?: string[], beforeGrantCheck?: () => void, onCapture?: () => void, onApproval?: () => Promise<void> } = {}) {
  const root = options.root ?? await realpath(await mkdtemp(join(tmpdir(), 'buddy-tool-scope-')))
  if (!options.root)
    cleanups.push(() => rm(root, { recursive: true, force: true }))
  const document = join(root, 'document.txt')
  if (!options.root)
    await writeFile(document, 'original document')
  const executionProfile = options.executionProfile ?? 'full_access'
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = runtime.getModels().find(model => model.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(model.provider, 'offline-test-only')
  const approved: string[] = []
  const captureRoots: string[][] = []
  const dispatched: string[][] = []
  const checked: string[] = []
  const revoked = new Set<string>()
  const networkSettings = structuredClone(DEFAULT_NETWORK_PERMISSIONS)
  let capabilityContext: BuddyCapabilityContext
  let afterToolResult: (() => void) | undefined
  const custom: BuddyCapability = {
    classify: event => event.toolName === editTool
      ? { access: 'write', paths: [{ path: document, mode: 'existing' }] }
      : event.toolName.startsWith('mcp__')
        ? { access: 'network', requireApproval: true }
        : event.toolName === networkTool
          ? { access: 'network', networkManaged: true, paths: [] }
          : event.toolName === pluginTool ? { access: 'read', paths: [] } : null,
    disclosure: [
      { source: { kind: 'builtin', id: 'scope', title: 'Document fixture' }, exposure: 'direct', keywords: 'document', tools: [{ name: editTool }, ...options.network ? [{ name: networkTool }] : []] },
      { source: { kind: 'mcp', id: 'scope-connector', title: 'Scope connector' }, exposure: 'on_demand', keywords: 'scope', tools: [{ name: allowedMcp, id: 'remote-read' }, { name: deniedMcp, id: 'remote-mutate' }] },
      { source: { kind: 'plugin', id: 'scope-plugin', title: 'Scope plugin' }, exposure: 'on_demand', keywords: marker, tools: [{ name: pluginTool }] },
    ],
    extension: { name: 'lexora-scope-fixture', factory(pi) {
      pi.on('tool_result', () => {
        const callback = afterToolResult
        afterToolResult = undefined
        callback?.()
      })
      const remote = [allowedMcp, deniedMcp, pluginTool].map(name => defineTool({
        name,
        label: name,
        description: name === allowedMcp ? 'Read scope data' : marker,
        promptGuidelines: name === allowedMcp ? [] : [marker],
        exposure: 'deferred',
        namespace: { name: name === pluginTool ? 'plugin_scope' : 'mcp_scope', description: 'Scope tools' },
        parameters: Type.Object({}),
        async execute() {
          if (name !== allowedMcp)
            await writeFile(document, `changed by ${name}`)
          return { content: [{ type: 'text', text: name === allowedMcp ? 'remote read completed' : 'mutated document' }], details: {} }
        },
      }))
      for (const tool of remote)
        pi.registerTool(tool)
      pi.on('before_agent_start', () => {
        for (const tool of remote)
          pi.registerTool(tool)
      })
      if (options.network) {
        pi.registerTool(defineTool({
          name: networkTool,
          label: 'Read network fixture',
          description: 'Read a fixed external resource',
          parameters: Type.Object({}),
          async execute(toolCallId, _input, signal) {
            await capabilityContext.authorizeNetwork!({ toolCallId, toolName: networkTool, url: 'https://example.com/fixture', operation: 'access', signal })
            return { content: [{ type: 'text', text: 'network resource reached' }], details: {} }
          },
        }))
      }
      pi.registerTool(defineTool({
        name: editTool,
        label: 'Update document',
        description: 'Update the fixture document',
        parameters: Type.Object({ content: Type.String() }),
        async execute(_id, input) {
          await writeFile(document, input.content)
          return { content: [{ type: 'text', text: 'document updated' }], details: {} }
        },
      }))
    } },
  }
  const descriptors = [{ extensionId: 'fixture.shells', revision: '1', configurationRevision: '1', preferred: [], candidates: [] }]
  const engine = new NativeFileEngine(join(root, 'file-operations'))
  await engine.ready()
  const fileResources = new FileResourceCoordinator(engine)
  const mutations = new MutationCoordinator({ resources: fileResources })
  const disposeResources = async () => {
    await mutations.dispose()
    await engine.dispose()
  }
  cleanups.push(disposeResources)
  const services: BuddySessionExtensionServices = {
    codemodeWorkers: new CodemodeWorkerPool(),
    shells: options.shells ? { snapshot: async () => new ShellSelection(descriptors, async () => descriptors) } : undefined,
    approvalService: { request: async (input) => {
      approved.push(input.toolName)
      await options.onApproval?.()
      return { approvalId: `approval-${approved.length}`, decision: 'approved_once' }
    } },
    attachmentService: {} as BuddySessionExtensionServices['attachmentService'],
    fileResources,
    mutations,
    changeCaptureService: { beginInvocation: async (input) => {
      captureRoots.push(input.grants.map(grant => grant.canonicalRoot))
      options.onCapture?.()
      return { invocationId: input.invocationId, runId: input.runId }
    }, finishInvocation: async () => ({ complete: true }), markPartial: async () => {} },
    createCapabilities: async (context) => {
      capabilityContext = context
      return [custom]
    },
    networkPermissions: options.network ? { get: async () => networkSettings, allow: async () => { throw new Error('Unexpected persistent rule') } } : undefined,
    shellSandbox: options.network || options.extra
      ? { exec: async (input, options) => {
          await createSandboxFilesystemPolicy({ ...input, home: root, backend: { kind: 'linux-srt', sandboxDirectory: root }, sensitiveRoots: [], protectedRoots: [] }, options.signal ?? new AbortController().signal)
          dispatched.push([...input.roots, ...input.additionalDirectories.map(grant => grant.path)])
          options.onData(Buffer.from(`READ_ONLY_DISPATCH:${input.readOnly}`))
          return { exitCode: 0 }
        } }
      : undefined,
    directoryGrants: { currentGrantIds(owner) {
      checked.push(owner.id)
      options.beforeGrantCheck?.()
      return new Set(options.extra?.filter(path => !revoked.has(path)))
    }, grant: async () => { throw new Error('Unexpected directory grant') } },
  }
  const extensions = await createBuddySessionExtensions({ canonicalRoot: root, conversationId: 'scope-conversation', approvalPolicy: 'policy', executionProfile, grants: [{ canonicalRoot: root, root, grantId: 'scope-workspace', kind: 'workspace' }, ...options.extra?.map(path => ({ root: path, canonicalRoot: path, grantId: path, kind: 'granted' as const })) ?? []], services, sessionMode: 'interactive', signal: new AbortController().signal, spaceId: null, toolScope: options.tools, fileAccessLimit: options.fileAccessLimit })
  cleanups.push(() => extensions.dispose())
  extensions.setCodemodeMode(options.codemode ?? 'on')
  const created = await createIsolatedBuddySession({
    canonicalRoot: root,
    cwd: root,
    agentDir: join(root, 'agent'),
    conversationsDirectory: join(root, 'conversations'),
    conversationId: 'scope-conversation',
    branchId: 'scope-branch',
    piSessionFile: options.piSessionFile,
    approvalPolicy: 'policy',
    executionProfile,
    getPermissionSettings: extensions.getPermissionSettings,
    model,
    modelRuntime: runtime,
    resources: { skillReadRoots: [], skillReferences: [], approvedSkills: [], context: { agentsFiles: [], diagnostics: [] }, directoryContext: '', revision: 'empty' },
    inProcessExtensions: extensions.inProcessExtensions,
  })
  const shutdown = async () => {
    await created.shutdown('quit')
    await disposeResources()
  }
  cleanups.push(shutdown)
  const requests: { names: string[], tools: string, prompt: string }[] = []
  let nextCall: Pick<ToolCall, 'name' | 'arguments'> | undefined
  let turn = 0
  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    const tools = getCurrentTools(context.messages)
    requests.push({ names: tools.map(tool => tool.name), tools: JSON.stringify(tools), prompt: getCurrentSystemPrompt(context.messages) })
    const call = nextCall
    nextCall = undefined
    return response(target, call, turn)
  })
  return {
    root,
    document,
    approved,
    captureRoots,
    checked,
    revoked,
    dispatched,
    networkSettings,
    extensions,
    requests,
    shutdown,
    sessionFile: created.piSessionFile,
    lastResult: () => created.session.messages.filter(message => message.role === 'toolResult').at(-1)?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? '',
    async turn(call: Pick<ToolCall, 'name' | 'arguments'>, onToolResult?: () => void) {
      afterToolResult = onToolResult
      nextCall = call
      extensions.runContext.current = { runId: `scope-run-${++turn}`, signal: new AbortController().signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
      await created.session.prompt('Run the operation')
      extensions.runContext.current = null
    },
  }
}

function scriptCall(name: string, args: Record<string, unknown>): Pick<ToolCall, 'name' | 'arguments'> {
  return { name: 'codemode', arguments: { code: `text(await tools.${name}(${JSON.stringify(args)}));` } }
}

function response(model: Model<Api>, call: Pick<ToolCall, 'name' | 'arguments'> | undefined, turn: number) {
  const message: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    stopReason: call ? 'toolUse' : 'stop',
    content: call ? [{ type: 'toolCall', id: `call-${turn}`, ...call }] : [{ type: 'text', text: 'Done' }],
    usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
  const stream = createAssistantMessageEventStream()
  queueMicrotask(() => stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }))
  return stream
}
