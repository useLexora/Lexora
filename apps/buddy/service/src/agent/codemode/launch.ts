import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import process from 'node:process'

export function launchCodemode() {
  const path = process.env.LEXORA_BUDDY_CODEMODE
  if (!path || !isAbsolute(path))
    throw new Error('The native CodeMode worker is unavailable')

  // No shell, inherited credentials, Node flags or handles to the session.
  const child = spawn(path, [], {
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve())
  })
  return { child, closed }
}
