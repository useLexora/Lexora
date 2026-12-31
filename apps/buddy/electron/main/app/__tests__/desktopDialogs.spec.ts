import type { BrowserWindow, MessageBoxOptions } from 'electron'
import type { DesktopQuitHost } from '../typing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmDesktopQuit } from '../desktopDialogs'

const native = vi.hoisted(() => ({ prompts: [] as MessageBoxOptions[], response: 0 }))
vi.mock('electron', () => ({
  ipcMain: {},
  dialog: {
    async showMessageBox(...args: [MessageBoxOptions] | [BrowserWindow, MessageBoxOptions]) {
      native.prompts.push(args.length === 2 ? args[1] : args[0])
      return { response: native.response }
    },
  },
}))
vi.mock('../DesktopRecoveryWindow', () => ({ showRecoveryWindow: async () => {} }))

const host: DesktopQuitHost = { getWindow: () => null, getLanguage: () => 'zh-CN', isBusy: async () => true }

afterEach(() => {
  native.prompts.length = 0
  native.response = 0
})

describe('sandbox quit confirmation on Windows', () => {
  it('shows the hidden window and declines both install and restart during maintenance, before asking to interrupt work', async () => {
    let visible = false
    const window = {
      isVisible: () => visible,
      show: () => { visible = true },
    } as BrowserWindow
    const hidden = { ...host, getWindow: () => window }
    const sandbox = { maintaining: true, active: true }
    expect(await confirmDesktopQuit(hidden, { reason: 'installation' }, sandbox)).toBe(false)
    expect(visible).toBe(true)
    expect(await confirmDesktopQuit(hidden, { restart: true }, sandbox)).toBe(false)
    expect(native.prompts).toHaveLength(2)
    for (const prompt of native.prompts)
      expect(prompt.message).toBe('Windows 沙盒正在安装或修复，请等操作完成后再试。')
  })

  it('preserves the installation warning and asks before interrupting a sandbox command on restart', async () => {
    const sandbox = { maintaining: false, active: true }
    expect(await confirmDesktopQuit(host, { reason: 'installation' }, sandbox)).toBe(false)
    expect(native.prompts[0]).toMatchObject({ message: '退出 Lexora 并继续安装？', buttons: ['取消', '退出并继续'], cancelId: 0, defaultId: 0 })
    const inactive = { ...host, isBusy: async () => false }
    expect(await confirmDesktopQuit(inactive, { restart: true }, sandbox)).toBe(false)
    expect(native.prompts[1]).toMatchObject({ buttons: ['取消', '重启'], cancelId: 0, defaultId: 0 })
    native.response = 1
    expect(await confirmDesktopQuit(host, { restart: true }, sandbox)).toBe(true)
  })

  it('does not apply the Windows guard to a normal quit, a session end or another platform’s restart', async () => {
    const sandbox = { maintaining: true, active: true }
    expect(await confirmDesktopQuit(host, {}, sandbox)).toBe(true)
    expect(await confirmDesktopQuit(host, { reason: 'session_end' }, sandbox)).toBe(true)
    expect(await confirmDesktopQuit(host, { restart: true })).toBe(true)
    expect(native.prompts).toEqual([])
  })
})
