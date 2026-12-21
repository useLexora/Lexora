if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { return }

& {
    $prompt = $function:prompt
    $reader = $function:PSConsoleHostReadLine
    if (!$prompt -or $prompt.File -or $prompt.Module -or $prompt -match '\](133|633);' -or
        !$reader -or !$reader.Module -or $reader.Module.Name -ne 'PSReadLine' -or
        (Test-Path variable:global:__LexoraShellIntegration)) { return }

    $global:__LexoraShellIntegration = @{ Prompt = $prompt; ReadLine = $reader }
    function global:prompt {
        $text = & $global:__LexoraShellIntegration.Prompt
        "$([char]27)]133;D`a$([char]27)]133;A`a$text$([char]27)]133;B`a"
    }

    function global:PSConsoleHostReadLine {
        [System.Diagnostics.DebuggerHidden()]
        param()
        & $global:__LexoraShellIntegration.ReadLine
        [Console]::Write("$([char]27)]133;C`a")
    }
}
