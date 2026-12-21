import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { describe, expect, it, vi } from 'vitest'
import { createBuddyServiceEnvironment } from '../../../../platform/process/serviceEnvironment'
import { captureHostShellDirectories } from '../../../../platform/process/windowsHostShellDirectories'
import { McpClientSession } from '../../connectors/mcp/McpClientSession'
import { SandboxDirectoryPermissions } from '../SandboxDirectoryPermissions'
import { createShellCapability } from '../shellCapability'
import { resolveShellExecution } from '../shellExecution'

const names = ['WINDIR', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA']
const baseNames = ['SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERNAME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROCESSOR_ARCHITECTURE']
const server = fileURLToPath(new URL('./fixtures/windowsHostShellMcpServer.ts', import.meta.url))

function parentValues(keys: string[]) {
  return Object.fromEntries(keys.map(name => [name, process.env[name]]))
}

async function inCore<T>(root: string, parent: NodeJS.ProcessEnv, run: () => Promise<T>, supervisor?: string) {
  const core = createBuddyServiceEnvironment(parent, root)
  if (supervisor)
    core.LEXORA_BUDDY_PROCESS_CONTROL = supervisor
  try {
    // Keep the SDK's ambient defaults and the supervised command in the same Core environment.
    for (const name of new Set([...Object.keys(process.env).map(key => key.toUpperCase()), ...Object.keys(core)])) {
      if (process.env[name] !== core[name])
        vi.stubEnv(name, core[name])
    }
    captureHostShellDirectories()
    return await run()
  }
  finally {
    vi.unstubAllEnvs()
  }
}

async function readMcpSnapshot() {
  const session = new McpClientSession({
    config: { id: 'directory-probe', name: 'Directory probe', transport: 'stdio', command: process.execPath, args: [server], cwd: null, enabled: true, credentialRef: null },
    credential: null,
  })
  try {
    const result = await session.callTool('directory_snapshot', {})
    const item = result.content[0]
    if (item?.type !== 'text')
      throw new Error('Missing MCP directory snapshot')
    return JSON.parse(item.text) as { hasCarrier: boolean, hasControl: boolean, digest: string }
  }
  finally { await session.close() }
}

describe.skipIf(process.platform !== 'win32' || process.env.BUDDY_TEST_WINDOWS_HOST_SHELL !== '1')('native Windows host-only directory handoff', () => {
  it('lets the supervised full-access PowerShell find and execute vswhere through its own ProgramFiles(x86)', { timeout: 60_000 }, async () => {
    const root = await createTemporaryDirectory('buddy-host-directories-')
    const supervisor = process.env.BUDDY_TEST_PROCESS_CONTROL ?? process.env.LEXORA_BUDDY_PROCESS_CONTROL
    expect(Boolean(supervisor), 'Native process supervisor required').toBe(true)
    const parent = parentValues([...baseNames, ...names])
    const result = await inCore(root, parent, async () => {
      const tools = new Map<string, ToolDefinition>()
      const signal = AbortSignal.timeout(45_000)
      const capability = createShellCapability({
        cwd: root,
        receiptDirectory: join(root, 'receipts'),
        execution: resolveShellExecution('full_access'),
        getGrants: () => [],
        getRunContext: () => ({ runId: 'directory-probe', signal, flushProjectedEvents: async () => {}, onToolExecutionAuthorized: async () => {} }),
        authorization: { authorize: async () => { throw new Error('Unexpected authorization') } },
        directoryPermissions: new SandboxDirectoryPermissions(),
        sandbox: undefined,
      })
      await capability.extension.factory({ registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool) } as never)
      const command = [
        '$ErrorActionPreference = "Stop"',
        '$ProgressPreference = "SilentlyContinue"',
        '$programs = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")',
        'if (-not $programs) { exit 21 }',
        '$vswhere = Join-Path $programs "Microsoft Visual Studio\\Installer\\vswhere.exe"',
        'if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) { exit 22 }',
        '$null = & $vswhere -?',
        'if ($LASTEXITCODE -ne 0) { exit 23 }',
        '$hash = [Security.Cryptography.SHA256]::Create()',
        `foreach ($key in @(${names.map(name => `'${name}'`).join(', ')})) {`,
        '  $value = [Environment]::GetEnvironmentVariable($key)',
        '  [Convert]::ToBase64String($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$value)))',
        '}',
      ].join('\n')
      return tools.get('powershell')!.execute('find-vswhere', { command, timeout: 30 }, signal, undefined, {} as never)
    }, supervisor)
    const output = result.structuredContent as { exit_code: number, output: string }
    expect(output.exit_code, '21: ProgramFiles(x86) missing; 22: vswhere not installed; 23: vswhere failed').toBe(0)
    expect(output.output.trim().split(/\r?\n/)).toEqual(names.map(name => createHash('sha256').update(parent[name] ?? '').digest('base64')))
  })

  it('keeps an unconfigured real stdio MCP child identical to the no-carrier baseline under the same SDK', { timeout: 60_000 }, async () => {
    const root = await createTemporaryDirectory('buddy-mcp-directories-')
    const base = { ...parentValues(baseNames), PROGRAMFILES: 'C:\\MCP baseline control' }
    const baseline = await inCore(root, base, readMcpSnapshot)
    expect(baseline).toMatchObject({ hasControl: true, hasCarrier: false, digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const parent = { ...base, ...Object.fromEntries(names.map((name, index) => [name, `D:\\host-only ${index}`])) }
    expect(await inCore(root, parent, readMcpSnapshot)).toEqual(baseline)
  })
})
