import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { createWindowsSandboxEnvironment } from '../sandboxEnvironment'
import { createBuddyServiceEnvironment } from '../serviceEnvironment'
import { buildShellInvocation } from '../shellPrograms'
import { runSupervisedShellProcess } from '../supervisedShellProcess'

const exec = promisify(execFile)
const enabled = process.platform === 'win32' && process.arch === 'x64' && process.env.BUDDY_TEST_WINDOWS_MSBUILD === '1'
const project = `<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <ItemGroup Label="ProjectConfigurations"><ProjectConfiguration Include="Debug|x64"><Configuration>Debug</Configuration><Platform>x64</Platform></ProjectConfiguration></ItemGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.Default.props" />
  <PropertyGroup Label="Configuration"><ConfigurationType>StaticLibrary</ConfigurationType><PlatformToolset>v143</PlatformToolset></PropertyGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.props" />
  <PropertyGroup><IntDir>obj\\</IntDir><OutDir>out\\</OutDir></PropertyGroup>
  <ItemGroup><ClCompile Include="a.cpp" /><ClCompile Include="b.cpp" /></ItemGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.targets" />
  <Target Name="ReportHost" BeforeTargets="ClCompile"><Message Importance="high" Text="FixtureToolHost=$(PreferredToolArchitecture)" /></Target>
</Project>`

// Opt in on a native x64 Windows host: BUDDY_TEST_WINDOWS_MSBUILD=1, then run
// vitest run --project platform platform/process/__tests__/windowsMsbuildIncremental.spec.ts.
it.skipIf(!enabled)('keeps real MSVC objects incremental across service and sandbox environment changes', { timeout: 390_000 }, async ({ skip }) => {
  // Only ordinary build inputs, never CI credentials, proxies, CL or MSBuild overrides.
  const names = ['SystemRoot', 'SystemDrive', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432']
  const host: NodeJS.ProcessEnv = Object.fromEntries(names.flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []))
  const pf86 = host['ProgramFiles(x86)']
  expect(pf86, 'Run opt-in test from a native Windows parent environment').toBeTruthy()
  const vswhere = join(pf86!, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const unavailable = (reason: string) => {
    if (process.env.CI)
      throw new Error(reason)
    return skip(reason)
  }
  if (!existsSync(vswhere))
    return unavailable('vswhere / VS 2022 not installed')
  const { stdout } = await exec(vswhere, ['-latest', '-products', '*', '-version', '[17.0,18.0)', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', 'Microsoft.Component.MSBuild', '-property', 'installationPath', '-utf8'], { env: host, windowsHide: true, timeout: 10_000 })
  if (!stdout.trim())
    return unavailable('VS 2022 C++ x86/x64 build tools not installed')
  expect(host.PROCESSOR_ARCHITECTURE, 'Run opt-in test from a native x64 Windows parent environment').toBe('AMD64')
  const msbuild = join(stdout.trim(), 'MSBuild', 'Current', 'Bin', 'amd64', 'MSBuild.exe')
  const args = ['fixture.vcxproj', '/nologo', '/nr:false', '/m:1', '/v:normal', '/p:Platform=x64', '/p:Configuration=Debug']
  const root = await mkdtemp(join(tmpdir(), 'lexora-msbuild-'))
  try {
    await mkdir(join(root, 'tmp'))
    await writeFile(join(root, 'fixture.vcxproj'), project)
    for (const name of ['a', 'b'])
      await writeFile(join(root, `${name}.cpp`), `int ${name}() { return 42; }\n`)
    const shell = join(host.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const service = createBuddyServiceEnvironment(host, root)
    const sandbox = createWindowsSandboxEnvironment(service, { shell, systemRoot: host.SystemRoot!, privateRoot: root, path: [dirname(shell), join(host.SystemRoot!, 'System32')].join(';') })
    const supervisor = process.env.BUDDY_TEST_PROCESS_CONTROL ?? process.env.LEXORA_BUDDY_PROCESS_CONTROL
    if (process.env.BUDDY_TEST_PROCESS_CONTROL)
      expect(existsSync(process.env.BUDDY_TEST_PROCESS_CONTROL), 'Explicit native supervisor is missing').toBe(true)
    async function build(env: NodeJS.ProcessEnv, supervise = false) {
      let log: string
      if (supervise && supervisor && existsSync(supervisor)) {
        const chunks: Buffer[] = []
        const command = `& '${msbuild.replaceAll(/'/g, '$&$&')}' ${args.join(' ')}; exit $LASTEXITCODE`
        const result = await runSupervisedShellProcess({ ...buildShellInvocation({ dialect: 'powershell', executable: shell }, command), cwd: root, environment: env }, {
          executable: supervisor,
          timeout: 45,
          receiptDirectory: join(root, 'receipts'),
          onData: data => chunks.push(data),
          onSettlement() {},
        })
        log = Buffer.concat(chunks).toString()
        expect(result.exitCode, 'Supervised MSBuild failed').toBe(0)
      }
      else {
        log = (await exec(msbuild, args, { cwd: root, env, windowsHide: true, timeout: 45_000 })).stdout
      }
      // Normal verbosity prints the actual CL command. The clean build calibrates this detector.
      return { cl: log.match(/^.*\bcl\.exe"?\s+\/c\b.*$/gim) ?? [], toolHost: /FixtureToolHost=(\w+)/.exec(log)?.[1] }
    }
    async function objects() {
      return Promise.all(['a', 'b'].map(async (name) => {
        const path = join(root, 'obj', `${name}.obj`)
        return { mtime: (await stat(path, { bigint: true })).mtimeNs, hash: createHash('sha256').update(await readFile(path)).digest('hex') }
      }))
    }
    const baseline = await build(host)
    expect(baseline.cl.length).toBeGreaterThan(0)
    expect(baseline.toolHost).toBe('x64')
    const initial = await objects()
    // Full-access shell under native supervision when available. For the sandbox
    // we exercise the production environment block, not an LPAC token or ACLs.
    for (const [label, env] of [['service', service], ['host after service', host], ['sandbox environment', sandbox], ['host after sandbox', host]] as const) {
      expect(await build(env, label === 'service'), label).toEqual({ cl: [], toolHost: baseline.toolHost })
      expect(await objects(), label).toEqual(initial)
    }
    const now = new Date()
    await utimes(join(root, 'a.cpp'), now, now)
    const touched = await build(sandbox)
    expect(touched.cl.join('\n')).toMatch(/\ba\.cpp\b/i)
    expect(touched.cl.join('\n')).not.toMatch(/\bb\.cpp\b/i)
    const [a, b] = await objects()
    expect(a!.mtime).toBeGreaterThan(initial[0]!.mtime)
    expect(b).toEqual(initial[1])
    // Evaluate tool selection with the original omission; no x86 compiler is needed.
    const old = { ...service }
    delete old.PROCESSOR_ARCHITECTURE
    delete old.PROCESSOR_ARCHITEW6432
    const control = await exec(msbuild, [...args, '/t:ReportHost'], { cwd: root, env: old, windowsHide: true, timeout: 15_000 })
    expect(control.stdout).toContain('FixtureToolHost=x86')
  }
  finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
