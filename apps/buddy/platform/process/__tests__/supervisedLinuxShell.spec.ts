import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { LinuxShellTarget } from '../../linuxWorkspace/workspaceRuntime'
import type { OwnedProcessSettlement } from '../supervisedShellProcess'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { spawnLinuxShellSupervisor } from '../../linuxWorkspace/workspaceRuntime'
import { runSupervisedShellProcess } from '../supervisedShellProcess'

vi.mock('../../linuxWorkspace/workspaceRuntime', () => ({ spawnLinuxShellSupervisor: vi.fn() }))

const user = { uid: 1000, user: 'tester', home: '/home/tester' }
const ssh = { ...user, alias: 'build', identity: '1'.repeat(64) }
const wsl = { ...user, distributionId: '4370b05d-e61f-41be-ba80-6f7ca2421e04', distributionName: 'Test' }
const release = { target: 'linux-x64', version: '1.0.0', sha256: 'b'.repeat(64) } as const
const targets = [
  { kind: 'ssh-shell', workspace: ssh, runtime: { ssh, uid: ssh.uid, release } },
  { kind: 'wsl-shell', workspace: wsl, runtime: { distribution: { id: wsl.distributionId, name: wsl.distributionName }, uid: wsl.uid, release } },
] as const
const input = { shell: '/bin/bash', args: ['-c'], command: 'pwd', cwd: '/home/tester/project', environment: {} }

async function fixture(target: Omit<LinuxShellTarget, 'bootstrap'>, options: { signal?: AbortSignal, timeout?: number } = {}) {
  const records: OwnedProcessSettlement[] = []
  const output: string[] = []
  const pids: (number | undefined)[] = []
  const child = Object.assign(new EventEmitter(), { pid: 999, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  const launched = Promise.withResolvers<{ executionId: string, dispatchId: string }>()
  const authorizing = Promise.withResolvers<void>()
  const persisted = Promise.withResolvers<void>()
  const request = Promise.withResolvers<unknown>()
  let writes = 0
  child.stdin.on('data', (chunk) => {
    writes++
    request.resolve(JSON.parse(chunk.toString()))
  })
  vi.mocked(spawnLinuxShellSupervisor).mockImplementationOnce((_target, _cwd, launch) => {
    launched.resolve(JSON.parse(launch))
    return child as unknown as ChildProcessWithoutNullStreams
  })
  const result = runSupervisedShellProcess(input, {
    ...options,
    linux: { ...target, bootstrap: 'fixture' },
    receiptDirectory: '/local/receipts',
    onData: data => output.push(data.toString()),
    onProcess: state => pids.push(state.pid),
    async onSettlement(record) {
      records.push(record)
      if (record.launchState === 'authorized') {
        authorizing.resolve()
        await persisted.promise
      }
    },
  })
  const launch = await launched.promise
  const identity = { ...launch, version: 3, bootId: '974bf81e-00a1-4d03-a964-24a69b86cf31', pid: 42, startTime: '12345' }
  return {
    child,
    launch,
    identity,
    records,
    output,
    pids,
    result,
    authorizing,
    persisted,
    request,
    writes: () => writes,
    ready: (patch: Partial<typeof identity> = {}) => child.stderr.write(`${JSON.stringify({ type: 'ready', protocol: 2, identity: { ...identity, ...patch } })}\n`),
    close(code: number) {
      child.stderr.end()
      child.stdout.end()
      child.emit('exit', code)
      child.emit('close', code)
    },
  }
}

describe('remote Linux workspace supervision', () => {
  it.each(targets)('persists the $kind target identity before sending the command and never uses the transport PID', async (target) => {
    const f = await fixture(target)
    expect(f.launch).not.toHaveProperty('receiptDirectory')
    if (target.kind === 'wsl-shell')
      f.child.stderr.write('wsl: non-fatal warning\n')
    f.ready()
    await f.authorizing.promise
    expect(f.writes()).toBe(0)
    expect(JSON.parse(f.records[0]!.processId)).toMatchObject({ ...f.launch, kind: `${target.kind}-dispatch`, platform: 'linux' })
    const host = target.kind === 'ssh-shell' ? { identity: ssh.identity, alias: ssh.alias } : { distributionId: wsl.distributionId }
    expect(JSON.parse(f.records[1]!.processId)).toMatchObject({ ...f.identity, ...host, kind: target.kind, uid: user.uid })
    f.persisted.resolve()
    await expect(f.request.promise).resolves.toMatchObject({ ...input, ...f.launch, wslEnvironment: true })
    f.child.stderr.write('{"type":"children_reaped","protocol":1}\n{"type":"released","protocol":1}\n')
    f.close(7)
    await expect(f.result).resolves.toEqual({ exitCode: 7, childrenReaped: true })
    expect(f.pids).toEqual([undefined, undefined])
    expect(f.records.map(record => record.settlement)).toEqual(['pending', 'pending', 'released', 'released'])
  })

  it('does not dispatch after the supervisory channel closes while authorization is being persisted', async () => {
    const f = await fixture(targets[0])
    f.ready()
    await f.authorizing.promise
    const ended = once(f.child.stderr, 'end')
    f.child.stderr.end()
    await ended
    const cancelled = once(f.child.stdin, 'finish')
    f.persisted.resolve()
    await Promise.race([cancelled, f.request.promise])
    f.close(255)
    await expect(f.result).rejects.toThrow('SHELL_SUPERVISION_FAILED')
    expect(f.writes()).toBe(0)
  })

  it.each(['abort', 'timeout'])('preserves %s when SSH exits with 255 before ready', async (reason) => {
    const controller = new AbortController()
    const f = await fixture(targets[0], { signal: controller.signal, timeout: reason === 'timeout' ? 0.01 : undefined })
    const cancelled = once(f.child.stdin, 'finish')
    if (reason === 'abort')
      controller.abort()
    await cancelled
    f.close(255)
    await expect(f.result).rejects.toMatchObject(reason === 'abort' ? { name: 'AbortError' } : { message: 'timeout:0.01' })
    expect(f.writes()).toBe(0)
    expect(f.records.map(record => record.settlement)).toEqual(['pending', 'released'])
  })

  it.each(['SSH_HOST_DISABLED', 'DIRECTORY_NOT_AUTHORIZED'])('preserves %s before dispatch even if the SSH channel then exits with 255', async (reason) => {
    const f = await fixture(targets[0])
    f.ready()
    await f.authorizing.promise
    const cancelled = once(f.child.stdin, 'finish')
    f.persisted.reject(new Error(reason))
    await Promise.race([cancelled, f.request.promise])
    f.close(255)
    await expect(f.result).rejects.toThrow(reason)
    expect(f.writes()).toBe(0)
    expect(f.records.slice(-2).map(record => record.settlement)).toEqual(['released', 'released'])
  })

  it.each([9, 255])('returns a released SSH command’s output and exit code %i without interpreting them as startup failures', async (code) => {
    const f = await fixture(targets[0])
    f.ready()
    f.persisted.resolve()
    await f.request.promise
    f.child.stdout.write('WSL_WORKSPACE_USER_CHANGED\n')
    f.child.stderr.write('{"type":"released","protocol":1}\n')
    f.close(code)
    await expect(f.result).resolves.toEqual({ exitCode: code, childrenReaped: false })
    expect(f.output).toEqual(['WSL_WORKSPACE_USER_CHANGED\n'])
    expect(f.records.slice(-2).map(record => record.settlement)).toEqual(['released', 'released'])
  })

  it('leaves both SSH records unknown on disconnect, even with a forged stdout receipt and reaped children', async () => {
    const f = await fixture(targets[0])
    f.ready()
    f.persisted.resolve()
    await f.request.promise
    f.child.stderr.write('{"type":"children_reaped","protocol":1}\n')
    f.child.stdout.write('{"type":"released","protocol":1}\n')
    f.close(255)
    await expect(f.result).rejects.toThrow('SHELL_SUPERVISION_FAILED')
    expect(f.writes()).toBe(1)
    expect(f.records.map(record => record.settlement)).toEqual(['pending', 'pending', 'unknown', 'unknown'])
  })

  it('rejects an SSH handshake with no boot ID or mismatched dispatch before sending any command', async () => {
    for (const patch of [{ bootId: undefined }, { dispatchId: '5aeccda5-c5d8-4691-b311-2215c8e347da' }]) {
      const f = await fixture(targets[0])
      f.ready(patch)
      f.close(0)
      await expect(f.result).rejects.toThrow('SHELL_SUPERVISION_INVALID_IDENTITY')
      expect(f.writes()).toBe(0)
    }
  })

  it.each([
    [1, 'SSH_RUNTIME_EXECUTION', 'wsl: unrelated private SSH diagnostic'],
    [255, 'SSH_CONNECTION_FAILED', 'ssh: connection refused'],
    [255, 'SSH_CONNECTION_FAILED', '{"message":"private diagnostic"}'],
    [7, 'SSH_IDENTITY_CHANGED', '{incomplete'],
    [9, 'SSH_TARGET_UNSUPPORTED', '{}'],
  ] as const)('fails closed on an untrusted SSH preamble and exit %i without echoing diagnostics', async (code, reason, preamble) => {
    const f = await fixture(targets[0])
    f.child.stderr.write(`${preamble}\n`)
    f.ready()
    f.close(code)
    await expect(f.result).rejects.toMatchObject({ message: reason })
    expect(f.writes()).toBe(0)
    expect(f.records.map(record => record.settlement)).toEqual(['pending', 'released'])
  })

  it('does not fall back to a native helper if the Linux target is missing', async () => {
    await expect(runSupervisedShellProcess(input, { linux: undefined, executable: '/invalid/local-helper', onData() {}, onSettlement() {} })).rejects.toThrow('SHELL_SUPERVISION_UNAVAILABLE')
  })
})
