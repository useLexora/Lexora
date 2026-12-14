import { Buffer } from 'node:buffer'
import process from 'node:process'
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { shellCandidateIdSchema, shellCandidateSchema, shellProgramSchema } from '../../../shared/shell/shellProgram'
import { buildHostShellInvocation, buildShellInvocation, createShellProgramEnvironment, detectShellPrograms, prepareHostShellCommand, WINDOWS_POWERSHELL_UTF8_PREFIX } from '../shellPrograms'
import { runSupervisedShellProcess } from '../supervisedShellProcess'
import { resolveWindowsConsoleEncoding, wrapShellOutputCallback } from '../windowsOutputEncoding'

describe('shell program protocol', () => {
  it('keeps source as a single argument and uses dialect-specific noninteractive flags', () => {
    const command = 'printf "%s\\n" "quoted";\nprintf second'
    expect(buildShellInvocation({ dialect: 'bash', executable: '/bin/bash' }, command)).toEqual({
      shell: '/bin/bash',
      args: ['--noprofile', '--norc', '-c'],
      command,
    })
    expect(buildShellInvocation({ dialect: 'zsh', executable: '/bin/zsh' }, command).args).toEqual(['-f', '-c'])
    expect(buildShellInvocation({ dialect: 'sh', executable: '/bin/sh' }, command).args).toEqual(['-c'])
    expect(shellProgramSchema.safeParse({ dialect: 'bash', executable: 'bash' }).success).toBe(false)
    expect(shellProgramSchema.safeParse({ dialect: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' }).success).toBe(true)
  })

  it('passes long multiline Git Bash input separately from the fixed supervisor command', () => {
    const command = `printf "%s" "${'你好'.repeat(5000)}"\nprintf done`
    const selected = { dialect: 'bash' as const, executable: 'C:\\Program Files\\Git\\bin\\bash.exe' }
    const invocation = buildHostShellInvocation({
      selected,
      defaultDialect: 'powershell',
      platform: 'win32',
      command,
      resolveShell: shell => ({ shell: shell!, args: ['-c', 'fixed runner'], commandTransport: 'env' }),
    })
    expect(invocation).toEqual({ shell: selected.executable, args: ['--noprofile', '--norc', '-c'], command: 'fixed runner', environmentCommand: command })
  })

  it('encodes PowerShell losslessly and rejects CMD multiline instead of truncating', () => {
    const command = 'Write-Output "你好";\nexit 7'
    const invocation = buildShellInvocation({ dialect: 'powershell', executable: '/usr/bin/pwsh' }, command)
    expect(invocation.args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(Buffer.from(invocation.command, 'base64').toString('utf16le')).toBe(command)
    expect(() => buildShellInvocation({ dialect: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' }, 'echo first\necho second')).toThrow('CMD_MULTILINE_UNSUPPORTED')
  })

  it('pins UTF-8 console output for both default and selected Windows host PowerShell without mutating other targets', () => {
    const command = '$s = "你好 \' quote \\" double"\nWrite-Output $s\nexit 7'
    const defaultInvocation = buildHostShellInvocation({
      defaultDialect: 'powershell',
      command,
      platform: 'win32',
      resolveShell: () => ({ shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoProfile', '-NonInteractive', '-Command'] }),
    })
    expect(defaultInvocation.args).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
    expect(defaultInvocation.command).toBe(`${WINDOWS_POWERSHELL_UTF8_PREFIX}${command}`)

    const selectedInvocation = buildHostShellInvocation({
      selected: { dialect: 'powershell', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
      defaultDialect: 'powershell',
      command,
      platform: 'win32',
      resolveShell: () => { throw new Error('Unexpected default lookup') },
    })
    expect(selectedInvocation.args).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(Buffer.from(selectedInvocation.command, 'base64').toString('utf16le')).toBe(`${WINDOWS_POWERSHELL_UTF8_PREFIX}${command}`)

    expect(prepareHostShellCommand('powershell', `${WINDOWS_POWERSHELL_UTF8_PREFIX}${command}`, 'win32')).toBe(`${WINDOWS_POWERSHELL_UTF8_PREFIX}${command}`)
    expect(prepareHostShellCommand('powershell', command, 'linux')).toBe(command)
    expect(prepareHostShellCommand('powershell', command, 'darwin')).toBe(command)
    expect(prepareHostShellCommand('bash', command, 'win32')).toBe(command)
    expect(prepareHostShellCommand('cmd', 'echo ok', 'win32')).toBe('echo ok')
    expect(() => prepareHostShellCommand('powershell', '', 'win32')).toThrow('Invalid shell command')
    expect(() => prepareHostShellCommand('powershell', 'echo ok\0', 'win32')).toThrow('Invalid shell command')
    expect(() => buildHostShellInvocation({
      selected: { dialect: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' },
      defaultDialect: 'powershell',
      command: 'echo one\necho two',
      platform: 'win32',
      resolveShell: () => { throw new Error('Unexpected default lookup') },
    })).toThrow('CMD_MULTILINE_UNSUPPORTED')
  })

  it('returns the fixed candidate set and honors missing explicit executables without fallback', async () => {
    const configured = Object.fromEntries(shellCandidateIdSchema.options.map(id => [id, '/__lexora_missing_shell__/shell']))
    const candidates = await detectShellPrograms({ configured })
    expect(candidates.map(candidate => candidate.id)).toEqual(shellCandidateIdSchema.options)
    for (const candidate of candidates) {
      expect(shellCandidateSchema.parse(candidate)).toEqual(candidate)
      expect(candidate.available).toBe(false)
      expect(candidate.executable).toBe('')
    }
  })

  it('removes implicit startup code without dropping explicit host tool paths', () => {
    const environment = createShellProgramEnvironment({ dialect: 'bash', executable: 'C:\\Program Files\\Git\\bin\\bash.exe' }, {
      'Path': 'C:\\tools',
      'bash_env': 'C:\\startup.sh',
      'ENV': 'C:\\startup.sh',
      'ZDOTDIR': 'C:\\profile',
      'SHELLOPTS': 'xtrace',
      'BASH_FUNC_injected%%': '() { echo injected; }',
      'CUSTOM': 'preserved',
    }, 'win32')
    expect(environment).toEqual({ CUSTOM: 'preserved', PATH: expect.any(String) })
    expect(environment.PATH?.split(';')).toContain('C:\\Program Files\\Git\\usr\\bin')
    expect(environment.PATH?.split(';')).toContain('C:\\tools')
  })

  it('honors cancellation before detection', async () => {
    await expect(detectShellPrograms({ signal: AbortSignal.abort() })).rejects.toThrow()
  })
})

describe.skipIf(process.platform !== 'linux')('installed shells under native supervision', () => {
  it('preserves quotes, multiline, Unicode and explicit exit codes without changing shell', async () => {
    const candidates = await detectShellPrograms()
    for (const candidate of candidates.filter(candidate => candidate.available && ['bash', 'sh', 'zsh'].includes(candidate.dialect))) {
      const chunks: Buffer[] = []
      const settlements: string[] = []
      const result = await runSupervisedShellProcess({
        ...buildShellInvocation(candidate, 'printf "%s\\n" "你好 \' quote \\" double \\$ literal"\nprintf "%s" "line two"\nexit 7'),
        cwd: process.cwd(),
        environment: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      }, {
        onData: data => chunks.push(data),
        onSettlement: (record) => { settlements.push(record.settlement) },
      })
      expect(result.exitCode).toBe(7)
      expect(Buffer.concat(chunks).toString()).toBe('你好 \' quote " double $ literal\nline two')
      expect(settlements.at(-1)).toBe('released')
    }
    expect(candidates.some(candidate => candidate.id === 'bash' && candidate.available)).toBe(true)
  })
})

describe.skipIf(process.platform !== 'win32')('installed Windows shells under native supervision', () => {
  it('delivers complete multiline input to Git Bash without exposing it to child processes', async ({ skip }) => {
    const selected = (await detectShellPrograms()).find(candidate => candidate.id === 'git-bash' && candidate.available)
    if (!selected)
      return skip()
    const value = '中文'.repeat(5000)
    const command = `printf '%s' '${value}'\nprintenv ${SHELL_COMMAND_ENV_VAR} && exit 1\nprintf 'done'\nexit 7`
    const { environmentCommand, ...invocation } = buildHostShellInvocation({ selected, defaultDialect: 'powershell', command, resolveShell: getShellConfig })
    const chunks: Buffer[] = []
    const result = await runSupervisedShellProcess({
      ...invocation,
      cwd: process.cwd(),
      environment: { ...createShellProgramEnvironment(selected, process.env), [SHELL_COMMAND_ENV_VAR]: environmentCommand },
    }, {
      onData: data => chunks.push(data),
      onSettlement() {},
    })
    expect(result.exitCode).toBe(7)
    expect(Buffer.concat(chunks).toString()).toBe(`${value}done`)
  })

  it('preserves UTF-8 stdout, stderr, quotes, multiline and explicit exit codes for both default and selected paths', async () => {
    const candidates = await detectShellPrograms()
    const powershells = candidates.filter(candidate => candidate.available && candidate.dialect === 'powershell')
    expect(powershells.length).toBeGreaterThan(0)
    const fallbackEncoding = await resolveWindowsConsoleEncoding()
    const command = [
      '$s = ([string][char]0x4e2d) + [char]0x6587',
      'Write-Output "stdout=$s \'quote\' `"double`""',
      '[Console]::Error.WriteLine("stderr=$s")',
      'exit 7',
    ].join('\n')
    const defaultShell = powershells.find(candidate => candidate.id === 'powershell7') ?? powershells[0]!
    const invocations = [
      buildHostShellInvocation({
        defaultDialect: 'powershell',
        command,
        platform: 'win32',
        resolveShell: () => ({ shell: defaultShell.executable, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] }),
      }),
      ...powershells.map(candidate => buildHostShellInvocation({
        selected: { dialect: candidate.dialect, executable: candidate.executable },
        defaultDialect: 'powershell',
        command,
        platform: 'win32',
        resolveShell: () => { throw new Error('Unexpected default lookup') },
      })),
    ]
    for (const invocation of invocations) {
      const chunks: Buffer[] = []
      const output = wrapShellOutputCallback(data => chunks.push(data), { fallbackEncoding })
      let result: { exitCode: number | null }
      try {
        result = await runSupervisedShellProcess({
          ...invocation,
          cwd: process.cwd(),
          environment: process.env,
        }, {
          onData: output.onData,
          onSettlement() {},
        })
      }
      finally {
        output.flush()
      }
      const text = Buffer.concat(chunks).toString('utf8')
      expect(result.exitCode).toBe(7)
      expect(text.startsWith('\uFEFF')).toBe(false)
      expect(text).toContain('stdout=中文 \'quote\' "double"')
      expect(text).toContain('stderr=中文')
      expect(text).not.toContain('\uFFFD')
    }
  })
})
