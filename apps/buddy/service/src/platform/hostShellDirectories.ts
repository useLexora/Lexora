import process from 'node:process'
import { createHostShellEnvironment, takeWindowsHostShellDirectories } from '../../../platform/process/windowsHostShellDirectories'

let directories: Record<string, string> = {}

// The stdio MCP SDK reads Windows directories from process.env even with an explicit env.
export function captureHostShellDirectories() {
  directories = takeWindowsHostShellDirectories(process.env)
}

export function hostShellEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return createHostShellEnvironment(source, directories)
}
