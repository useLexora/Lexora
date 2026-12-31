import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { createChildProcessEnvironment } from '../../../../platform/process/childProcessEnvironment'
import { linuxSessionEnvironmentNames } from '../../../../platform/service/SessionServiceRegistration'
import { FirefoxConnection, firefoxError } from './firefoxConnection'

const server = z.object({
  ws_host: z.enum(['127.0.0.1', '::1', 'localhost']),
  ws_port: z.number().int().min(1).max(65535),
})
const session = z.object({
  sessionId: z.string().min(1),
  capabilities: z.object({
    'browserName': z.literal('firefox'),
    'moz:processID': z.number().int().positive(),
    'moz:profile': z.string().min(1),
  }),
})

async function installation() {
  const candidates = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].flatMap(dir => dir && isAbsolute(dir) ? [join(dir, 'Mozilla Firefox', 'firefox.exe')] : [])
    : process.platform === 'darwin'
      ? ['/Applications/Firefox.app/Contents/MacOS/firefox']
      : ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/opt/firefox/firefox']
  for (const file of candidates) {
    if (await access(file, constants.X_OK).then(() => true, () => false))
      return file
  }
  throw firefoxError()
}

async function waitForEndpoint(profile: string, signal: AbortSignal) {
  const path = join(profile, 'WebDriverBiDiServer.json')
  for (;;) {
    signal.throwIfAborted()
    const file = await lstat(path).catch(() => undefined)
    if (file?.size) {
      if (!file.isFile() || file.size > 4096)
        throw firefoxError()
      return server.parse(JSON.parse(await readFile(path, { encoding: 'utf8', signal })))
    }
    await delay(75, undefined, { signal })
  }
}

/** Never discover a user's normal Firefox, accept a port, or read an existing profile. */
export async function launchFirefox(signal: AbortSignal) {
  signal.throwIfAborted()
  const binary = await installation()
  signal.throwIfAborted()
  const profile = await mkdtemp(join(tmpdir(), 'lexora-firefox-'))
  const cleanup = () => rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  const exited = new AbortController()
  const lifetime = AbortSignal.any([signal, exited.signal, AbortSignal.timeout(20_000)])
  let connection: FirefoxConnection | undefined
  let child: ChildProcess | undefined
  try {
    await writeFile(join(profile, 'user.js'), [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("browser.startup.page", 0);',
      'user_pref("signon.rememberSignons", false);',
      'user_pref("browser.sessionstore.resume_from_crash", false);',
    ].join('\n'), { flag: 'wx', mode: 0o600 })
    lifetime.throwIfAborted()
    child = spawn(binary, ['-no-remote', '-new-instance', '-profile', profile, '--remote-debugging-port', '0', 'about:blank'], {
      cwd: profile,
      env: createChildProcessEnvironment({
        source: process.env,
        additions: {
          ...Object.fromEntries(linuxSessionEnvironmentNames.map(key => [key, process.env[key]])),
          HOME: profile,
          USERPROFILE: profile,
          APPDATA: profile,
          LOCALAPPDATA: profile,
          XDG_CONFIG_HOME: profile,
          XDG_CACHE_HOME: profile,
          XDG_DATA_HOME: profile,
          XDG_STATE_HOME: profile,
        },
      }),
      stdio: 'ignore',
    })
    child.once('error', () => exited.abort())
    child.once('close', () => {
      exited.abort()
      connection?.disconnect()
      void cleanup()
    })
    child.unref()
    const { ws_host: host, ws_port: port } = await waitForEndpoint(profile, lifetime)
    connection = await FirefoxConnection.connect(host === 'localhost' ? '127.0.0.1' : host, port, lifetime)
    const { capabilities } = session.parse(await connection.command('session.new', {
      capabilities: { alwaysMatch: { browserName: 'firefox', unhandledPromptBehavior: { default: 'ignore' } } },
    }, lifetime))
    if (capabilities['moz:processID'] !== child.pid || capabilities['moz:profile'] !== await realpath(profile))
      throw firefoxError()
    await connection.command('session.subscribe', {
      events: [
        'browsingContext.contextCreated',
        'browsingContext.contextDestroyed',
        'browsingContext.navigationStarted',
        'browsingContext.fragmentNavigated',
        'browsingContext.historyUpdated',
        'browsingContext.userPromptOpened',
        'script.realmDestroyed',
        'script.message',
      ],
    }, lifetime)
    lifetime.throwIfAborted()
    return connection
  }
  catch {
    await connection?.end()
    // Only an uninitialized process that has not been handed to the user can be stopped here.
    if (!child)
      await cleanup()
    else if (child.pid && child.exitCode === null && child.signalCode === null)
      child.kill()
    signal.throwIfAborted()
    throw firefoxError()
  }
}
