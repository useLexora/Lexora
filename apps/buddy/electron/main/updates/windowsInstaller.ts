import type { DesktopUpdatePackage } from './DesktopUpdatePackage'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import process from 'node:process'
import { z } from 'zod'
import { runNativeCommand } from '../../../platform/native/nativeCommand'
import { createChildProcessEnvironment } from '../../../platform/process/childProcessEnvironment'
import { validateWindowsFilePath } from '../../../platform/windows/filePath'
import { receiptName } from './updateInstallation'
import supervisor from './windowsUpdate.ps1?raw'

// WMI keeps the supervisor outside the Core's kill-on-close job. Its command
// line contains only fixed code; paths and the filtered environment use stdin/WMI.
const launchScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$name = 'Local\Lexora.Buddy.Update.' + [guid]::NewGuid().ToString('N')
$ready = [Threading.EventWaitHandle]::new($false, 'AutoReset', $name + '.ready')
$commit = [Threading.EventWaitHandle]::new($false, 'AutoReset', $name + '.commit')
$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
$startup.EnvironmentVariables = [string[]]@(
  $request.environment.psobject.Properties | ForEach-Object { $_.Name + '=' + [string]$_.Value }
  'LEXORA_UPDATE_HANDOFF=' + ($request.handoff | ConvertTo-Json -Compress)
  'LEXORA_UPDATE_EVENT=' + $name
)
$startup.ShowWindow = 0
$startup.WinstationDesktop = 'WinSta0\Default'
$current = [Diagnostics.Process]::GetCurrentProcess()
$command = '"' + $current.MainModule.FileName + '" -NoProfile -NonInteractive -EncodedCommand ' + $request.script
$result = ([wmiclass]'Win32_Process').Create($command, $env:SystemRoot, $startup)
if ($result.ReturnValue -ne 0) { throw 'UPDATE_INSTALL_UNAVAILABLE' }
$created = Get-WmiObject Win32_Process -Filter ('ProcessId = ' + $result.ProcessId)
if (!$created -or $created.SessionId -ne $current.SessionId -or $created.GetOwnerSid().Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or $created.ExecutablePath -ne $current.MainModule.FileName) {
  throw 'UPDATE_INSTALL_SESSION_CHANGED'
}
if (!$ready.WaitOne(20000) -or !$commit.Set()) { throw 'UPDATE_INSTALL_UNAVAILABLE' }
@{ pid = [int]$result.ProcessId } | ConvertTo-Json -Compress
`

export async function launchWindowsUpdateInstaller(path: string, update: DesktopUpdatePackage, directory: string, corePid: number | null): Promise<void> {
  if (!process.env.SystemRoot)
    throw new Error('UPDATE_INSTALL_UNAVAILABLE')
  const handoff = {
    installer: validateWindowsFilePath(path),
    sha256: update.sha256,
    version: update.version,
    receipt: validateWindowsFilePath(join(directory, receiptName)),
    desktop: validateWindowsFilePath(process.execPath),
    hostPid: process.pid,
    core: validateWindowsFilePath(join(process.resourcesPath, 'lexora-runtime', 'node.exe')),
    corePid,
  }
  const environment = createChildProcessEnvironment({ source: process.env, additions: { LEXORA_HOME: process.env.LEXORA_HOME, LEXORA_BUDDY_PROFILE: process.env.LEXORA_BUDDY_PROFILE } })
  const request = { handoff, environment, script: Buffer.from(supervisor, 'utf16le').toString('base64') }
  const result = await runNativeCommand(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', launchScript], request, { env: environment, timeoutMs: 30000, maxBytes: 16384 })
  try {
    if (result.code === 0 && z.object({ pid: z.number().int().positive() }).strict().safeParse(JSON.parse(result.stdout.toString('utf8'))).success)
      return
  }
  catch {}
  throw new Error('UPDATE_INSTALL_UNAVAILABLE')
}
