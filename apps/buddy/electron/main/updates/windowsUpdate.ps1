$ErrorActionPreference = 'Stop'
$request = $env:LEXORA_UPDATE_HANDOFF | ConvertFrom-Json
$name = $env:LEXORA_UPDATE_EVENT
$env:LEXORA_UPDATE_HANDOFF = $null
$env:LEXORA_UPDATE_EVENT = $null
$ready = [Threading.EventWaitHandle]::OpenExisting($name + '.ready')
$commit = [Threading.EventWaitHandle]::OpenExisting($name + '.commit')
$verified = [Threading.EventWaitHandle]::new($false, 'ManualReset', $name + '.verified')

function Open-UpdateProcess([int]$ProcessId, [string]$Executable) {
  $process = [Diagnostics.Process]::GetProcessById($ProcessId)
  # Pin this process instance before signaling readiness. Never look the PID up again.
  $null = $process.Handle
  if ($process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or $process.MainModule.FileName -ne $Executable) {
    throw 'UPDATE_PROCESS_CHANGED'
  }
  return $process
}

function Start-UpdateProcess([string]$Executable, [string]$Arguments) {
  $start = [Diagnostics.ProcessStartInfo]::new($Executable, $Arguments)
  $start.WorkingDirectory = $env:SystemRoot
  $start.UseShellExecute = $false
  if ($Executable -eq $request.installer) {
    $start.EnvironmentVariables['LEXORA_BUDDY_SUPERVISED_UPDATE'] = $name + '.verified'
  }
  return [Diagnostics.Process]::Start($start)
}

function Save-UpdateReceipt($Receipt, [string]$Previous) {
  $destination = $request.receipt
  $temporary = $destination + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  try {
    $json = $Receipt | ConvertTo-Json -Compress
    $file = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes($json)
      $file.Write($bytes, 0, $bytes.Length)
      $file.Flush($true)
    } finally { $file.Dispose() }
    if ($Previous -and [IO.File]::ReadAllText($destination) -cne $Previous) { return }
    if ([IO.File]::Exists($destination)) {
      # Windows PowerShell 5.1 coerces a plain $null backup path to an empty string.
      [IO.File]::Replace($temporary, $destination, [System.Management.Automation.Language.NullString]::Value)
    } else {
      [IO.File]::Move($temporary, $destination)
    }
    return $json
  } finally { [IO.File]::Delete($temporary) }
}

$desktop = Open-UpdateProcess $request.hostPid $request.desktop
$core = if ($request.corePid) { Open-UpdateProcess $request.corePid $request.core }
$receipt = @{ version = $request.version; outcome = 'failed'; reason = 'preparation'; unread = $true }
$reopen = $false
# The original Host will be gone when the executable starts. Check the release
# digest on a handle that excludes writes and replacement through CreateProcess.
$package = [IO.File]::Open($request.installer, 'Open', 'Read', 'Read')
try {
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $digest = [BitConverter]::ToString($hash.ComputeHash($package)).Replace('-', '') }
  finally { $hash.Dispose() }
  if ($digest -ne $request.sha256) { exit 1 }
  if (!$ready.Set() -or !$commit.WaitOne(25000)) { exit 1 }
  try {
    if (!$desktop.WaitForExit(120000) -or ($core -and !$core.WaitForExit(45000))) {
      $receipt.reason = 'exit-timeout'
    } elseif ($desktop.ExitCode -eq 0 -and (!$core -or $core.ExitCode -eq 0)) {
      $reopen = $true
      $installer = Start-UpdateProcess $request.installer '/S --updated'
      # An unknown installer failure could mean a partially replaced application.
      $reopen = $false
      $receipt.reason = 'package-manager'
      if (!$installer.WaitForExit(600000)) { throw 'UPDATE_INSTALL_TIMEOUT' }
      switch ($installer.ExitCode) {
        0 {
          if ($verified.WaitOne(0)) {
            $receipt.outcome = 'installed'
            $receipt.Remove('reason')
            $reopen = $true
          }
        }
        32 { $receipt.reason = 'application-running'; $reopen = $true }
        33 { $receipt.reason = 'sandbox-busy'; $reopen = $true }
        1460 { $receipt.reason = 'exit-timeout'; $reopen = $true }
      }
    } else {
      $receipt.reason = 'exit-failed'
      $reopen = $true
    }
  } catch { }
} finally { $package.Dispose() }

$saved = try { Save-UpdateReceipt $receipt } catch { $null }
$opened = $false
if ($reopen) {
  try {
    $launcher = Start-UpdateProcess $request.desktop '--updated'
    $opened = $launcher.WaitForExit(300000) -and $launcher.ExitCode -eq 0
  } catch { }
}
if (!$opened -and $reopen -and $saved) {
  $receipt.reopenFailed = $true
  try { $null = Save-UpdateReceipt $receipt $saved } catch { }
}
if (!$opened -or !$saved) {
  $chinese = [Globalization.CultureInfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'zh'
  if ($receipt.outcome -eq 'installed') {
    $message = if ($chinese) { '更新已安装。如果 Lexora Buddy 没有自动打开，请手动打开，在“设置 → 关于”中确认版本。' } else { 'The update is installed. If Lexora Buddy did not reopen, open it manually. Check the version in Settings > About.' }
  } elseif ($receipt.reason -eq 'sandbox-busy') {
    $message = if ($chinese) { 'Windows 沙盒仍被占用，更新未安装。请等沙盒中的命令或沙盒维护操作结束后，在 Lexora Buddy 中重试安装。' } else { 'The Windows sandbox was busy. Wait for sandbox commands, setup or repairs to finish, then retry the update in Lexora Buddy.' }
  } elseif ($receipt.reason -eq 'application-running') {
    $message = if ($chinese) { 'Lexora Buddy 尚未完全退出，更新未安装。请从系统托盘退出应用，再打开应用重试安装。' } else { 'Lexora Buddy was still running. Quit the app from the system tray, then reopen it and retry the update.' }
  } elseif ($receipt.reason -eq 'package-manager') {
    $message = if ($chinese) { '未能确认更新是否安装成功。请等安装程序退出后，在“设置 → 关于”中核对版本。如果无法打开 Lexora Buddy，请运行安装包修复。' } else { 'Installation could not be confirmed. Once the installer closes, check the version in Settings > About. If Lexora Buddy does not open, run the installer to repair it.' }
  } else {
    $message = if ($chinese) { '更新未安装。请重新打开 Lexora Buddy，在“设置 → 关于”中重试安装。' } else { 'The update was not installed. Reopen Lexora Buddy and retry the update from Settings > About.' }
  }
  $null = (New-Object -ComObject WScript.Shell).Popup($message, 60, 'Lexora Buddy', 48)
}
