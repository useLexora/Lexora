import process from 'node:process'
import directoryNames from '../../shared/platform/windowsHostShellDirectories.json' with { type: 'json' }

const names = new Set(directoryNames)
const prefix = 'LEXORA_HOST_SHELL_'

export function createWindowsHostShellDirectoryHandoff(source: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const handoff: Record<string, string> = {}
  if (platform === 'win32') {
    for (const [name, value] of Object.entries(source)) {
      const key = name.toUpperCase()
      if (names.has(key) && typeof value === 'string' && !value.startsWith('()'))
        handoff[prefix + key] = value
    }
  }
  return handoff
}

export function takeWindowsHostShellDirectories(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const directories: Record<string, string> = {}
  if (platform === 'win32') {
    for (const name of directoryNames) {
      const key = prefix + name
      const value = environment[key]
      delete environment[key]
      if (typeof value === 'string' && !value.startsWith('()'))
        directories[name] = value
    }
  }
  return directories
}

let captured: Readonly<Record<string, string>> = {}

// Keep host-only directories out of the stdio MCP SDK's ambient defaults.
export function captureHostShellDirectories() {
  captured = takeWindowsHostShellDirectories(process.env)
}

export function windowsProgramDataEnvironment(): Record<string, string> {
  if (process.platform !== 'win32')
    return {}
  const value = captured.PROGRAMDATA ?? process.env.ProgramData
  return value && !value.startsWith('()') ? { PROGRAMDATA: value } : {}
}

export function createHostShellEnvironment(source: NodeJS.ProcessEnv, directories: Readonly<Record<string, string>> = captured, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  if (platform !== 'win32' || !Object.keys(directories).length)
    return source
  const environment = { ...source }
  for (const name of Object.keys(environment)) {
    if (Object.hasOwn(directories, name.toUpperCase()))
      delete environment[name]
  }
  return Object.assign(environment, directories)
}
