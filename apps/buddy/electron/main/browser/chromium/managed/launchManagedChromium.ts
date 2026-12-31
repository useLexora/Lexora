import type { DesktopNetwork } from '../../../network/DesktopNetwork'
import type { BrowserDebuggerListener } from '../../BrowserDebugger'
import type { BrowserBackendContext } from '../../runtime/BrowserBackend'
import { execFile, spawn } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { app } from 'electron'
import shellSandbox from '../../../../../platform/native/shellSandbox.json'
import { currentTarget } from '../../../../../platform/target'
import { BrowserHostError } from '../../BrowserHostError'
import { ChromiumConnection } from '../ChromiumConnection'
import { ManagedChromiumNetwork } from './ManagedChromiumNetwork'

export interface ManagedChromium {
  readonly connection: ChromiumConnection
  readonly enable: (sessionId: string, frameId: string) => Promise<void>
  readonly onEvent: BrowserDebuggerListener
  readonly dispose: () => Promise<void>
}

function unavailable() {
  return new BrowserHostError('BROWSER_SOURCE_UNAVAILABLE', 'An installed Chromium browser and Linux network isolation are required for a temporary page.')
}

async function installation(signal: AbortSignal) {
  const wrapper = join(app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged ? shellSandbox.resource.to : `${shellSandbox.resource.from}/${currentTarget.id}`, 'bwrap')
  const helper = await lstat(wrapper)
  if (!helper.isFile() || (helper.mode & 0o6022) !== 0)
    throw unavailable()
  const version = await promisify(execFile)(wrapper, ['--version'], { signal, timeout: 5000, env: { LANG: 'C' } })
  if (version.stdout.trim() !== `bubblewrap ${shellSandbox.version}`)
    throw unavailable()
  // Run the distribution binary, never a PATH lookup or a wrapper that sources
  // user flags. No user-controlled executable/profile path is part of the API.
  for (const binary of ['/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser', '/opt/google/chrome/chrome']) {
    const file = await lstat(binary).catch(() => undefined)
    if (file?.isFile() && file.uid === 0 && (file.mode & 0o6022) === 0 && (file.mode & 0o111) && await realpath(binary) === binary)
      return { wrapper, binary }
  }
  throw unavailable()
}

function sandboxArguments(binary: string) {
  const mounts = ['/usr/lib', '/lib', '/lib64', '/usr/lib64', '/usr/share/fonts', '/usr/share/fontconfig', '/etc/fonts', '/etc/ld.so.cache']
  if (binary.startsWith('/opt/'))
    mounts.push(dirname(binary))
  return [
    '--unshare-all',
    '--unshare-user',
    '--die-with-parent',
    '--new-session',
    '--hostname',
    'lexora-browser',
    ...mounts.flatMap(path => ['--ro-bind-try', path, path]),
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--size',
    '536870912',
    '--tmpfs',
    '/tmp',
    '--chdir',
    '/tmp',
    '--',
    binary,
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-gpu',
    '--password-store=basic',
    '--user-data-dir=/tmp/profile',
    '--remote-debugging-pipe',
    'about:blank',
  ]
}

/** Called only after the explicit native prompt. Never reconnect or fall back to host networking. */
export async function launchManagedChromium(context: BrowserBackendContext, networkGet: DesktopNetwork['get']): Promise<ManagedChromium> {
  context.signal.throwIfAborted()
  if (process.platform !== 'linux' || !networkGet || !context.authorize)
    throw unavailable()
  const { wrapper, binary } = await installation(context.signal).catch(() => {
    context.signal.throwIfAborted()
    throw unavailable()
  })
  context.assertCurrent()
  context.signal.throwIfAborted()
  const child = spawn(wrapper, sandboxArguments(binary), {
    cwd: '/',
    env: { HOME: '/tmp', LANG: 'C.UTF-8' },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
  })
  const closed = Promise.withResolvers<void>()
  let connection: ChromiumConnection | undefined
  let forceStop: ReturnType<typeof setTimeout> | undefined
  let stopping = false
  const dispose = () => {
    if (!stopping) {
      stopping = true
      context.signal.removeEventListener('abort', dispose)
      connection?.close()
      // Closing the pipe normally exits Chromium. A wedged child cannot outlive
      // the wrapper: its PID namespace and private tmpfs die with the supervisor.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        forceStop = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL')
        }, 1000)
        forceStop.unref()
      }
    }
    return closed.promise
  }
  child.once('error', dispose)
  child.once('close', () => {
    void dispose()
    clearTimeout(forceStop)
    closed.resolve()
  })
  context.signal.addEventListener('abort', dispose, { once: true })
  try {
    const [, , , input, output] = child.stdio
    if (!(input instanceof Writable) || !(output instanceof Readable))
      throw unavailable()
    connection = ChromiumConnection.fromPipe(input, output)
    connection.closed.addEventListener('abort', dispose, { once: true })
    await connection.command('Browser.getVersion')
    context.assertCurrent()
    connection.closed.throwIfAborted()
    context.signal.throwIfAborted()
    const network = new ManagedChromiumNetwork(connection, context, networkGet)
    return { connection, dispose, enable: network.enable, onEvent: network.onEvent }
  }
  catch {
    await dispose()
    context.signal.throwIfAborted()
    throw unavailable()
  }
}
