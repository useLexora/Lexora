import type { AssistantMessage, ImageContent, ToolCall } from '@earendil-works/pi-ai'
import type { BuddySettings } from '../../../../../shared/buddies/buddySettings'
import type { DesktopReference } from '../../../attachments/desktopReference'
import type { BuddyCapabilityServices } from '../../../createBuddyCapabilityFactory'
import type { SpaceFileService } from '../../../spaces/SpaceFileService'
import type { SpaceRecord } from '../../../storage/spaceRepository'
import type { SessionToolResults } from '../../../toolResults/SessionToolResults'
import type { WebContentPages } from '../../../web/WebContentCache'
import type { BuddySessionExtensionServices } from '../../extensions/createBuddySessionExtensions'
import type { BuddySessionFactoryOptions } from '../BuddySessionFactory'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { strToU8, zipSync } from 'fflate'
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import { currentPlatform } from '../../../../../platform/currentPlatform'
import { AttachmentInputMaterializer } from '../../../attachments/AttachmentInputMaterializer'
import { bindDesktopReference } from '../../../attachments/desktopReference'
import { ImageBlobStore } from '../../../attachments/ImageBlobStore'
import { InputMaterialProjector } from '../../../attachments/InputMaterialProjector'
import { inspectLocalResource } from '../../../attachments/localResource'
import { readBuddyToolOptions } from '../../../buddies/readBuddyToolOptions'
import { MutationCoordinator } from '../../../changes/MutationCoordinator'
import { assertInputReferencesReadable } from '../../../chat/ChatInputPreparation'
import { createMcpTools } from '../../../connectors/mcp/createMcpTools'
import { createBuddyCapabilityFactory } from '../../../createBuddyCapabilityFactory'
import { LinuxWriteRecoveryError } from '../../../spaces/linuxBinaryWrite'
import { createBuddyInputReference } from '../../context/BuddyInputReference'
import { CodemodeWorkerPool } from '../../execution/CodemodeWorkerPool'
import { createBuddySessionExtensions } from '../../extensions/createBuddySessionExtensions'
import { SessionToolScope } from '../../extensions/discovery/SessionToolScope'
import { BuddySessionBlueprintService } from '../BuddySessionBlueprintService'
import { BuddySessionFactory } from '../BuddySessionFactory'
import { createIsolatedBuddySession } from './isolatedBuddySession'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

const cwd = '/home/guest/linux project'
const ssh = { alias: 'build-server', identity: 'a'.repeat(64), user: 'guest', uid: 1000, home: '/home/guest' }
const wsl = { distributionName: 'Test Linux', distributionId: '15676d7b-527b-4e45-a5d0-caf792b3b4e7', user: 'guest', uid: 1000, home: '/home/guest' }
const referenceTools = ['lexora_reference_list', 'lexora_reference_read', 'lexora_session_search', 'lexora_session_read']

describe('linux product sessions in Pi', () => {
  it.each(['ssh', 'wsl'] as const)('routes files, web, discovery and references only to their intended services on %s', async (transport) => {
    const f = await fixture({ transport })
    expect(f.registered).toEqual(expect.arrayContaining([...referenceTools, 'ls', 'read', 'grep', 'find', 'edit', 'write', 'lexora_host_shell', 'lexora_desktop_read', 'lexora_result_read', 'lexora_result_copy', 'lexora_reference_materialize', 'lexora_workspace_preview', 'lexora_web_search', 'lexora_web_fetch', 'lexora_output_present', 'lexora_agents', 'lexora_ask_user', 'lexora_wait_user', 'codemode']))
    expect(f.registered).not.toContain('bash')
    expect(f.registered).not.toContain('powershell')
    expect(f.registered.join(' ')).not.toMatch(/lexora_(?:shell|authorize_directory|plugin_build|system|skill_prepare)/)
    expect(f.registered).toEqual(expect.arrayContaining(['lexora_buddy_list', 'lexora_buddy_automation', 'lexora_browser_task_tabs', 'lexora_plugin_capabilities', f.mcpName]))
    expect(f.extensions.resourceRevisions).toContainEqual({ source: 'connector', id: 'mcp:scope', revision: 'workspace' })
    expect(f.extensions.toolCapabilities.snapshot.status).toBe('ready')
    expect(f.extensions.toolCapabilities.canUse(referenceTools, { model: f.model })).toBe(true)
    const discovered = await f.call('lexora_tool_search', { toolNames: [...referenceTools, 'bash'] })
    expect(JSON.parse(discovered)).toMatchObject({ notFound: ['bash'] })
    expect(f.requests.at(-1)?.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(referenceTools))
    expect(f.requests[0]?.prompt).toContain(transport === 'ssh' ? ssh.alias : wsl.distributionName)
    expect(f.requests[0]?.prompt).toContain(`<cwd>\n${cwd}\n</cwd>`)
    expect(f.requests[0]?.prompt).toContain('Project instructions from Linux')
    expect(f.requests[0]?.prompt).not.toContain(f.root)
    expect(f.requests[0]?.prompt).not.toContain(ssh.identity)
    await f.call('lexora_tool_search', { toolNames: [f.mcpName, 'lexora_browser_open'] })
    expect(f.requests.at(-1)?.tools.map(tool => tool.name)).toContain(f.mcpName)
    expect(await f.call(f.mcpName, {})).toContain('service-only')
    expect(f.lastResult()?.isError).toBe(false)
    await f.call('lexora_browser_open', { path: 'note.txt' })
    expect(f.lastResult()?.isError).toBe(true)
    expect(await f.call('lexora_reference_list', {})).toContain('quote-id')
    expect(await f.call('lexora_reference_read', { sourceMessageId: 'user-message', referenceId: 'quote-id', kind: 'message', offset: 3000 })).toContain('snapshot-tail')
    expect(await f.call('lexora_session_search', { sessionId: 'other' })).toContain('referenced-message')
    expect(await f.call('lexora_session_read', { sessionId: 'other', source: { kind: 'message', messageId: 'referenced-message' } })).toContain('Referenced task answer')
    await f.call('lexora_session_read', { sessionId: 'other', source: { kind: 'artifact', artifactId: 'desktop' } })
    expect(f.lastResult()?.isError).toBe(true)
    const page = await f.call('lexora_web_fetch', { url: 'https://example.org/' })
    expect(page).toContain('outputTruncated')
    expect(JSON.stringify(f.lastResult())).not.toContain(f.root)
    expect(await f.call('codemode', { code: 'text(await tools.read({path:"note.txt"})); text({host:"bash" in tools,agents:"lexora_agents" in tools,ask:"lexora_ask_user" in tools})' })).toContain('"host":false,"agents":false,"ask":false')
    expect(JSON.stringify(f.lastResult())).toContain('Linux-only text')
    await f.call('codemode', { code: 'text(await tools.write({path:"note.txt", content:"updated remotely"}))' })
    expect(f.remote.get('note.txt')).toBe('updated remotely')
    expect(f.captures).toMatchObject([{ scope: { kind: 'linux-file', path: `${cwd}/note.txt` }, grants: [] }])
    expect(await f.call('lexora_output_present', { paths: ['note.txt'] })).toContain('published-file')
    expect(f.outputs).toEqual(['updated remotely'])
    await f.call('lexora_output_present', { paths: [join(f.root, 'note.txt')] })
    expect(f.lastResult()?.isError).toBe(true)
    expect(f.outputs).toEqual(['updated remotely'])
    expect(await readFile(join(f.root, 'note.txt'), 'utf8')).toBe('desktop copy')
    await f.call('read', { path: join(f.root, 'note.txt') })
    expect(f.lastResult()?.isError).toBe(true)
    expect(JSON.stringify(f.lastResult())).not.toContain('desktop copy')
    f.extensions.updatePermissionSettings({ executionProfile: 'read_only', approvalPolicy: 'policy' })
    const readonlyTools = await f.call('codemode', { code: 'text({write:"write" in tools,edit:"edit" in tools,shell:"lexora_host_shell" in tools})' })
    expect(readonlyTools).toContain('"write":false,"edit":false,"shell":false')
  })

  it('passes MCP result handles through Pi CodeMode and returns image blocks rather than just their labels', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAOZRu8sAAAAASUVORK5CYII='
    const f = await fixture({ transport: 'ssh', mcpImage: data })
    f.extensions.updatePermissionSettings({ executionProfile: 'full_access', approvalPolicy: 'policy' })
    await f.call('lexora_tool_search', { toolNames: [f.mcpName, 'lexora_result_read'] })
    const code = `
      const response = await tools[${JSON.stringify(f.mcpName)}]({})
      const ref = response.toolResults.find(entry => entry.kind === "image")
      const result = await tools.lexora_result_read({resultId: ref.resultId})
      image(result)
      text(response.structuredContent.label)
    `
    const reply = await f.call('codemode', { code })
    expect(reply).toContain('remote-business-value')
    expect(reply).not.toContain('pi-codemode-')
    expect(f.lastResult()).toMatchObject({ buddyToolMedia: { version: 1 } })
    expect(f.requests.at(-1)?.images).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/png', data }))
    expect(f.approvals).toEqual([])
  })

  it('continues the script’s own truncated output without a Core temp path or repeat execution', async () => {
    const f = await fixture({ transport: 'wsl' })
    const reply = await f.call('codemode', { code: 'return "a".repeat(48000) + "middle-🦊" + "b".repeat(48000)' })
    expect(reply).toContain('truncated output')
    expect(reply).not.toContain('middle-🦊')
    expect(JSON.stringify(f.lastResult())).not.toContain('pi-codemode-')
    const resultId = reply.match(/result:[a-f0-9-]{36}/)?.[0]
    assert.isDefined(resultId)
    await f.call('lexora_tool_search', { toolNames: ['lexora_result_read'] })
    const code = `text((await tools.lexora_result_read({resultId:"${resultId}",offset:48000,limit:9})).text)`
    expect(await f.call('codemode', { code })).toContain('middle-🦊')
    expect(f.approvals).toEqual([])
  })

  it('continues a web snapshot by resultId and cursor inside CodeMode without exposing a desktop cache path', async () => {
    const f = await fixture({ transport: 'ssh' })
    await f.call('lexora_tool_search', { toolNames: ['lexora_result_read'] })
    const code = `
      const url = "https://example.org/"
      const first = await tools.lexora_web_fetch({ url })
      const page = await tools.lexora_web_fetch({ url, cursor: first.nextCursor })
      const result = await tools.lexora_result_read({ resultId: first.resultId, offset: first.content.length })
      text({page:page.content, text:result.text, path:first.contentPath, same:page.resultId === result.resultId})
    `
    const reply = await f.call('codemode', { code })
    expect(reply).toContain('"page":"web-tail","text":"web-tail","path":null,"same":true')
    expect(reply).not.toContain(f.root)
    expect(f.approvals).toEqual([])
  })

  it('observes concurrent local writes while a desktop stdio MCP executes from Linux', async () => {
    const f = await fixture({ transport: 'ssh', stdio: true })
    await f.call('lexora_tool_search', { toolNames: [f.mcpName] })
    const other = await f.services.mutations.acquire({
      runId: 'local-run',
      invocationId: 'local-write',
      claims: [{ kind: 'file', canonicalPath: join(f.root, 'note.txt') }],
      signal: new AbortController().signal,
      lifetime: 'runtime',
    })
    try {
      expect(await f.call(f.mcpName, {})).toContain('service-only')
      expect(other.hasConcurrentChanges()).toBe(true)
      expect(f.captures).toMatchObject([{ toolName: f.mcpName, cwd: f.root, scope: { kind: 'untracked' }, grants: [] }])
      expect(f.approvals).toMatchObject([{ toolName: f.mcpName, cwd: f.root, linuxTarget: undefined }])
      expect(f.services.mutations.getRunState('run')).toEqual({ active: 0, pending: 0, hazards: [] })
    }
    finally {
      await other.release()
    }
  })

  it('never issues a temporary result for a linked desktop file, including in CodeMode', async () => {
    const f = await fixture({ transport: 'ssh', fileAccessLimit: 'read_only' })
    const path = join(f.root, 'alias.txt')
    await link(join(f.root, 'note.txt'), path)
    const direct = await f.call('lexora_desktop_read', { path })
    expect(f.lastResult()?.isError).toBe(true)
    expect(direct).not.toMatch(/desktop copy|result:/)
    const code = `try { text(await tools.lexora_desktop_read({path:${JSON.stringify(path)}})) } catch { text("read-rejected") }`
    const script = await f.call('codemode', { code })
    expect(script).not.toMatch(/desktop copy|result:/)
    expect(script).toContain('read-rejected')
    expect(f.captures).toEqual([])
  })

  it.each(['lexora_result_copy', 'lexora_reference_materialize'])('retains the original operation ID on uncertain %s writes via Pi and CodeMode', async (name) => {
    const writes = new Map<string, string>()
    const f = await fixture({
      transport: 'ssh',
      async writeLinuxBytes(target) {
        const operationId = randomUUID()
        if (writes.has(target.path))
          throw new Error('DUPLICATE_SUBMISSION')
        writes.set(target.path, operationId)
        throw new LinuxWriteRecoveryError(operationId)
      },
    })
    f.extensions.updatePermissionSettings({ executionProfile: 'full_access', approvalPolicy: 'policy' })
    await f.call('lexora_tool_search', { toolNames: [name] })
    const source: ToolCall['arguments'] = name === 'lexora_result_copy'
      ? { resultId: (await f.call('lexora_desktop_read', { path: join(f.root, 'note.txt') })).match(/result:[a-f0-9-]{36}/)![0] }
      : { sourceMessageId: 'user-message', referenceId: 'guide' }
    const direct = await f.call(name, { ...source, path: 'first.bin' })
    expect(f.lastResult()?.isError).toBe(true)
    expect(direct).toContain(`FILE_RECOVERY_REQUIRED: ${writes.get('first.bin')}`)
    const code = `try { await tools.${name}(${JSON.stringify({ ...source, path: 'second.bin' })}) } catch (error) { text(error.message) }`
    const script = await f.call('codemode', { code })
    expect(script).toContain(`FILE_RECOVERY_REQUIRED: ${writes.get('second.bin')}`)
    expect(script).toContain('Do not replay')
    expect([...writes.keys()]).toEqual(['first.bin', 'second.bin'])
    expect(f.captures).toMatchObject(['first.bin', 'second.bin'].map(() => ({ toolName: name, cwd, scope: { kind: 'untracked' } })))
    expect(f.approvals).toEqual([])
  })

  it('reads and pages desktop results via Pi and CodeMode without making a Linux file or granting desktop file access to read', async () => {
    const f = await fixture({ transport: 'ssh' })
    const path = join(f.root, 'note.txt')
    await writeFile(path, `${'A'.repeat(16_000)}桌面-end`)
    const text = await f.call('lexora_desktop_read', { path })
    expect(text).not.toContain('桌面-end')
    const resultId = text.match(/result:[a-f0-9-]{36}/)?.[0]
    assert.isDefined(resultId)
    await f.call('lexora_tool_search', { toolNames: ['lexora_result_read', 'lexora_result_copy'] })
    expect(await f.call('lexora_result_read', { resultId, offset: 16000 })).toContain('桌面-end')
    await writeFile(path, 'changed')
    expect(await f.call('codemode', { code: `const r = await tools.lexora_desktop_read({path:${JSON.stringify(path)}}); text((await tools.lexora_result_read({resultId:r.resultId})).text)` })).toContain('changed')
    expect(await f.call('lexora_result_read', { resultId, offset: 16000 })).toContain('桌面-end')
    expect(await f.call('read', { path: 'note.txt' })).toContain('Linux-only text')
    expect(f.captures).toEqual([])
    expect([...f.remote.keys()]).toEqual(['note.txt'])
    await f.call('lexora_desktop_read', { path: 'note.txt' })
    expect(f.lastResult()?.isError).toBe(true)
    await truncate(path, 32 * 1024 * 1024 + 1)
    const failed = await f.call('lexora_desktop_read', { path })
    expect(f.lastResult()?.isError).toBe(true)
    expect(failed).toContain('32 MiB')
    expect(failed).not.toContain('result:')
  })

  it('uses ordinary desktop files and a single bound original outside the project after an unsupported reference copy', async () => {
    if (!currentPlatform.hostShellSupervision)
      return
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'desktop files-')))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const source = join(dir, '原件 $(false) [1].zip')
    const target = join(dir, 'separate target', 'new.zip')
    const ordinary = join(dir, 'ordinary.zip')
    await mkdir(join(dir, 'separate target'))
    const bytes = zipSync({ 'manifest.txt': strToU8('test content') })
    await writeFile(source, bytes)
    const bound = await bindDesktopReference(await inspectLocalResource(source))
    const f = await fixture({
      transport: 'wsl',
      desktop: bound,
      async writeLinuxStream() {
        throw new Error('FILE_UNSUPPORTED')
      },
    })
    f.services.delegation!.assertShellExecutionAllowed = () => {}
    f.extensions.updatePermissionSettings({ executionProfile: 'full_access', approvalPolicy: 'policy' })
    const desktopReference = { sourceMessageId: 'user-message', referenceId: 'original' }
    await f.call('lexora_tool_search', { toolNames: ['lexora_reference_materialize'] })
    expect(await f.call('lexora_reference_materialize', { ...desktopReference, path: 'requested.zip' })).toContain('FILE_UNSUPPORTED')
    expect(f.lastResult()?.isError).toBe(true)
    const shell = 'lexora_desktop_shell'
    const ps = currentPlatform.shell === 'powershell'
    const quote = (path: string) => `'${path.replaceAll('\'', ps ? '\'\'' : '\'\\\'\'')}'`
    const command = ps
      ? `[IO.File]::Copy($env:LEXORA_INPUT_FILE, ${quote(target)}, $false)`
      : `cp -- "$LEXORA_INPUT_FILE" ${quote(target)}`
    await f.call(shell, { command, desktopReference })
    expect(f.lastResult()).toMatchObject({ isError: false })
    expect(await readFile(target)).toEqual(Buffer.from(bytes))
    expect(JSON.stringify(f.lastResult())).not.toContain(source)
    const request = f.requests.at(-1)!
    expect(request.tools.find(tool => tool.name === shell)?.parameters).toMatchObject({
      properties: {
        desktopReference: {
          required: expect.arrayContaining(['sourceMessageId', 'referenceId']),
          description: expect.stringContaining(ps ? '$env:LEXORA_INPUT_FILE' : '"$LEXORA_INPUT_FILE"'),
        },
      },
    })
    expect(request.prompt).not.toContain('LEXORA_INPUT_FILE')
    expect(request.prompt).not.toContain(source)
    expect(f.approvals).toEqual([])
    await f.call(shell, {
      command: ps
        ? `if ($env:LEXORA_INPUT_FILE) { exit 1 }; [IO.File]::Copy(${quote(source)}, ${quote(ordinary)}, $false)`
        : `test -z "$LEXORA_INPUT_FILE" && cp -- ${quote(source)} ${quote(ordinary)}`,
    })
    expect(await readFile(ordinary)).toEqual(Buffer.from(bytes))
    await rm(target)
    await f.call(shell, { command, desktopReference: { ...desktopReference, referenceId: 'unrelated' } })
    expect(f.lastResult()?.isError).toBe(true)
    await writeFile(source, Buffer.alloc(bytes.length))
    await f.call(shell, { command, desktopReference })
    expect(f.lastResult()?.isError).toBe(true)
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses a selected original without reference tool discovery, but never reinterprets a snapshot or a role exclusion', async () => {
    if (!currentPlatform.hostShellSupervision)
      return
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'desktop-original-')))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const source = join(directory, 'selected.txt')
    await writeFile(source, 'selected content')
    const desktop = await bindDesktopReference(await inspectLocalResource(source))
    const shell = 'lexora_desktop_shell'
    const catalog = await readBuddyToolOptions(async () => [], cwd)
    const ids = catalog.filter(tool => tool.name === shell).map(tool => tool.id)
    const command = currentPlatform.shell === 'powershell' ? 'Get-Content -LiteralPath $env:LEXORA_INPUT_FILE' : 'cat -- "$LEXORA_INPUT_FILE"'
    const args = { command, desktopReference: { sourceMessageId: 'user-message', referenceId: 'original' } }
    const allowed = await fixture({ transport: 'ssh', desktop })
    allowed.services.delegation!.assertShellExecutionAllowed = () => {}
    allowed.extensions.updatePermissionSettings({ executionProfile: 'workspace_write', approvalPolicy: 'policy' })
    expect(await allowed.call(shell, { ...args, timeout: 50 })).toContain('selected content')
    expect(allowed.approvals).toHaveLength(1)
    expect(JSON.stringify(allowed.approvals)).not.toContain(source)
    const excluded = await fixture({ transport: 'wsl', desktop, tools: { mode: 'selected', ids } })
    const saved = await fixture({ transport: 'ssh' })
    for (const f of [excluded, saved]) {
      f.services.delegation!.assertShellExecutionAllowed = () => {}
      f.extensions.updatePermissionSettings({ executionProfile: 'full_access', approvalPolicy: 'policy' })
      const referenceId = f === saved ? 'guide' : 'original'
      await f.call(shell, { command, desktopReference: { ...args.desktopReference, referenceId } })
      expect(f.lastResult()?.isError).toBe(true)
      expect(f.captures).toEqual([])
      expect(await f.call(shell, { command: 'echo ordinary' })).toContain('ordinary')
    }
  })

  it('keeps desktop commands in the desktop scratch directory with a separate untracked change boundary', async () => {
    if (!currentPlatform.hostShellSupervision)
      return
    const f = await fixture({ transport: 'ssh' })
    f.services.delegation!.assertShellExecutionAllowed = () => {}
    f.extensions.updatePermissionSettings({ executionProfile: 'full_access', approvalPolicy: 'manual' })
    const command = currentPlatform.shell === 'powershell' ? 'Get-Content -Raw note.txt' : 'cat note.txt'
    expect(await f.call('lexora_desktop_shell', { command, timeout: 10 })).toContain('desktop copy')
    expect(f.captures).toMatchObject([{ cwd: f.root, scope: { kind: 'untracked' }, grants: [] }])
    expect(f.remote.get('note.txt')).toBe('Linux-only text')
    const script = `const r = await tools.lexora_desktop_shell({ command: ${JSON.stringify(command)} }); text({exit:r.exit_code, value:r.output.trim()})`
    expect(await f.call('codemode', { code: script })).toContain('"exit":0,"value":"desktop copy"')
    expect(f.approvals).toEqual([])
    f.extensions.updatePermissionSettings({ executionProfile: 'workspace_write', approvalPolicy: 'policy' })
    expect(await f.call('lexora_desktop_shell', { command })).toContain('desktop copy')
    expect(f.approvals).toMatchObject([{ toolName: 'lexora_desktop_shell', kind: 'shell', cwd: f.root, linuxTarget: undefined }])
  })

  it('offers workspace-only roles in settings, without making those tools callable in local sessions', async () => {
    const catalog = await readBuddyToolOptions(async () => [], cwd)
    const workspace = catalog.filter(tool => ['lexora_host_shell', 'lexora_desktop_read', 'lexora_desktop_shell', 'lexora_skill_read', 'lexora_workspace_preview', 'lexora_result_copy', 'lexora_reference_materialize'].includes(tool.name))
    expect(workspace).toHaveLength(currentPlatform.hostShellSupervision ? 7 : 6)
    const ids = workspace.map(tool => tool.id)
    const allowed = await fixture({ transport: 'ssh', tools: { mode: 'selected', ids } })
    const available = (name: string) => allowed.extensions.toolCapabilities.canUse([name], { model: allowed.model })
    expect(available('lexora_host_shell')).toBe(true)
    expect(available('lexora_desktop_shell')).toBe(currentPlatform.hostShellSupervision)
    expect(available('write')).toBe(false)
    const local = new SessionToolScope([], { mode: 'selected', ids })
    for (const option of workspace)
      expect(local.denial(option.name)).toBe('TOOL_OUTSIDE_ROLE_SCOPE')
    expect(() => new SessionToolScope([], { mode: 'selected', ids: [...ids, 'not-in-catalog'] })).toThrow('BUDDY_CAPABILITY_UNAVAILABLE')
    const f = await fixture({ transport: 'wsl', tools: { mode: 'selected', ids }, fileAccessLimit: 'read_only' })
    const found = (name: string) => f.extensions.toolCapabilities.canUse([name], { model: f.model })
    expect(found('lexora_desktop_read')).toBe(true)
    expect(found('lexora_result_read')).toBe(true)
    for (const name of ['read', 'lexora_skill_read', 'lexora_host_shell', 'lexora_desktop_shell', 'lexora_result_copy', 'lexora_reference_materialize', 'lexora_workspace_preview'])
      expect(found(name), name).toBe(false)
    const none = await fixture({ transport: 'ssh', tools: { mode: 'none' } })
    const names = [...workspace.map(tool => tool.name), 'lexora_result_read']
    for (const name of names)
      expect(none.extensions.toolCapabilities.canUse([name], { model: none.model }), name).toBe(false)
  })

  it('keeps interactive desktop capabilities and transfers out of background automation', async () => {
    const f = await fixture({ transport: 'ssh', background: true })
    expect(f.registered).toContain('lexora_result_read')
    expect(f.registered.join(' ')).not.toMatch(/lexora_(?:desktop_|skill_read|workspace_preview|result_copy|reference_materialize)/)
    expect(f.extensions.resourceRevisions).toContainEqual({ source: 'connector', id: 'mcp:scope', revision: 'http-only' })
  })

  it.each([
    ['SSH_CONNECTION_FAILED', 'WORKSPACE_CONNECTION_FAILED'],
    ['SSH_HOST_DISABLED', 'WORKSPACE_HOST_DISABLED'],
    ['SSH_IDENTITY_CHANGED', 'WORKSPACE_IDENTITY_CHANGED'],
    ['WSL_WORKSPACE_DIRECTORY_UNAVAILABLE', 'WORKSPACE_DIRECTORY_UNAVAILABLE'],
    ['WSL_RUNTIME_DAMAGED', 'WORKSPACE_RUNTIME_UNAVAILABLE'],
  ] as const)('reports %s rather than a missing grant at session preparation', async (failure, code) => {
    await expect(fixture({ transport: failure.startsWith('SSH') ? 'ssh' : 'wsl', failure })).rejects.toMatchObject({ code })
  })

  it('invalidates the session identity on directory revision or SSH identity changes without exposing target roots as desktop grants', async () => {
    const f = await fixture({ transport: 'ssh' })
    const first = await f.blueprint()
    expect(first.grants.map(grant => grant.canonicalRoot)).toEqual([f.root])
    const next = await f.blueprint({ revision: 3 })
    expect(next.grantRevision).not.toBe(first.grantRevision)
    const moved = await f.blueprint({ identity: 'b'.repeat(64) })
    expect(moved.resources.revision).not.toBe(first.resources.revision)
  })

  it.each(['all', 'archive', 'text'] as const)('enforces %s role selection in archive discovery and CodeMode on read-only Linux', async (mode) => {
    const archive = 'lexora_reference_archive'
    const tools = mode !== 'text' ? [archive] : ['lexora_reference_list', 'lexora_reference_read']
    const f = await fixture({ transport: 'ssh', tools: mode === 'all' ? { mode } : { mode: 'selected', ids: tools.map(name => JSON.stringify(['builtin', 'reference_snapshot', name])) } })
    f.extensions.updatePermissionSettings({ executionProfile: 'read_only', approvalPolicy: 'policy' })
    const discover = JSON.parse(await f.call('lexora_tool_search', { toolNames: [archive] }))
    expect(f.extensions.toolCapabilities.canUse([archive], { model: f.model })).toBe(mode !== 'text')
    const args = { sourceMessageId: 'user-message', referenceId: 'guide', operation: 'read', memberId: 'entry-0' }
    if (mode === 'text') {
      expect(discover.notFound).toEqual([archive])
      expect(await f.call('codemode', { code: 'text({archive:"lexora_reference_archive" in tools})' })).toContain('"archive":false')
    }
    else {
      expect(f.requests.at(-1)?.tools.map(tool => tool.name)).toContain(archive)
      expect(await f.call(archive, { ...args, operation: 'search', query: 'SNAPSHOT' })).toContain('SNAPSHOT_ONLY')
      expect(await f.call(archive, args)).toContain('SNAPSHOT_ONLY')
      expect(await f.call('codemode', { code: `text(await tools.lexora_reference_archive(${JSON.stringify(args)}))` })).toContain('SNAPSHOT_ONLY')
    }
    expect([...f.remote.keys()]).toEqual(['note.txt'])
  })

  it('applies a selected role to discovery and nested calls, without enabling local fallbacks', async () => {
    const f = await fixture({ transport: 'ssh', tools: { mode: 'selected', ids: [JSON.stringify(['builtin', 'core', 'read'])] } })
    expect(f.extensions.toolCapabilities.canUse(referenceTools, { model: f.model })).toBe(false)
    expect(JSON.parse(await f.call('lexora_tool_search', { toolNames: [...referenceTools, 'write'] })).notFound).toEqual([...referenceTools, 'write'])
    expect(await f.call('codemode', { code: 'text({read:"read" in tools,write:"write" in tools,web:"lexora_web_fetch" in tools,shell:"lexora_host_shell" in tools})' })).toContain('"read":true,"write":false,"web":false,"shell":false')
    expect(f.remote.get('note.txt')).toBe('Linux-only text')
  })

  it.each(['session', 'snapshot', 'archive', 'hidden'] as const)('projects %s with actual retrieval availability at request time', async (kind) => {
    const f = await fixture({ transport: 'ssh' })
    const attached = kind === 'archive' || kind === 'hidden'
    const records = [
      { id: 'zip', name: 'guide.zip', sizeBytes: 5807129, mimeType: 'application/zip' },
      { id: 'notes', name: 'notes.md', sizeBytes: 63897, mimeType: 'text/markdown' },
    ].map(record => ({ ...record, conversationId: 'task', messageId: 'with-ref', draftId: null, storedPath: join(f.root, record.name), createdAt: '2026-01-01' }))
    const reader = {
      get: (id: string) => records.find(item => item.id === id)!,
      inspect: async (record: { sizeBytes: number }) => ({ isFile: true, size: record.sizeBytes }),
      read: unexpected,
    }
    const materializer = new AttachmentInputMaterializer({ reader, projector: new InputMaterialProjector(reader), imageDirectory: unexpected, listForConversation: unexpected })
    const blueprint = await f.blueprint()
    const run = {
      id: 'run',
      status: 'running',
      conversationId: 'task',
      branchId: 'branch',
      purpose: 'chat',
      approvalPolicy: blueprint.approvalPolicy,
      executionProfile: blueprint.executionProfile,
      piSessionFile: null,
      provider: f.model.provider,
      model: f.model.id,
    }
    const settings: BuddySessionFactoryOptions = {
      agentDirectory: join(f.root, 'agent'),
      conversationsDirectory: join(f.root, 'conversations'),
      getRunPermissionCeiling: () => undefined,
      models: { resolveAvailable: async () => f.model, resolveSession: async () => ({ model: f.model, runtime: f.runtime }) },
      runs: { findById: () => run } as unknown as BuddySessionFactoryOptions['runs'],
      conversations: { findById: () => ({ ...run, id: 'task', spaceId: 'space', deletedAt: null }) } as unknown as BuddySessionFactoryOptions['conversations'],
      tree: { open: async () => ({ manager: SessionManager.create(f.root, join(f.root, 'conversations', 'task', 'session', 'branch')), begin: async () => {}, finish: () => {} }) } as unknown as BuddySessionFactoryOptions['tree'],
      services: {
        ...f.services,
        delegation: undefined,
        prepareForRun: async (_signal, scope) => { expect(scope).toBe('workspace') },
        resolveToolExposure: tool => tool.name.startsWith('lexora_reference_') || referenceTools.includes(tool.name)
          ? kind === 'archive' && tool.name === 'lexora_reference_archive' ? 'on_demand' : 'hidden'
          : undefined,
        getInputProjection: (_task, id) => id !== 'with-ref'
          ? null
          : {
              resourceSnapshots: attached ? records.map(record => ({ resourceId: `${record.id}-resource`, attachmentId: record.id })) : [],
              ...kind === 'session' ? { hasSessionReferences: true } : { materialProjection: { deferredResourceIds: attached ? ['notes-resource'] : [], deferredReferences: !attached } },
            },
        attachmentService: {
          getInputMetadata: ids => ids.map(reader.get),
          materializeDocumentInputs: unexpected,
          prepareInputImages: async () => new Map(),
          materializeInputResources: materializer.materializeInputResources.bind(materializer),
        },
      },
    }
    const context = { generation: 0, runId: run.id, signal: new AbortController().signal, provider: f.model.provider, model: f.model.id, contextWindow: null, maxTokens: null, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {}, onToolExecutionDenied: async () => {} }
    const { session } = await new BuddySessionFactory(settings).create({ blueprint, piSessionFile: null, runId: run.id, signal: context.signal })
    cleanups.push(() => session.shutdown('quit'))
    const send = async (messageId: string) => {
      const release = await session.activateTurn(context)
      try {
        await session.prompt('Inspect the new input', { inputReference: createBuddyInputReference({ prompt: 'Inspect the new input', messageId, images: [], attachmentIds: attached && messageId === 'with-ref' ? ['zip', 'notes'] : [] }) })
        return session.getInputContext?.().messages.at(-1)
      }
      finally { await release() }
    }
    if (attached) {
      expect(await send('with-ref')).toMatchObject({ stopReason: 'stop' })
      expect(await send('plain')).toMatchObject({ stopReason: 'stop' })
      expect(f.requests).toHaveLength(2)
      for (const request of f.requests) {
        expect(request.content).toContain('guide.zip')
        expect(request.content).toContain('notes-resource')
        expect(request.content).toContain('file_only')
        expect(request.content).not.toContain(f.root)
        expect(request.prompt).not.toContain('lexora_reference_read')
        expect(request.content).not.toContain('lexora_reference_read')
        expect(request.content.includes('lexora_reference_archive')).toBe(kind === 'archive')
      }
      return
    }
    expect(await send('with-ref')).toMatchObject({ stopReason: 'error', errorMessage: 'MODEL_INPUT_UNSUPPORTED' })
    expect(f.requests).toHaveLength(0)
    if (kind === 'session') {
      expect(await send('plain')).toMatchObject({ stopReason: 'stop' })
      expect(f.requests).toHaveLength(1)
    }
  })

  it('requires a complete retrieval pair for each deferred input, including when replaying with another role or model', () => {
    const tools = { mode: 'selected' as const, ids: referenceTools.map(name => JSON.stringify(['builtin', name.startsWith('lexora_session_') ? 'session_reference' : 'reference_snapshot', name])) }
    const sessions = [{ id: 'other', title: 'other' }]
    const projection = { deferredReferences: true, deferredResourceIds: ['text-file'] }
    expect(() => assertInputReferencesReadable(tools, true, sessions, projection)).not.toThrow()
    for (const unavailable of tools.ids) {
      const restricted = { ...tools, ids: tools.ids.filter(id => id !== unavailable) }
      expect(() => assertInputReferencesReadable(restricted, true, sessions, projection)).toThrow(expect.objectContaining({ code: 'MODEL_INPUT_UNSUPPORTED' }))
    }
    expect(() => assertInputReferencesReadable(tools, false, sessions)).toThrow(expect.objectContaining({ code: 'MODEL_INPUT_UNSUPPORTED' }))
    expect(() => assertInputReferencesReadable(tools, false, [])).not.toThrow()
    expect(() => assertInputReferencesReadable({ mode: 'none' }, false, [], { ...projection, deferredReferences: false })).not.toThrow()
  })

  it('rejects a restored target without a directory', async () => {
    await expect(fixture({ transport: 'ssh', unbound: true })).rejects.toMatchObject({ code: 'DIRECTORY_NOT_AUTHORIZED' })
  })

  it.each([true, false])('intersects selected tools with target capabilities, including an empty intersection (read=%s)', async (read) => {
    const ids = [JSON.stringify(['builtin', 'core', 'bash'])]
    if (read)
      ids.push(JSON.stringify(['builtin', 'core', 'read']), JSON.stringify(['builtin', 'browser', 'lexora_browser_task_tabs']))
    const f = await fixture({ transport: 'wsl', tools: { mode: 'selected', ids } })
    const unavailable = ['bash', 'write', 'lexora_host_shell', f.mcpName]
    const selected = ['read', 'lexora_browser_task_tabs']
    const result = JSON.parse(await f.call('lexora_tool_search', { toolNames: [...unavailable, 'lexora_browser_task_tabs'] }))
    expect(result.notFound).toEqual(read ? unavailable : [...unavailable, 'lexora_browser_task_tabs'])
    expect(f.requests.at(-1)?.tools.map(tool => tool.name).filter(name => selected.includes(name)).sort()).toEqual(read ? selected.sort() : [])
    expect(await f.call('codemode', { code: 'text({read:"read" in tools,write:"write" in tools,shell:"lexora_host_shell" in tools})' })).toContain(`"read":${read},"write":false,"shell":false`)
  })
})

async function fixture(options: {
  transport: 'ssh' | 'wsl'
  stdio?: boolean
  mcpImage?: string
  unbound?: boolean
  tools?: BuddySettings['tools']
  background?: boolean
  failure?: string
  fileAccessLimit?: 'read_only'
  desktop?: DesktopReference
  writeLinuxStream?: SpaceFileService['writeLinuxStream']
  writeLinuxBytes?: SpaceFileService['writeLinuxBytes']
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'linux-product-session-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'note.txt'), 'desktop copy')
  const remote = new Map([['note.txt', 'Linux-only text']])
  const space = {
    id: 'space',
    revokedAt: null,
    additionalDirectories: [],
    ...options.transport === 'ssh' ? { ssh } : { wsl },
    primaryDirectory: options.unbound ? null : { id: 'directory', revision: 2, canonicalRoot: cwd, root: cwd },
  } as unknown as SpaceRecord
  const files = {
    writeLinuxBytes: options.writeLinuxBytes,
    writeLinuxStream: options.writeLinuxStream,
    checkLinuxDirectory: async ({ path }: { path: string }) => {
      expect(path).toBe('')
      if (options.failure)
        throw new Error(options.failure)
    },
    locate: async ({ path }: { path: string }) => {
      if ((options.writeLinuxBytes || options.writeLinuxStream) && path && !remote.has(path))
        throw new Error('FILE_NOT_FOUND')
      if (options.failure)
        throw new Error(options.failure)
      return { path: posix.join(cwd, path), kind: path ? 'file' : 'directory', shellPath: null }
    },
    linuxProjectResources: async () => ({
      read: async (paths: string[]) => paths.map(path => path === 'AGENTS.md'
        ? { bytes: Buffer.from('Project instructions from Linux'), version: 'project' }
        : 'missing'),
    }),
    readLinuxBytes: async ({ path }: { path: string }) => Buffer.from(remote.get(path)!),
    openLinuxFile: async ({ path }: { path: string }) => {
      const bytes = Buffer.from(remote.get(path)!)
      return { path, identity: 'note', size: bytes.length, read: async (start: number, length: number) => bytes.subarray(start, start + length) }
    },
    writeLinuxText: async ({ path }: { path: string }, value: string) => remote.set(path, value),
  } as unknown as SpaceFileService
  const createBlueprint = ({ revision = 2, identity = ssh.identity } = {}) => new BuddySessionBlueprintService({
    files,
    spaces: { findById: () => ({
      ...space,
      ...space.ssh ? { ssh: { ...space.ssh, identity } } : {},
      primaryDirectory: space.primaryDirectory ? { ...space.primaryDirectory, revision } : null,
    }) },
    skills: { loadForSpace: async () => ({ diagnostics: [], paths: [], readRoots: [], references: [], revision: 'empty', skills: [] }), materializeForSpace: async () => [] },
    conversationGrants: { listActive: unexpected },
    paths: { spaceWorkspace: () => root, conversationWorkspace: unexpected, draftAttachments: unexpected },
  }).createForConversation({ spaceId: space.id, conversationId: 'task', branchId: 'branch', sessionMode: options.background ? 'automation_background' : 'interactive', approvalPolicy: 'policy', executionProfile: 'workspace_write' })
  const blueprint = await createBlueprint()
  const outputs: string[] = []
  const captures: Parameters<BuddySessionExtensionServices['changeCaptureService']['beginInvocation']>[0][] = []
  const archiveBytes = Buffer.from(zipSync({ 'inside.md': strToU8('SNAPSHOT_ONLY') }))
  const scope = { conversationId: 'task', branchId: 'branch', throughSequence: 1 }
  const message = { role: 'assistant', id: 'referenced-message', content: 'Referenced task answer' }
  let sessionResults: SessionToolResults | undefined
  const mcp = createMcpTools({
    serverId: 'fixture',
    serverName: 'Test',
    namespace: 'test',
    generation: 1,
    workspaceTransport: options.stdio ? 'stdio' : 'streamable-http',
    stdioCwd: options.stdio ? root : undefined,
    tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
    sessionResultWriter: () => sessionResults?.writer() ?? null,
    callTool: async () => options.mcpImage
      ? { content: [{ type: 'image', mimeType: 'image/png', data: options.mcpImage }], structuredContent: { label: 'remote-business-value' } }
      : { content: [{ type: 'text', text: 'service-only' }] },
  })
  const product = {
    conversations: {
      findById: (id: string) => ({ id, title: id, activeBranchId: 'branch', deletedAt: null }),
      listResourceMessages: () => [],
      findMessageWindow: () => ({ message, before: [], after: [] }),
      listMessagePage: () => ({ items: [message], nextBeforeMessageId: null }),
    },
    executions: { find: () => ({ run: { id: 'run', ...scope, executionKind: 'root', status: 'running' } }) },
    publications: { listPublications: () => [], findMessageAuthor: () => null, listPublishedArtifactIds: () => [] },
    references: {
      findRunScope: () => scope,
      readGraph: () => null,
      saveGraph: () => {},
      headSequence: () => 1,
      exclusions: () => [],
      referenceIds: () => ['other'],
      listModelFailures: () => new Map(),
      listReferences: (input: typeof scope) => ({ items: input.conversationId === 'task' ? [{ messageId: 'user-message', references: [{ id: 'other', title: 'other' }] }] : [], truncated: false }),
    },
    referenceSnapshots: {
      activeScope: () => scope,
      snapshots: () => ({ total: 1, items: [{ sourceMessageId: 'user-message', kind: 'message', quote: { id: 'quote-id', text: `${'x'.repeat(3000)}snapshot-tail`, source: {} } }] }),
      attachmentSnapshots: (_scope: unknown, input: { referenceId?: string }) => {
        if (!options.desktop)
          return { total: 1, items: [{ sourceMessageId: 'user-message', referenceId: 'guide', attachmentId: 'zip' }] }
        if (input.referenceId && input.referenceId !== 'original')
          return { total: 0, items: [] }
        return { total: 1, items: [{ sourceMessageId: 'user-message', referenceId: 'original', desktop: options.desktop }] }
      },
    },
    webService: {
      fetch: async ({ url, pages }: { url: string, pages: WebContentPages }) => {
        const content = 'x'.repeat(24 * 1024)
        const receipt = pages.writer()(url, `${content}web-tail`, content.length, 'local', false)
        return { ok: true, url, provider: 'local', ...receipt, outputTruncated: true, content, contentPath: join(root, 'cache.txt') }
      },
    },
    artifactService: {
      resolveConversationArtifactLocations: () => [],
      presentOutputs: unexpected,
      presentLinuxOutputs: async ({ paths, workspace }: Parameters<BuddyCapabilityServices['artifactService']['presentLinuxOutputs']>[0]) => {
        outputs.push((await workspace.bytes(paths[0]!, 1024)).toString())
        return [{ id: 'published-file', kind: 'file', mimeType: 'text/plain' }]
      },
    },
    imageGenerationGateway: { supports: () => false },
    attachmentService: {
      listForMessages: () => [],
      listForConversation: () => [],
      getInputMetadata: () => [{ id: 'zip', name: 'guide.zip', mimeType: 'application/zip', sizeBytes: archiveBytes.length, storedPath: join(root, 'private') }],
      readSnapshotBytes: async () => archiveBytes,
      prepareSnapshotDelivery: async () => ({ sha256: 'c'.repeat(64), read: async () => archiveBytes }),
    },
    connectorService: {
      getTools: (_signal: AbortSignal, writer: unknown, scope: string, results?: SessionToolResults) => {
        sessionResults = results
        if (scope !== (options.background ? 'http-only' : 'workspace') || writer !== undefined)
          return unexpected()
        return { ...mcp, disclosure: [mcp.disclosure], available: () => true, resourceRevisions: [{ source: 'connector', id: 'mcp:scope', revision: scope }] }
      },
    },
    pluginCapabilities: async () => [],
  } as unknown as BuddyCapabilityServices
  const approvals: unknown[] = []
  const services: BuddySessionExtensionServices = {
    codemodeWorkers: new CodemodeWorkerPool(),
    imageReading: { allowsNativeInput: async () => true, read: async ({ images }) => ({ kind: 'native', images }) },
    mutations: new MutationCoordinator(),
    createCapabilities: createBuddyCapabilityFactory(currentPlatform, product),
    desktopReferences: { references: product.referenceSnapshots, executions: product.executions, attachments: product.attachmentService },
    approvalService: { request: async (request) => {
      approvals.push(request)
      return { approvalId: 'approval', decision: 'approved_once' }
    } },
    attachmentService: {} as BuddySessionExtensionServices['attachmentService'],
    fileResources: {} as BuddySessionExtensionServices['fileResources'],
    changeCaptureService: {
      beginInvocation: async (input) => {
        captures.push(input)
        return { invocationId: input.invocationId, runId: input.runId }
      },
      finishInvocation: async () => ({ complete: true }),
      markPartial: unexpected,
    },
    directoryGrants: { grant: unexpected, currentGrantIds: unexpected },
    questions: { ask: unexpected, wait: unexpected },
    delegation: { execute: unexpected, pending: unexpected, assertShellExecutionAllowed: unexpected },
    shells: { snapshot: unexpected },
  }
  cleanups.push(async () => {
    services.codemodeWorkers.dispose()
    await services.mutations.dispose()
  })
  const signal = new AbortController().signal
  const imageStore = options.mcpImage ? new ImageBlobStore(join(root, 'images')) : undefined
  const extensions = await createBuddySessionExtensions({ ...blueprint, services, imageStore, signal, spaceId: space.id, toolScope: options.tools, fileAccessLimit: options.fileAccessLimit })
  cleanups.push(extensions.dispose)
  extensions.setCodemodeMode('on')
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false })
  const model = runtime.getModels().find(model => model.provider === 'anthropic')!
  await runtime.setRuntimeApiKey(model.provider, 'offline-fixture')
  const created = await createIsolatedBuddySession({ ...blueprint, cwd: root, agentDir: join(root, 'agent'), conversationsDirectory: join(root, 'conversations'), model, modelRuntime: runtime, getPermissionSettings: extensions.getPermissionSettings, inProcessExtensions: extensions.inProcessExtensions })
  cleanups.push(() => created.shutdown('quit'))
  extensions.runContext.current = { runId: 'run', branchId: 'branch', signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }
  const requests: { prompt: string, tools: ReturnType<typeof getCurrentTools>, content: string, images: ImageContent[] }[] = []
  let next: ToolCall | undefined
  vi.spyOn(runtime, 'streamSimple').mockImplementation((target, context) => {
    const images = context.messages.flatMap(message => message.role === 'toolResult' ? message.content.filter(block => block.type === 'image') : [])
    requests.push({ content: JSON.stringify(context.messages.filter(item => item.role === 'user')), prompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages), images })
    const call = next
    next = undefined
    const message: AssistantMessage = {
      role: 'assistant',
      api: target.api,
      model: target.id,
      provider: target.provider,
      timestamp: Date.now(),
      stopReason: call ? 'toolUse' : 'stop',
      content: call ? [call] : [{ type: 'text', text: 'Done' }],
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => stream.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }))
    return stream
  })
  const lastResult = () => created.session.messages.filter(message => message.role === 'toolResult').at(-1)
  return {
    blueprint: createBlueprint,
    mcpName: mcp.tools[0]!.name,
    runtime,
    services,
    outputs,
    approvals,
    captures,
    registered: created.session.getAllTools().map(tool => tool.name),
    requests,
    extensions,
    model,
    root,
    remote,
    lastResult,
    async call(name: string, args: ToolCall['arguments']) {
      next = { type: 'toolCall', id: `call-${requests.length}`, name, arguments: args }
      await created.session.prompt('Run the operation')
      return lastResult()?.content.filter(block => block.type === 'text').map(block => block.text).join('\n') ?? ''
    },
  }
}

function unexpected(): never {
  throw new Error('Unexpected host operation')
}
