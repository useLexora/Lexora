import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path'
import process from 'node:process'
import { filePaths } from '../../../../platform/filesystem/filePaths'

const maxRecordBytes = 8 * 1024 * 1024
const maxOutputBytes = 50 * 1024

interface DirectoryOptions { path?: string, limit?: number }
interface FindOptions extends DirectoryOptions { pattern: string }
interface GrepOptions extends FindOptions { context?: number, literal?: boolean, ignoreCase?: boolean, glob?: string }

function bounded(limit: number | undefined, fallback: number) {
  return limit && Number.isFinite(limit) ? Math.min(10_000, Math.max(1, Math.floor(limit))) : fallback
}

class SearchResult {
  readonly lines: string[] = []
  readonly details: Record<string, number | boolean> = {}
  bytes = 0

  add(value: string) {
    this.bytes += Buffer.byteLength(value) + Number(this.lines.length > 0)
    if (this.bytes > maxOutputBytes) {
      this.details.byteLimitReached = true
      return false
    }
    this.lines.push(value)
    return true
  }

  finish(empty: string) {
    const truncated = Object.keys(this.details).length > 0
    if (truncated)
      this.lines.push('[Search results truncated. Narrow the pattern or search path.]')
    const text = this.lines.length ? this.lines.join('\n') : empty
    return { content: [{ type: 'text' as const, text }], details: truncated ? this.details : undefined }
  }
}

// Consume rg JSON records and fd NUL records incrementally. Never fall back
// to an executable from the workspace or the caller's PATH.
async function scan(binary: 'fd' | 'rg', cwd: string, args: string[], signal: AbortSignal | undefined, consume: (record: string) => boolean) {
  signal?.throwIfAborted()
  const dir = process.env.PI_TOOLS_DIR
  if (!dir || !isAbsolute(dir))
    throw new Error('Search tools unavailable')
  const child = spawn(join(dir, process.platform === 'win32' ? `${binary}.exe` : binary), args, {
    cwd,
    windowsHide: true,
    env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const completion = Promise.withResolvers<number | null>()
  const stop = () => {
    child.kill()
  }
  const delimiter = binary === 'fd' ? 0 : 10
  let tail: Buffer[] = []
  let length = 0
  let stderr = ''
  let stopped = false
  let failure: unknown
  child.once('error', completion.reject)
  child.once('close', completion.resolve)
  child.stderr.setEncoding('utf8').on('data', (part: string) => {
    if (stderr.length < 4096)
      stderr += part.slice(0, 4096 - stderr.length)
  })
  child.stdout.on('data', (chunk: Buffer) => {
    if (stopped)
      return
    try {
      for (let at = 0; at < chunk.length;) {
        const index = chunk.indexOf(delimiter, at)
        const part = chunk.subarray(at, index < 0 ? chunk.length : index)
        length += part.length
        if (length > maxRecordBytes)
          throw new Error('Search output limit exceeded')
        tail.push(part)
        if (index < 0)
          break
        if (length && !consume(Buffer.concat(tail, length).toString('utf8'))) {
          stopped = true
          stop()
          return
        }
        length = 0
        tail = []
        at = index + 1
      }
    }
    catch (error) {
      failure = error
      stopped = true
      stop()
    }
  })
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const status = await completion.promise
    signal?.throwIfAborted()
    if (failure)
      throw failure
    if (!stopped && (length || (status !== 0 && !(binary === 'rg' && status === 1))))
      throw new Error(stderr.trim() || 'Incomplete search results')
  }
  finally {
    signal?.removeEventListener('abort', stop)
  }
}

export async function listFiles(cwd: string, input: DirectoryOptions, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const entries = await readdir(filePaths.resolveInput(input.path ?? '.', cwd), { withFileTypes: true })
  signal?.throwIfAborted()
  const result = new SearchResult()
  const limit = bounded(input.limit, 500)
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
  for (const entry of entries) {
    if (result.lines.length >= limit) {
      result.details.entryLimitReached = limit
      break
    }
    if (!result.add(entry.isDirectory() ? `${entry.name}/` : entry.name))
      break
  }
  return result.finish('(empty directory)')
}

export async function findFiles(cwd: string, input: FindOptions, signal?: AbortSignal) {
  const directory = filePaths.resolveInput(input.path ?? '.', cwd)
  const limit = bounded(input.limit, 1000)
  const pattern = input.pattern.split(sep).join('/').replace(/^(?:\.\/)+/, '')
  const paths = pattern.includes('/')
  const result = new SearchResult()
  const args = ['--hidden', '--no-require-git', '--color=never', '--print0', '--strip-cwd-prefix=always']
  if (!paths)
    args.push('--glob', '--max-results', String(limit + 1), '--', pattern)
  await scan('fd', directory, args, signal, (record) => {
    const name = record.split(sep).join('/').replace(/\/$/, '')
    if (paths && !matchesGlob(isAbsolute(pattern) ? join(directory, name) : name, pattern))
      return true
    if (result.lines.length === limit) {
      result.details.resultLimitReached = limit
      return false
    }
    return result.add(name)
  })
  return result.finish('No files found matching pattern')
}

interface RgText { text?: string, bytes?: string }
interface RgRecord { type: string, data: { path: RgText, lines: RgText, line_number: number } }
function decode(value: RgText) {
  return value.text ?? Buffer.from(value.bytes ?? '', 'base64').toString('utf8')
}

export async function grepFiles(cwd: string, input: GrepOptions, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const root = filePaths.resolveInput(input.path ?? '.', cwd)
  const directory = (await stat(root)).isDirectory()
  const limit = bounded(input.limit, 100)
  const context = Math.max(0, Math.min(100, Math.floor(input.context ?? 0)))
  const result = new SearchResult()
  const args = ['--no-config', '--hidden', '--color=never', '--json', '--line-number', '--context', String(context)]
  if (input.literal)
    args.push('--fixed-strings')
  if (input.ignoreCase)
    args.push('--ignore-case')
  if (input.glob)
    args.push('--glob', input.glob.replace(/^(!?)(?:\.\/)+/, '$1'))
  args.push('--', input.pattern, root)
  let matched = 0
  let last = ''
  let until = 0
  await scan('rg', directory ? root : dirname(root), args, signal, (line) => {
    const event: RgRecord = JSON.parse(line)
    const match = event.type === 'match'
    if (!match && event.type !== 'context')
      return true
    const { lines, path, line_number: number } = event.data
    const name = directory ? relative(root, decode(path)).split(sep).join('/') : basename(root)
    if (matched >= limit && (match || name !== last || number > until)) {
      result.details.matchLimitReached = limit
      return false
    }
    if (match) {
      matched++
      last = name
      until = number + context
    }
    const marker = match ? ':' : '-'
    const text = decode(lines).replace(/\r?\n$/, '')
    if (text.length > 500)
      result.details.linesTruncated = true
    return result.add(`${name}${marker}${number}${marker} ${text.slice(0, 500)}`)
  })
  return result.finish('No matches found')
}
