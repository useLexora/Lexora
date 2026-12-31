import { expect, it } from 'vitest'
import { readServiceStartupFailure, serviceStartupFailureText } from '../desktopServiceFailure'

it.each([
  ['SERVICE_STOPPING', '正在退出|还在退出', 'shutting down'],
  ['SERVICE_MAINTENANCE', '维护', 'maintenance'],
  ['SERVICE_RECOVERING', '恢复后台服务', 'restarting'],
  ['SERVICE_REQUIRES_RECOVERY', '重启电脑', 'restart your computer'],
  ['SERVICE_CHILD_CLEANUP_UNCONFIRMED', '尚未确认', 'could not confirm'],
  ['SERVICE_STOP_UNCONFIRMED', '尚未确认', 'could not confirm'],
  ['SERVICE_RUNNING_DIFFERENT_RELEASE_OR_SESSION', '登录会话', 'sign-in session'],
  ['SERVICE_SESSION_ENTRY_DISABLED', '禁用', 'disabled'],
  ['SERVICE_USER_SESSION_REQUIRED', '桌面', 'desktop session'],
  ['SERVICE_PROCESS_UNVERIFIABLE', '身份', 'verified'],
  ['SERVICE_PRIVATE_FILE_INVALID', '本地文件', 'local service files'],
  ['SERVICE_START_TIMEOUT', '启动超时', 'start in time'],
  ['SERVICE_HANDSHAKE_TIMEOUT', '无法连接', 'could not connect'],
  ['SERVICE_RUNTIME_GUARD_TIMEOUT', '辅助程序', 'helper'],
  ['NATIVE_COMMAND_TIMEOUT', '辅助程序', 'helper'],
  ['SERVICE_LAUNCHER_UNAVAILABLE', '启动器', 'launcher'],
  ['INSTALLATION_ACTIVE', '安装或更新', 'installation or update'],
  ['SERVICE_RELEASE_CONTENT_CHANGED', '安装文件', 'installed files'],
  ['STORAGE_ROOT_IN_USE', '占用', 'in use'],
  ['STORAGE_ROOT_UNAVAILABLE', '原数据目录', 'original data folder'],
  ['STORAGE_DATABASE_INVALID', '数据库', 'local database'],
  ['ENOENT', '文件或目录', 'file or folder'],
  ['EACCES', '权限', 'permissions'],
  ['ENOSPC', '空间不足', 'disk space'],
] as const)('explains %s in both locales without unsupported causes, promises or process instructions', (code, zh, en) => {
  const failure = { stage: 'connect', code, corePid: 1234 } as const
  const chinese = serviceStartupFailureText(failure, 'zh-CN')
  const english = serviceStartupFailureText(failure, 'en-US')
  expect(chinese.detail).toMatch(new RegExp(zh))
  expect(english.detail).toContain(en)
  for (const text of [chinese, english]) {
    expect(text.detail).toContain(code)
    expect(text.detail.split('\n\n')).toHaveLength(2)
    expect(text.detail).not.toMatch(/任务管理器|结束进程|安全软件|上面|没有被修改|Task Manager|end the process|security software|above|has not been changed|Windows|1234/i)
    expect(text.copyDetails).not.toContain('1234')
  }
})

it.each([[5, '正忙'], [262, '正忙'], [13, '磁盘空间不足'], [776, '恢复未完成'], [26, '访问本地数据库']] as const)('preserves SQLite %i without confusing a database error with the profile lease', (errcode, reason) => {
  const cause = Object.assign(new Error('database path'), { code: 'ERR_SQLITE_ERROR', errcode })
  const failure = readServiceStartupFailure(new Error('SERVICE_START_FAILED', { cause }), 'storage')
  const text = serviceStartupFailureText(failure, 'zh-CN')
  expect(text.detail).toContain(reason)
  expect(text.detail).not.toMatch(/数据目录正被占用|database path/)
  expect(text.copyDetails).toContain(`sqlite: ${errcode}`)
})

it('keeps a relevant local path out of copies, and omits unsafe fields', () => {
  const error = Object.assign(new Error('STORAGE_ROOT_UNAVAILABLE'), { root: 'D:\\Lexora' })
  const text = serviceStartupFailureText(readServiceStartupFailure(error, 'storage'), 'en-US')
  expect(text.detail).toContain('Path: D:\\Lexora')
  expect(text.copyDetails).not.toContain('D:\\Lexora')
  const injected = Object.assign(new Error('private text'), { code: 'EACCES', path: '/tmp/unsafe\nother path', details: { pid: -5, phase: 'ready' } })
  expect(readServiceStartupFailure(injected, 'connect')).toEqual({ code: 'EACCES', stage: 'connect' })
})

it('bounds cyclic cause chains and does not reuse arbitrary messages as error codes', () => {
  const error = new Error('SECRET_VALUE')
  error.cause = error
  const failure = readServiceStartupFailure(error, 'storage')
  expect(failure).toEqual({ code: 'SERVICE_START_FAILED', stage: 'storage' })
  expect(serviceStartupFailureText(failure, 'zh-CN').detail).toContain('数据检查')
})
