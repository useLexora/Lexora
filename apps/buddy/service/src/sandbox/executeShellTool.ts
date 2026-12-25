import type { BashOperations, BashToolDetails, BashToolInput } from '@earendil-works/pi-coding-agent'
import type { createBashToolDefinition } from './shellTool'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { loadBinding } from '../agent/native/binding'

type Update = Parameters<ReturnType<typeof createBashToolDefinition>['execute']>[3]
const displayBytes = 50 * 1024
const scriptBytes = 1024 * 1024

// macOS uses the host's process group instead of the native supervisor.
// Never switch an unavailable sandbox or supervised command to this path.
const appleShell: BashOperations['exec'] = async (command, cwd, { signal, timeout, onData }) => {
  if (process.platform !== 'darwin')
    throw new Error('SHELL_INVOCATION_REQUIRED')
  signal?.throwIfAborted()
  const child = spawn('/bin/bash', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = Promise.withResolvers<number>()
  const stop = () => {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      }
      catch {
        child.kill('SIGKILL')
      }
    }
  }
  let expired = false
  const timer = timeout === undefined
    ? undefined
    : setTimeout(() => {
        expired = true
        stop()
      }, timeout * 1000)
  try {
    signal?.addEventListener('abort', stop, { once: true })
    child.once('error', closed.reject)
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('close', (code, reason) => closed.resolve(code ?? (reason ? 128 + constants.signals[reason] : 1)))
    const exitCode = await closed.promise
    signal?.throwIfAborted()
    if (expired)
      throw new Error(`timeout:${timeout}`)
    return { exitCode }
  }
  finally {
    signal?.removeEventListener('abort', stop)
    clearTimeout(timer)
  }
}

export async function executeShellTool(cwd: string, { command, timeout }: BashToolInput, operations: BashOperations | undefined, signal: AbortSignal | undefined, update: Update) {
  signal?.throwIfAborted()
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647))
    throw new Error('Invalid shell timeout')
  let tail = ''
  let full = ''
  let bytes = 0
  let lastUpdate = 0
  let fd: number | undefined
  const details: BashToolDetails = {}
  const decoder = new TextDecoder()
  const prefix = performance.now()
  const text = (value: string) => [{ type: 'text' as const, text: value }]
  function store(chunk: string) {
    if (details.fullOutputError)
      return
    try {
      if (fd === undefined) {
        const path = join(tmpdir(), `lexora-shell-${randomUUID()}.log`)
        fd = openSync(path, 'wx', 0o600)
        details.fullOutputPath = path
      }
      writeFileSync(fd, chunk)
    }
    catch {
      delete details.fullOutputPath
      details.fullOutputError = 'Could not save the full command output'
    }
  }
  function append(chunk: string) {
    if (!chunk)
      return
    const prior = full
    bytes += Buffer.byteLength(chunk)
    full = bytes <= scriptBytes ? prior + chunk : ''
    if (bytes > displayBytes)
      store(fd === undefined ? prior + chunk : chunk)
    tail += chunk
    if (tail.length > displayBytes * 2)
      tail = tail.slice(-displayBytes)
    if (update && Date.now() - lastUpdate >= 100) {
      update({ content: text(loadBinding().outputTail(tail, displayBytes).content), details })
      lastUpdate = Date.now()
    }
  }
  let exitCode: number | null
  let visible
  try {
    const result = await (operations?.exec ?? appleShell)(command, cwd, { timeout, signal, onData: data => append(decoder.decode(data, { stream: true })) })
    signal?.throwIfAborted()
    append(decoder.decode())
    exitCode = result.exitCode
    visible = loadBinding().outputTail(tail, displayBytes)
    if (visible.truncated && fd === undefined)
      store(full)
  }
  catch (error) {
    if (signal?.aborted || (error instanceof Error && error.message === 'aborted'))
      throw new Error('Command aborted', { cause: error })
    if (error instanceof Error && error.message.startsWith('timeout:'))
      throw new Error(`Command timed out after ${timeout} seconds`, { cause: error })
    throw error
  }
  finally {
    if (fd !== undefined)
      closeSync(fd)
  }
  let output = visible.content || '(no output)'
  if (visible.truncated || bytes > displayBytes)
    output += `\n\n[Output truncated. ${details.fullOutputPath ? `Full output: ${details.fullOutputPath}` : details.fullOutputError}]`
  if (exitCode === null)
    throw new Error(`${output}\n\nCommand terminated without an exit code`)
  const truncated = bytes > scriptBytes
  return {
    content: text(exitCode ? `${output}\n\nCommand exited with code ${exitCode}` : output),
    details,
    structuredContent: {
      output: truncated ? visible.content : full,
      truncated,
      ...truncated && details.fullOutputPath ? { full_output_path: details.fullOutputPath } : {},
      ...truncated && details.fullOutputError ? { full_output_error: details.fullOutputError } : {},
      exit_code: exitCode,
      wall_time_seconds: Math.round((performance.now() - prefix) / 100) / 10,
    },
    ...exitCode ? { isError: true } : {},
  }
}
