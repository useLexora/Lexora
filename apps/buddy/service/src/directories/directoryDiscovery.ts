import type { DirectoryGrant } from './resolveGrantedPath'
import { spawn } from 'node:child_process'
import { opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import process from 'node:process'
import { containsCanonicalPath, filePaths } from '../../../platform/filesystem/filePaths'
import { resolveSensitivePathRoots } from '../permissions/sensitivePaths'
import { resolveGrantedPath } from './resolveGrantedPath'

const ignored = new Set(['.git', 'dist', 'node_modules', 'out', 'target'])
type AddEntry = (path: string, directory: boolean) => void

export async function discoverDirectory(grant: DirectoryGrant, start: string, recursive: boolean, signal: AbortSignal, add: AddEntry, ready: () => void) {
  const tools = process.env.PI_TOOLS_DIR
  if (!recursive || !tools || !isAbsolute(tools) || resolveSensitivePathRoots().some(root => containsCanonicalPath(filePaths.sensitiveKey(start), filePaths.sensitiveKey(root))))
    return readDirectories(grant, start, recursive, signal, add)

  const fd = join(tools, process.platform === 'win32' ? 'fd.exe' : 'fd')
  const deferred: string[] = []
  await walk(fd, start, ['--strip-cwd-prefix=always', '-E', '**/.*/**', '-E', '**/build/**'], signal, (path, directory) => {
    add(path, directory)
    if (directory) {
      const name = path.slice(path.lastIndexOf(sep) + 1)
      if ((name.startsWith('.') || name === 'build') && !ignored.has(name))
        deferred.push(path)
    }
  })
  ready()
  let args: string[] = []
  let length = 0
  for (const path of deferred) {
    signal.throwIfAborted()
    const child = join(start, path)
    if (await realpath(child).catch(() => null) !== child)
      continue
    args.push(`--search-path=${path}`)
    length += path.length + 20
    if (length >= 12000) {
      await walk(fd, start, args, signal, add)
      args = []
      length = 0
    }
  }
  if (args.length)
    await walk(fd, start, args, signal, add)
}

async function walk(fd: string, cwd: string, paths: string[], signal: AbortSignal, add: AddEntry) {
  signal.throwIfAborted()
  const args = [
    '--hidden',
    '--no-ignore',
    '--print0',
    '--threads',
    '6',
    '-t',
    'f',
    '-t',
    'd',
    '-t',
    'l',
    ...[...ignored].flatMap(name => ['--exclude', `**/${name}/**`]),
    ...paths,
  ]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(fd, args, {
      cwd,
      windowsHide: true,
      env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const stop = () => child.kill()
    signal.addEventListener('abort', stop, { once: true })
    let tail = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const paths = (tail + chunk).split('\0')
      tail = paths.pop()!
      for (const path of paths) {
        if (signal.aborted)
          break
        const directory = path.endsWith(sep)
        add(directory ? path.slice(0, -1) : path, directory)
      }
    })
    child.stdout.on('error', reject)
    child.once('error', reject)
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop)
      if (code === 0 && !tail)
        resolve()
      else
        reject(new Error('Directory discovery interrupted'))
    })
  })
}

async function readDirectories(grant: DirectoryGrant, start: string, recursive: boolean, signal: AbortSignal, add: AddEntry) {
  const sensitive = new Set(resolveSensitivePathRoots().map(filePaths.sensitiveKey))
  const pending = ['']
  for (const relative of pending) {
    signal.throwIfAborted()
    const path = join(start, relative)
    try {
      if (relative && (await resolveGrantedPath([grant], path, 'existing')).canonicalPath !== path)
        continue
      const handle = await opendir(path, { bufferSize: 256 })
      for await (const entry of handle) {
        signal.throwIfAborted()
        if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink())
          continue
        const child = join(relative, entry.name)
        if (sensitive.has(filePaths.sensitiveKey(join(start, child))))
          continue
        add(child, entry.isDirectory())
        if (recursive && entry.isDirectory() && !ignored.has(entry.name))
          pending.push(child)
      }
    }
    catch (error) {
      if (!relative || signal.aborted)
        throw error
    }
  }
}
