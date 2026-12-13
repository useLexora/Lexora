import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { resolveInferenceEnvironment } from '../../../apps/buddy/shared/extensions/inferencePlatform.ts'
import { writeError, writeOutput } from '../../shared/cli-output.mjs'
import { resolveBuddyOutputPaths } from '../release/output-paths.mjs'

const repoRoot = resolve(import.meta.dirname, '../../..')
const outputPaths = resolveBuddyOutputPaths(repoRoot)

export async function runGuiSmoke({
  desktopPath = resolve(process.env.LEXORA_DESKTOP_EXECUTABLE_PATH ?? resolve(outputPaths.package.desktop, 'linux-unpacked/lexora-buddy')),
  desktopArgs = [],
} = {}) {
  const smokeRoot = mkdtempSync(join(tmpdir(), 'lexora-desktop-smoke-'))
  try {
    const lexoraHome = join(smokeRoot, 'home')
    await mkdir(lexoraHome, { mode: 0o700, recursive: true })
    const smokeEnv = {
      ...process.env,
      LEXORA_HOME: lexoraHome,
    }

    const desktop = await runDesktopSmoke(desktopPath, smokeEnv, 30_000, desktopArgs)
    writeOutput(`Lexora Buddy Desktop GUI smoke passed; inference: ${desktop.inference}`)
  }
  finally {
    await rm(smokeRoot, { force: true, recursive: true })
  }
}

export async function runDesktopSmoke(executablePath, env, timeoutMs = 30_000, args = []) {
  const requiresInference = resolveInferenceEnvironment(process.platform, process.arch).platform !== null
  return new Promise((resolveSmoke, rejectSmoke) => {
    const child = spawn(executablePath, [...args, ...(env.LEXORA_GUI_SMOKE_NO_SANDBOX === '1' ? ['--no-sandbox'] : [])], {
      cwd: repoRoot,
      env: {
        ...env,
        LEXORA_DESKTOP_SMOKE_TEST: '1',
        LEXORA_BUDDY_SERVICE_MODE: 'utility',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
      rejectSmoke(new Error(`Desktop smoke did not exit within ${timeoutMs}ms`))
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout = `${stdout}${chunk}`.slice(-8_192)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-8_192)
    })
    child.on('error', (error) => {
      clearTimeout(timeout)
      rejectSmoke(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timeout)
      if (code === 0) {
        const inference = stdout.match(/^LEXORA_INFERENCE_SMOKE:passed:(packaged|build)$/m)?.[1]
        if (requiresInference && !inference) {
          rejectSmoke(new Error(`Desktop smoke exited without native inference handshake, I/O and cleanup verification; ${stderr.trim()}`))
          return
        }
        if (requiresInference && env.LEXORA_DESKTOP_SMOKE_EXPECTED_FORMAT && inference !== 'packaged') {
          rejectSmoke(new Error(`Desktop distribution smoke expected packaged native inference verification, received ${inference}; ${stderr.trim()}`))
          return
        }
        resolveSmoke({ inference: requiresInference ? inference : `unsupported on ${process.platform}-${process.arch}` })
        return
      }

      rejectSmoke(new Error(`Desktop smoke failed: ${signal ?? code}; ${stderr.trim()}`))
    })
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runGuiSmoke().catch((error) => {
    writeError(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
