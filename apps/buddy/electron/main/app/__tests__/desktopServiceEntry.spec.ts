import type { RecoveryPresentation } from '../desktopRecoveryPage'
import type { showRecoveryWindow } from '../DesktopRecoveryWindow'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RuntimeRemoteError, RuntimeRequestTimeoutError } from '../../../../platform/ipc/runtimeRpcPeer'
import { createPrivateStartupRecord } from '../../../../platform/service/privateStartupRecord'
import { RESTART_RECOVERY_ARGUMENT, RESTART_RETRY_EXIT } from '../../../../platform/service/serviceStartupFailure'
import { acquireStorageRootLease } from '../../../../platform/storage/StorageRootLease'
import { startDesktopServiceEntry } from '../desktopServiceEntry'

const f = vi.hoisted(() => ({ root: '', recovery: vi.fn<typeof showRecoveryWindow>(), relaunch: vi.fn(), save: vi.fn(), bootstrap: vi.fn(), storage: vi.fn(), prepare: vi.fn(), connect: vi.fn(), request: vi.fn(), close: vi.fn(), exit: vi.fn(), dialog: vi.fn(), fallback: vi.fn(), copy: vi.fn(), idle: vi.fn() }))
vi.mock('electron', () => ({
  app: { isPackaged: true, relaunch: f.relaunch, exit: f.exit, setName() {}, setPath() {}, whenReady: async () => {}, getPath: () => f.root, getAppPath: () => f.root, getLoginItemSettings: () => ({ wasOpenedAtLogin: false }), getLocale: () => 'zh-CN', commandLine: { hasSwitch: () => false } },
  dialog: { showMessageBox: f.dialog, showErrorBox: f.fallback, showSaveDialog: f.save },
  clipboard: { writeText: f.copy },
  powerMonitor: { getSystemIdleState: f.idle },
}))
vi.mock('../DesktopRecoveryWindow', () => ({ showRecoveryWindow: f.recovery }))
vi.mock('../../runtime/platformHostBootstrap', () => ({ readInheritedBootstrap: f.bootstrap }))
vi.mock('original-fs', () => ({ default: {} }))
vi.mock('../../paths', () => ({ resolveBuddyRuntimePaths: () => ({ lexoraHome: f.root, profile: 'test' }) }))
vi.mock('../../storage/storageBootstrap', () => ({ readStorageBootstrap: f.storage, storageBootstrapRoot: () => f.root }))
vi.mock('../../../../platform/service/launchLocalService', () => ({ prepareLocalServiceLauncher: f.prepare }))
vi.mock('../../../../platform/filesystem/privateDirectories', () => ({ ensurePrivateDirectoriesSync: ([dir]: string[]) => mkdirSync(dir!, { recursive: true, mode: 0o700 }) }))
vi.mock('../../../../platform/native/nativeHost', async original => ({ ...await original<typeof import('../../../../platform/native/nativeHost')>(), resolveBuddyPrivateDirectories: () => undefined }))

const buildId = 'a'.repeat(64)
const serviceInstanceId = randomUUID()
const visible = { accepted: true, uiReady: true, targetVisible: true, visible: true, focused: false }
const refusal = { accepted: false, uiReady: false, targetVisible: false, visible: false, focused: false }
const recordFile = () => join(f.root, 'launcher', 'foreground-launch.json')
const readRecord = async () => JSON.parse(await readFile(recordFile(), 'utf8'))
const argv = process.argv
const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
beforeEach(async () => {
  f.root = await createTemporaryDirectory('lexora-launcher-')
  process.argv = [process.execPath]
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: f.root })
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  f.storage.mockReturnValue({ bootstrapRoot: f.root, state: { activeRoot: f.root } })
  f.recovery.mockReset().mockResolvedValue(undefined)
  f.dialog.mockResolvedValue({ response: 0 })
  f.idle.mockReturnValue('active')
  f.prepare.mockResolvedValue({ buildId, connect: f.connect })
  f.connect.mockResolvedValue({ discovery: { process: { pid: 732 }, serviceInstanceId }, peer: { request: f.request, close: f.close } })
})
afterEach(() => {
  process.argv = argv
  if (resources)
    Object.defineProperty(process, 'resourcesPath', resources)
  else
    Reflect.deleteProperty(process, 'resourcesPath')
})

it.each([
  [visible, 'visible'],
  [refusal, 'refused'],
  [{ ...refusal, reason: 'locked' }, 'locked'],
  [{ ...refusal, reason: 'cancelled' }, 'cancelled'],
  [{ ...visible, visible: false }, 'hidden'],
  [{ ...visible, uiReady: false }, 'ui_not_ready'],
  [{ ...refusal, reason: 'ui_not_ready' }, 'ui_not_ready'],
  [{ ...visible, targetVisible: false }, 'target_not_visible'],
  [{ visible: true, secret: 'private-value' }, 'invalid_reply'],
  [new Error('private-path'), 'request_failed'],
  [new RuntimeRequestTimeoutError('private-method'), 'timeout'],
  [new RuntimeRemoteError({ code: -32000, data: 'private-value', message: 'private-message' }), 'remote_error'],
] as const)('records the verified foreground outcome without inventing focus or retrying (%#)', async (reply, outcome) => {
  if (reply instanceof Error)
    f.request.mockRejectedValue(reply)
  else
    f.request.mockResolvedValue(reply)
  await startDesktopServiceEntry()
  expect(f.exit).toHaveBeenCalledWith(outcome === 'visible' ? 0 : 1)
  expect(f.dialog).not.toHaveBeenCalled()
  expect(f.request).toHaveBeenCalledTimes(1)
  expect(f.close).toHaveBeenCalledTimes(1)
  const silent = ['visible', 'locked', 'cancelled', 'refused'].includes(outcome)
  expect(f.recovery).toHaveBeenCalledTimes(silent ? 0 : 1)
  const record = await readRecord()
  expect(record).toMatchObject({ version: 1, buildId, startedAt: expect.any(String), occurredAt: expect.any(String), pid: process.pid, corePid: 732, stage: 'open_desktop', outcome, serviceInstanceId, parentOperationId: expect.any(String) })
  expect(record.failure?.code).toBe(silent ? undefined : `DESKTOP_OPEN_${outcome.toUpperCase()}`)
  expect(await readdir(join(f.root, 'launcher'))).toEqual(['foreground-launch.json'])
  const metadata = await stat(recordFile())
  expect(metadata.size).toBeLessThan(512)
  if (process.platform !== 'win32')
    expect(metadata.mode & 0o077).toBe(0)
})

it('reconnects across a cold-start lease race rather than starting a second writer or showing a failure', async () => {
  const parent = f.root
  f.root = join(parent, 'profile')
  await mkdir(f.root)
  f.storage.mockReturnValue({ bootstrapRoot: f.root, state: { activeRoot: f.root } })
  const release = acquireStorageRootLease(f.root, join(parent, '.lexora-locations', 'locks'))
  const start = vi.fn()
  f.prepare.mockResolvedValue({ buildId, connect: f.connect, start })
  f.connect.mockResolvedValueOnce(null)
  f.request.mockResolvedValue(visible)
  try {
    await startDesktopServiceEntry()
    expect(f.connect).toHaveBeenLastCalledWith(expect.objectContaining({ waitForDiscovery: true }))
    expect(start).not.toHaveBeenCalled()
    expect(f.recovery).not.toHaveBeenCalled()
    expect(await readRecord()).toMatchObject({ outcome: 'visible', serviceInstanceId })
  }
  finally { release() }
})

it('distinguishes pre-connection failure and does not replace foreground evidence on background launch', async () => {
  f.connect.mockRejectedValueOnce(new Error('private-path'))
  await startDesktopServiceEntry()
  const previous = await readRecord()
  expect(previous).toMatchObject({ stage: 'connect', outcome: 'failed', buildId })
  expect(previous).not.toHaveProperty('corePid')
  process.argv.push('--background')
  await startDesktopServiceEntry()
  expect(f.request).not.toHaveBeenCalled()
  expect(await readRecord()).toEqual(previous)
})

it('offers a safe next step for a failed service and records the verified PID only in private diagnostics', async () => {
  f.recovery.mockRejectedValueOnce(new Error('RECOVERY_RENDERER_EXITED'))
  f.connect.mockRejectedValueOnce(Object.assign(new Error('SERVICE_REQUIRES_RECOVERY'), { details: { pid: 4321, process: 'node.exe', phase: 'failed' } }))
  await startDesktopServiceEntry()
  expect(f.exit).toHaveBeenCalledWith(1)
  expect(f.dialog).toHaveBeenCalledTimes(1)
  const { message, detail, buttons } = f.dialog.mock.calls[0]![0]
  expect(message).toBe('Lexora Buddy 启动失败')
  expect(detail).toContain('重启电脑')
  expect(detail).toContain('SERVICE_REQUIRES_RECOVERY')
  expect(detail).not.toMatch(/任务管理器|node.exe|4321|foreground-launch|连接后台服务/)
  expect(buttons).toEqual(['关闭', '复制诊断信息'])
  expect(f.copy).not.toHaveBeenCalled()
  expect(await readRecord()).toMatchObject({ stage: 'connect', corePid: 4321, outcome: 'failed', failure: { code: 'SERVICE_REQUIRES_RECOVERY' } })
})

it('explains a lower-level failure cause without leaking the raw message', async () => {
  f.recovery.mockRejectedValueOnce(new Error('RECOVERY_RENDERER_EXITED'))
  f.connect.mockRejectedValueOnce(new Error('SERVICE_START_FAILED', { cause: Object.assign(new Error('private-path'), { code: 'EACCES', path: 'C:\\data\\config.toml' }) }))
  f.dialog.mockResolvedValueOnce({ response: 1 })
  await startDesktopServiceEntry()
  const { detail } = f.dialog.mock.calls[0]![0]
  expect(detail).toContain('权限')
  expect(detail).toContain('错误码: EACCES')
  expect(detail).toContain('路径: C:\\data\\config.toml')
  expect(detail).not.toMatch(/private-path|SERVICE_START_FAILED/)
  expect(f.copy).toHaveBeenCalledWith('Lexora Buddy\nstage: connect\ncode: SERVICE_START_FAILED\ncause: EACCES')
  expect(await readRecord()).toMatchObject({ failure: { code: 'SERVICE_START_FAILED', cause: 'EACCES' } })
  expect(await readFile(recordFile(), 'utf8')).not.toMatch(/config\.toml|private-path/)
})

it('keeps the SQLite extended code in private diagnostics and user-requested copies', async () => {
  f.recovery.mockRejectedValueOnce(new Error('RECOVERY_RENDERER_EXITED'))
  f.connect.mockRejectedValueOnce(Object.assign(new Error('sensitive'), { code: 'ERR_SQLITE_ERROR', errcode: 776 }))
  f.dialog.mockResolvedValueOnce({ response: 1 })
  await startDesktopServiceEntry()
  expect(f.dialog.mock.calls[0]![0].detail).toContain('数据库恢复未完成')
  expect(f.copy).toHaveBeenCalledWith('Lexora Buddy\nstage: connect\ncode: ERR_SQLITE_ERROR\nsqlite: 776')
  expect((await readRecord()).failure).toEqual({ code: 'ERR_SQLITE_ERROR', sqliteCode: 776 })
})

it.each(['background', 'locked'])('does not interrupt a %s launch with a service error dialog', async (mode) => {
  if (mode === 'background')
    process.argv.push('--background')
  else
    f.idle.mockReturnValue('locked')
  f.connect.mockRejectedValueOnce(new Error('SERVICE_STOPPING'))
  await startDesktopServiceEntry()
  expect(f.exit).toHaveBeenCalledWith(1)
  expect(f.dialog).not.toHaveBeenCalled()
  expect(f.recovery).not.toHaveBeenCalled()
  expect(f.fallback).not.toHaveBeenCalled()
  expect(f.copy).not.toHaveBeenCalled()
})

it('can copy the failure even if saving diagnostics fails, without advertising a nonexistent file', async () => {
  f.recovery.mockRejectedValueOnce(new Error('RECOVERY_RENDERER_EXITED'))
  await mkdir(recordFile(), { recursive: true, mode: 0o700 })
  f.dialog.mockResolvedValueOnce({ response: 1 })
  f.connect.mockRejectedValueOnce(new Error('SERVICE_STOPPING'))
  await startDesktopServiceEntry()
  expect(f.dialog.mock.calls[0]![0].detail).not.toContain('foreground-launch.json')
  expect(f.copy).toHaveBeenCalledWith('Lexora Buddy\nstage: connect\ncode: SERVICE_STOPPING')
  expect((await stat(recordFile())).isDirectory()).toBe(true)
})

it('does not write before installation admission or turn an unwritable record into a launch failure', async () => {
  f.prepare.mockRejectedValueOnce(new Error('INSTALLATION_GATE_FAILED'))
  await startDesktopServiceEntry()
  expect(await readdir(f.root)).toEqual([])
  expect(f.recovery).toHaveBeenCalledTimes(1)
  await mkdir(join(f.root, 'launcher'), { mode: 0o700 })
  await mkdir(recordFile())
  await writeFile(join(recordFile(), 'keep'), '')
  f.request.mockResolvedValue(visible)
  await startDesktopServiceEntry()
  expect(f.exit).toHaveBeenLastCalledWith(0)
  expect(await readdir(recordFile())).toEqual(['keep'])
})

function clickRecovery(...actions: Parameters<Parameters<typeof showRecoveryWindow>[2]>[0][]) {
  const window = { isDestroyed: () => false } as never
  f.recovery.mockImplementationOnce(async (_options, _checking, act) => {
    for (const action of actions) {
      const result = await act(action, () => true, window)
      expect(result.done).toBe(action === 'retry' || action === 'quit')
    }
  })
}

function presentation(): RecoveryPresentation['recovery'] {
  return f.recovery.mock.calls[0]![0].recovery
}

it('presents a standalone failure before storage and logging exist, and exports only the failure summary', async () => {
  f.storage.mockImplementationOnce(() => {
    throw Object.assign(new Error('private-message'), { code: 'EACCES', path: '/private/path' })
  })
  const filePath = join(f.root, 'early.zip')
  f.save.mockResolvedValueOnce({ filePath, canceled: false })
  clickRecovery('copy_details', 'export_diagnostics', 'retry')
  await startDesktopServiceEntry()
  expect(f.connect).not.toHaveBeenCalled()
  expect(f.dialog).not.toHaveBeenCalled()
  expect(f.relaunch).toHaveBeenCalledTimes(1)
  expect(presentation().reason).toContain('权限')
  expect(presentation().actions.some(item => item.action === 'open_logs')).toBe(false)
  expect(f.copy).toHaveBeenCalledWith('Lexora Buddy\nstage: storage\ncode: EACCES')
  const zip = unzipSync(await readFile(filePath))
  const summary = JSON.parse(strFromU8(zip['startup.json']!))
  expect(summary).toMatchObject({ stage: 'storage', failure: { code: 'EACCES' } })
  expect(Object.values(zip).map(bytes => strFromU8(bytes)).join('')).not.toMatch(/private-message|private\/path/)
})

it.each(['failed', 'cancelled'] as const)('keeps a matched terminal startup result across a closed channel (%s)', async (outcome) => {
  const runtime = join(f.root, '.runtime')
  await mkdir(runtime, { mode: 0o700 })
  await createPrivateStartupRecord(runtime, 'core', buildId)('runtime', outcome, { serviceInstanceId }, outcome === 'failed' ? { code: 'STORAGE_DATABASE_NEWER' } : undefined)
  f.connect.mockResolvedValueOnce({ discovery: { process: { pid: 732 }, serviceInstanceId }, peer: { request: f.request, close: f.close, closed: true } })
  f.request.mockRejectedValueOnce(new Error('disconnected'))
  await startDesktopServiceEntry()
  expect(f.recovery).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0)
  expect((await readRecord()).outcome).toBe(outcome === 'failed' ? 'startup_failed' : 'cancelled')
  if (outcome === 'failed')
    expect(presentation().reason).toContain('较新版本')
})

it.each([true, false])('correlates only the failed Host in the recovery ZIP (matching service: %s)', async (matched) => {
  const logs = join(f.root, 'logs')
  const runtime = join(f.root, '.runtime')
  await mkdir(runtime, { mode: 0o700 })
  await mkdir(logs)
  const hostLaunchId = randomUUID()
  const failure = { code: 'STORAGE_DATABASE_NEWER' }
  await createPrivateStartupRecord(runtime, 'core', buildId)('runtime', 'failed', {
    hostPid: 8933,
    serviceInstanceId: matched ? serviceInstanceId : randomUUID(),
    hostLaunchId,
    cleanup: { outcome: 'failed', component: 'host_cleanup', code: 'SERVICE_STOP_UNCONFIRMED' },
  }, failure)
  const record = { schemaVersion: 1, sequence: 1, elapsedMs: 1, timestamp: new Date().toISOString(), appVersion: '0.28.0', platform: 'linux', collectorPid: 42, scope: 'local-service', event: 'component.start_failed', component: 'runtime.database', level: 'error' }
  await writeFile(join(logs, 'application.jsonl'), `${[
    { ...record, launchId: hostLaunchId, errorCode: failure.code },
    { ...record, launchId: randomUUID(), errorCode: 'OTHER_LAUNCH' },
  ].map(row => JSON.stringify(row)).join('\n')}\n`)
  const filePath = join(f.root, 'host.zip')
  f.save.mockResolvedValueOnce({ canceled: false, filePath })
  f.request.mockResolvedValueOnce({ ...refusal, reason: 'startup_failed', failure })
  clickRecovery('export_diagnostics', 'quit')
  await startDesktopServiceEntry()
  expect(f.close).toHaveBeenCalledOnce()
  expect(presentation().reason).toContain('较新版本')
  expect(await readRecord()).toMatchObject({ stage: 'open_desktop', outcome: 'startup_failed', failure })
  const zip = unzipSync(await readFile(filePath))
  const summary = JSON.parse(strFromU8(zip['startup.json']!))
  expect(summary.failure).toEqual(failure)
  expect(summary.hostLaunchId).toBe(matched ? hostLaunchId : undefined)
  expect(summary.core?.cleanup?.code).toBe(matched ? 'SERVICE_STOP_UNCONFIRMED' : undefined)
  expect(summary.core?.hostPid).toBeUndefined()
  const errors = strFromU8(zip['errors.jsonl']!)
  expect(errors.includes(failure.code)).toBe(matched)
  expect(errors).not.toContain('OTHER_LAUNCH')
})

it.each([true, false])('uses the restart utility without starting a second writer (retry: %s)', async (retry) => {
  vi.stubEnv('LEXORA_BUDDY_SERVICE_MODE', 'utility')
  process.argv.push(RESTART_RECOVERY_ARGUMENT)
  f.bootstrap.mockResolvedValueOnce({ failure: { code: 'SERVICE_RESTART_FAILED' }, parentOperationId: randomUUID(), buildId, retry })
  clickRecovery(retry ? 'retry' : 'quit')
  expect(await startDesktopServiceEntry()).toBe(true)
  expect(presentation().actions.some(item => item.action === 'retry')).toBe(retry)
  expect(f.prepare).not.toHaveBeenCalled()
  expect(f.storage).not.toHaveBeenCalled()
  expect(f.relaunch).not.toHaveBeenCalled()
  expect(f.exit).toHaveBeenCalledWith(retry ? RESTART_RETRY_EXIT : 0)
})
