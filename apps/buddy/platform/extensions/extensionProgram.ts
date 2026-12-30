import type { ExtensionProgramDetection } from '../../shared/extensions/extensionApi'
import { execFile } from 'node:child_process'
import { dirname, join, parse } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { resolveLocalProgram } from '../process/localProgram'

const execute = promisify(execFile)

// A manifest, a saved path and even an executable named git on PATH are not permission to launch it.
function trustedGit(file: string): boolean {
  if (process.platform === 'win32') {
    return [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].some(root => root
      && ['cmd', 'bin', 'mingw64/bin'].some(dir => join(root, 'Git', dir, 'git.exe').toLowerCase() === file.toLowerCase()))
  }
  if (process.platform === 'darwin' && /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/git\/[\d._]+\/bin\/git$/.test(file))
    return true
  return ['/usr/bin/git', '/bin/git', '/usr/local/bin/git', '/opt/local/bin/git', '/Library/Developer/CommandLineTools/usr/bin/git'].includes(file)
}

export async function localProgramFile(program: string, executable?: string) {
  const cwd = process.cwd()
  const resolved = await resolveLocalProgram(program, { executable, excludedRoots: cwd === parse(cwd).root ? [] : [cwd] })
  return resolved === 'invalid' ? undefined : resolved?.file
}

export async function detectProgramExecutable(program: string, configured: string): Promise<ExtensionProgramDetection | null> {
  const path = await localProgramFile(program, configured || undefined)
  if (!path)
    return null
  if (program !== 'git' || !trustedGit(path))
    return { path }

  const windows = process.platform === 'win32'
  const options = {
    cwd: dirname(path),
    env: {
      ...(windows && { SystemRoot: process.env.SystemRoot }),
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
    },
    timeout: 3000,
    maxBuffer: 4096,
    windowsHide: true,
    killSignal: 'SIGKILL' as const,
  }
  try {
    // Apple's stub can open an installation dialog when the developer tools are absent.
    if (process.platform === 'darwin' && path === '/usr/bin/git')
      await execute('/usr/bin/xcode-select', ['-p'], options)
    const { stdout } = await execute(path, ['--version'], options)
    const version = /^git version (\d[\w.+() -]{0,119})$/.exec(stdout.trim())?.[1]
    return version ? { path, version } : null
  }
  catch { return null }
}
