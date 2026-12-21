import { describe, expect, it } from 'vitest'
import { createWindowsSandboxEnvironment } from '../sandboxEnvironment'
import { createBuddyServiceEnvironment } from '../serviceEnvironment'
import { createHostShellEnvironment, takeWindowsHostShellDirectories } from '../windowsHostShellDirectories'

const directories = {
  'WINDIR': 'E:\\Windows 镜像',
  'PROGRAMFILES(X86)': 'F:\\产品 (x86)',
  'PROGRAMW6432': 'G:\\产品 64',
  'PROGRAMDATA': 'H:\\共享 Data',
}
const source = {
  'WinDir': directories.WINDIR,
  'pRoGrAmFiLeS(X86)': directories['PROGRAMFILES(X86)'],
  'ProgramW6432': directories.PROGRAMW6432,
  'programData': directories.PROGRAMDATA,
  'ProgramFiles': 'D:\\Existing Programs',
  'sYsTeMrOoT': 'C:\\Windows',
  'UserProfile': 'C:\\Users\\Fixture',
  'TEMP': 'C:\\host-temp',
  'LEXORA_HOST_SHELL_WINDIR': 'X:\\forged',
  'LEXORA_HOST_SHELL_UNRELATED': 'not-a-directory-setting',
  'UNRELATED_SECRET': 'synthetic-not-inherited',
}
const carrier = Object.fromEntries(Object.entries(directories).map(([name, value]) => [`LEXORA_HOST_SHELL_${name}`, value]))

function hostKeys(env: NodeJS.ProcessEnv) {
  return Object.keys(env).filter(name => Object.hasOwn(directories, name.toUpperCase()))
}

function carrierEntries(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => /^LEXORA_HOST_SHELL_/i.test(name)))
}

describe('host shell directories on Windows', () => {
  it('consumes the isolated service handoff once and restores exact parent values only for host commands', () => {
    const core = createBuddyServiceEnvironment(source, 'D:\\buddy', 'win32')
    expect(carrierEntries(core)).toEqual(carrier)
    expect(hostKeys(core)).toEqual([])
    expect(core.PROGRAMFILES).toBe(source.ProgramFiles)
    expect(core.UNRELATED_SECRET).toBeUndefined()

    const snapshot = takeWindowsHostShellDirectories(core, 'win32')
    expect(snapshot).toEqual(directories)
    expect(carrierEntries(core)).toEqual({})
    expect(hostKeys(core)).toEqual([])
    expect(takeWindowsHostShellDirectories(core, 'win32')).toEqual({})

    const shellSource = Object.freeze({ ...core, winDir: 'X:\\stale' })
    const host = createHostShellEnvironment(shellSource, snapshot, 'win32')
    expect(hostKeys(host)).toHaveLength(4)
    expect(host).toMatchObject({ ...directories, TEMP: source.TEMP, PROGRAMFILES: source.ProgramFiles })
    expect(carrierEntries(host)).toEqual({})
    expect(host.UNRELATED_SECRET).toBeUndefined()

    for (const input of [core, host]) {
      const sandbox = createWindowsSandboxEnvironment(input, { shell: 'C:\\pwsh.exe', systemRoot: source.sYsTeMrOoT, privateRoot: 'D:\\private', path: 'D:\\controlled-bin' })
      expect(hostKeys(sandbox)).toEqual(['WINDIR'])
      expect(sandbox).toMatchObject({ WINDIR: source.sYsTeMrOoT, TEMP: 'D:\\private\\tmp', TMP: 'D:\\private\\tmp' })
      expect(carrierEntries(sandbox)).toEqual({})
    }
  })

  it('does not infer missing values from SystemRoot, ProgramFiles or untrusted parent carrier names', () => {
    const core = createBuddyServiceEnvironment({
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Programs',
      ProgramData: directories.PROGRAMDATA,
      LEXORA_HOST_SHELL_WINDIR: 'X:\\forged',
    }, 'D:\\buddy', 'win32')
    expect(carrierEntries(core)).toEqual({ LEXORA_HOST_SHELL_PROGRAMDATA: directories.PROGRAMDATA })
    const snapshot = takeWindowsHostShellDirectories(core, 'win32')
    expect(snapshot).toEqual({ PROGRAMDATA: directories.PROGRAMDATA })
    expect(hostKeys(createHostShellEnvironment(core, snapshot, 'win32'))).toEqual(['PROGRAMDATA'])
    expect(createHostShellEnvironment(Object.freeze(core), {}, 'win32')).toEqual(core)
  })

  it.each(['linux', 'darwin'] as const)('does not change the service or shell handoff on %s', (platform) => {
    const core = createBuddyServiceEnvironment({ ...source, HOME: '/fixture' }, '/fixture/buddy', platform)
    expect(hostKeys(core)).toEqual([])
    expect(carrierEntries(core)).toEqual({})
    expect(takeWindowsHostShellDirectories(core, platform)).toEqual({})
    expect(createHostShellEnvironment(Object.freeze(core), directories, platform)).toEqual(core)
  })
})
