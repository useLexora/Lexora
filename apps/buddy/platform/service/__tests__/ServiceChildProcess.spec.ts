import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { ServiceChildProcess } from '../ServiceChildProcess'
import * as identities from '../serviceProcessIdentity'

it.skipIf(process.platform !== 'linux')('stops the owned process group after its leader exits and preserves unrelated processes', async () => {
  let output = ''
  const child = new ServiceChildProcess({ executable: process.execPath, args: ['-e', `
    const fs = require('node:fs'); const { spawn } = require('node:child_process');
    fs.readFileSync(3);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid) + '\\n'); child.unref();
  `], env: { PATH: process.env.PATH }, output: (_stream, value) => { output += value } })
  const receipt = await child.ready({ synthetic: true })
  try {
    expect(receipt.identity.pid).toBe(child.child.pid)
    expect(receipt.identity.startIdentity).not.toBe('')
    await child.exited
    const descendant = Number(output.trim())
    expect(descendant).toBeGreaterThan(1)
    expect(await active(descendant)).toBe(true)
    await child.stopAndVerify()
    expect(await active(descendant)).toBe(false)
    expect(await active(process.pid)).toBe(true)
    await child.stopAndVerify()
  }
  finally { await child.stopAndVerify() }
})

it.skipIf(process.platform !== 'linux')('joins the owned exit when the PID disappears during inspection, then verifies the group', async () => {
  const child = new ServiceChildProcess({ executable: process.execPath, args: ['-e', 'require("node:fs").readFileSync(3);setInterval(()=>{},1000)'], env: {} })
  try {
    await child.ready({})
    vi.spyOn(identities, 'readServiceProcessIdentity').mockImplementationOnce(async () => {
      child.child.kill('SIGTERM')
      await child.exited
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    })
    await child.stopAndVerify()
    expect(await active(child.child.pid!)).toBe(false)
  }
  finally {
    if (child.child.exitCode === null && !child.child.signalCode)
      child.child.kill('SIGKILL')
  }
})

it.each(['late-line', 'late-exit', 'missing-line', 'exit-before-lookup', 'lookup-before-exit', 'identity-reused', 'permission-denied'])('requires both Windows child exit and a complete Guard receipt (%s)', async (scenario) => {
  const host = Object.assign(new EventEmitter(), { pid: 1001, kill: vi.fn(), stdio: [null, null, null, new PassThrough()] })
  const guard = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
  const spawn = vi.fn().mockReturnValueOnce(host).mockReturnValueOnce(guard)
  vi.resetModules()
  vi.doMock('node:process', () => ({ default: { platform: 'win32', env: {} } }))
  vi.doMock('node:child_process', () => ({ spawn }))
  const identity = { pid: host.pid, executable: 'host.exe', startIdentity: 'test' }
  const lookup = Promise.withResolvers<typeof identity>()
  const inspect = vi.fn().mockResolvedValueOnce(identity).mockImplementation(() => lookup.promise)
  vi.doMock('../serviceProcessIdentity', () => ({ readServiceProcessIdentity: inspect }))
  try {
    const { ServiceChildProcess: WindowsChild } = await import('../ServiceChildProcess')
    const child = new WindowsChild({ executable: 'host.exe', args: [], runtimeGuard: 'guard.exe', env: {} })
    const ready = child.ready({})
    await new Promise<void>(resolve => setImmediate(resolve))
    guard.stdout.write('ready\n')
    await ready
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    if (scenario === 'late-line' || scenario === 'missing-line')
      host.emit('exit', 0, null)
    const verifying = child.stopAndVerify()
    const failures: Record<string, string> = {
      'missing-line': 'SERVICE_CHILD_CLEANUP_UNCONFIRMED',
      'identity-reused': 'SERVICE_CHILD_IDENTITY_CHANGED',
      'permission-denied': 'SERVICE_PROCESS_UNVERIFIABLE',
    }
    const failure = failures[scenario]
    const result = failure ? expect(verifying).rejects.toThrow(failure) : expect(verifying).resolves.toBeUndefined()
    if (scenario === 'identity-reused')
      lookup.resolve({ ...identity, startIdentity: 'another' })
    if (scenario === 'permission-denied')
      lookup.reject(new Error('SERVICE_PROCESS_UNVERIFIABLE'))
    if (scenario === 'exit-before-lookup' || scenario === 'lookup-before-exit') {
      if (scenario === 'exit-before-lookup')
        host.emit('exit', 0, null)
      lookup.reject(new Error('SERVICE_PROCESS_CHANGED'))
      await vi.advanceTimersByTimeAsync(1)
      if (scenario === 'lookup-before-exit')
        host.emit('exit', 0, null)
    }
    if (scenario === 'late-exit') {
      lookup.resolve(identity)
      await vi.advanceTimersByTimeAsync(5_001)
      expect(host.kill).toHaveBeenCalledTimes(1)
      expect(child.stopAndVerify()).toBe(verifying)
      host.emit('exit', 0, null)
    }
    guard.emit('exit', 0, null)
    if (scenario !== 'missing-line')
      guard.stdout.write('clean\n')
    guard.emit('close', 0, null)
    await result
    if (scenario !== 'late-exit')
      expect(host.kill).not.toHaveBeenCalled()
  }
  finally {
    vi.useRealTimers()
    vi.doUnmock('node:process')
    vi.doUnmock('node:child_process')
    vi.doUnmock('../serviceProcessIdentity')
    vi.resetModules()
  }
})

async function active(pid: number) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0]!)
  }
  catch { return false }
}
