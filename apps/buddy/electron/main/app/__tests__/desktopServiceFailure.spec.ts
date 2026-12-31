import { expect, it } from 'vitest'
import { readServiceStartupFailure, serviceStartupFailureText } from '../desktopServiceFailure'

it('reads a stable code, stage and actionable process identity', () => {
  const error = Object.assign(new Error('SERVICE_REQUIRES_RECOVERY'), { details: { pid: 4321, process: 'node.exe', phase: 'failed' } })
  expect(readServiceStartupFailure(error, 'connect')).toEqual({ code: 'SERVICE_REQUIRES_RECOVERY', stage: 'connect', pid: 4321, process: 'node.exe' })
})

it('keeps a lower-level cause code and path without the raw message', () => {
  const error = new Error('SERVICE_START_FAILED', { cause: Object.assign(new Error('private-path'), { code: 'EACCES', path: 'C:\\data\\config.toml' }) })
  expect(readServiceStartupFailure(error, 'service_start')).toEqual({ code: 'SERVICE_START_FAILED', stage: 'service_start', causeCode: 'EACCES', path: 'C:\\data\\config.toml' })
})

it('falls back to a generic code for unclassified errors', () => {
  expect(readServiceStartupFailure(new Error('something failed'), 'storage')).toEqual({ code: 'SERVICE_START_FAILED', stage: 'storage' })
})

it('maps reasons and actionable suggestions without exposing raw messages', () => {
  const recovery = serviceStartupFailureText({ code: 'SERVICE_REQUIRES_RECOVERY', stage: 'connect', pid: 4321, process: 'node.exe' }, 'zh-CN', '/tmp/foreground-launch.json')
  expect(recovery.message).toContain('无法启动后台服务')
  expect(recovery.detail).toContain('原因: 上次后台服务没有正常退出')
  expect(recovery.detail).toContain('进程: node.exe (PID 4321)')
  expect(recovery.detail).toContain('操作建议: 打开任务管理器')
  expect(recovery.detail).toContain('诊断记录: /tmp/foreground-launch.json')

  const permission = serviceStartupFailureText({ code: 'SERVICE_START_FAILED', stage: 'service_start', causeCode: 'EACCES', path: 'C:\\data\\config.toml' }, 'en-US')
  expect(permission.detail).toContain('denied access')
  expect(permission.detail).toContain('Path: C:\\data\\config.toml')
  expect(permission.detail).toContain('What you can do')
  expect(permission.detail).not.toContain('private-path')

  const wrapped = serviceStartupFailureText({ code: 'SERVICE_START_FAILED', stage: 'connect', causeCode: 'SERVICE_REQUIRES_RECOVERY' }, 'en-US')
  expect(wrapped.detail).toContain('did not shut down cleanly')
  expect(wrapped.detail).toContain('SERVICE_START_FAILED / SERVICE_REQUIRES_RECOVERY')
  expect(wrapped.detail).toContain('Task Manager')

  const storage = serviceStartupFailureText({ code: 'STORAGE_ROOT_UNAVAILABLE', stage: 'storage', path: 'D:\\Lexora' }, 'en-US')
  expect(storage.detail).toContain('data directory is unavailable')
  expect(storage.detail).toContain('Path: D:\\Lexora')
})
