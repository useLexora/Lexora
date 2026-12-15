import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { z } from 'zod'

const execute = promisify(execFile)

function windowsEnvironment(): NodeJS.ProcessEnv {
  const { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP } = process.env
  return { SystemRoot, SystemDrive, USERPROFILE, LOCALAPPDATA, TEMP, TMP, WSL_UTF8: '1' }
}
const registrationSchema = z.object({ id: z.uuid(), name: z.string().min(1).max(256) })
export type Distribution = z.infer<typeof registrationSchema>

const readRegistrations = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'
$distros = @(if (Test-Path -LiteralPath $key) {
  Get-ChildItem -LiteralPath $key | ForEach-Object {
    $id = [Guid]::Empty
    if ($_.GetValue('Version') -eq 2 -and [Guid]::TryParse($_.PSChildName, [ref]$id)) {
      @{ id = $id.ToString(); name = $_.GetValue('DistributionName') }
    }
  }
})
$defaultId = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).GetValue('DefaultDistribution') }
$ordered = @($distros | Sort-Object @{Expression={ if ('{' + $_.id + '}' -eq $defaultId) { 0 } else { 1 } }}, @{Expression={$_.name}})
ConvertTo-Json -InputObject $ordered -Compress
`

function systemBinary(name: string) {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !win32.isAbsolute(process.env.SystemRoot))
    throw new Error('WSL_REQUIRES_WINDOWS')
  return win32.join(process.env.SystemRoot, 'System32', name)
}

export async function listWslDistributions(signal?: AbortSignal): Promise<Distribution[]> {
  const { stdout } = await execute(systemBinary('WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', readRegistrations], { env: windowsEnvironment(), windowsHide: true, timeout: 10_000, maxBuffer: 256 * 1024, signal })
  return registrationSchema.array().parse(JSON.parse(stdout)).filter(({ name }) => !/^docker-desktop(?:-data)?$/i.test(name))
}

export async function resolveDistribution(id: string, signal?: AbortSignal) {
  const registrationId = z.uuid().parse(id).toLowerCase()
  const distribution = (await listWslDistributions(signal)).find(item => item.id === registrationId)
  if (!distribution)
    throw new Error('WSL_DISTRIBUTION_UNAVAILABLE')
  return distribution
}

export function wslCommand(distribution: Distribution, bootstrap: string, args: string[]) {
  return {
    binary: systemBinary('wsl.exe'),
    args: ['--distribution-id', `{${distribution.id}}`, '--cd', '/', '--exec', '/bin/sh', '-c', bootstrap, 'lexora-workspace-runtime', ...args],
    env: windowsEnvironment(),
  }
}
