import type { NativeImage } from 'electron'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { app, shell } from 'electron'
import { resolveBuddyProcessControl } from '../../../platform/native/nativeHost'
import { isMissing } from '../../../platform/storage/storageFiles'
import { isAppIconExport } from './appIconLibrary'

// electron-builder 的 NSIS UUID v5，沿用已发布的 desktopName，不能随品牌名变化。
const uninstallKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\f478ee53-2827-5eb1-aeaf-c15686722a17'

function isManagedIcon(path: string) {
  return /\\device\\app-icon\\[^\\]+\.ico$/i.test(path) && isAppIconExport(win32.basename(path).toLowerCase())
}

export function encodeWindowsIcon(image: NativeImage) {
  const sizes = [16, 20, 24, 28, 32, 36, 40, 44, 48, 64, 128, 256]
  const header = Buffer.alloc(6 + sizes.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  const frames = sizes.map((size, i) => {
    const frame = image.resize({ width: size, height: size, quality: 'best' }).toPNG()
    const entry = 6 + i * 16
    header[entry] = header[entry + 1] = size === 256 ? 0 : size
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(frame.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += frame.length
    return frame
  })
  return Buffer.concat([header, ...frames])
}

function samePath(a: string, b: string) {
  return win32.relative(a, b) === ''
}

export function isManagedShortcut(link: Electron.ShortcutDetails, executable: string, appId: string) {
  return samePath(link.target, executable)
    && (!link.appUserModelId || link.appUserModelId === appId)
    && !link.iconIndex
    && (!link.icon || samePath(link.icon, executable) || isManagedIcon(link.icon))
}

async function updateShortcut(path: string, icon: string | null, appId: string) {
  const stat = await lstat(path).catch((error) => {
    if (!isMissing(error))
      throw error
  })
  if (!stat?.isFile())
    return
  const link = shell.readShortcutLink(path)
  if (!isManagedShortcut(link, process.execPath, appId))
    return
  const target = icon ?? process.execPath
  const changed = !samePath(link.icon || process.execPath, target)
  if (changed && !shell.writeShortcutLink(path, 'update', { target: link.target, icon: target, iconIndex: 0 }))
    throw new Error('APP_ICON_SHORTCUT_FAILED')
  return { path, changed }
}

async function refreshShortcuts(paths: string[]) {
  const helper = resolveBuddyProcessControl({ appPath: app.getAppPath(), isPackaged: true, resourcesPath: process.resourcesPath })
  if (!helper)
    throw new Error('APP_ICON_SYSTEM_UNAVAILABLE')
  await promisify(execFile)(helper, ['--refresh-shortcut-icons', ...paths], { windowsHide: true, timeout: 5000 })
}

async function updateInstalledApp(icon: string | null) {
  const root = process.env.SystemRoot
  if (!root || !win32.isAbsolute(root))
    throw new Error('APP_ICON_SYSTEM_UNAVAILABLE')
  const reg = join(root, 'System32', 'reg.exe')
  const run = (args: string[]) => promisify(execFile)(reg, args, { windowsHide: true, timeout: 4000 })
  const { stdout } = await run(['query', uninstallKey, '/v', 'DisplayIcon'])
  const current = /REG_SZ\s+(\S.*),0\s*$/i.exec(stdout)?.[1]
  const target = icon ?? process.execPath
  if (!current || samePath(current, target) || (!samePath(current, process.execPath) && !isManagedIcon(current)))
    return
  await run(['add', uninstallKey, '/v', 'DisplayIcon', '/t', 'REG_SZ', '/d', `${target},0`, '/f'])
}

interface WindowsIconOptions {
  desktop: string
  appData: string
  name: string
  appId: string
  installed: boolean
  icon: string | null
  refresh: boolean
}

export async function syncWindowsAppIcon(options: WindowsIconOptions) {
  const { desktop, appData, name, appId, icon } = options
  const programs = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  const pinned = join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
  const paths = [
    join(desktop, `${name}.lnk`),
    join(programs, `${name}.lnk`),
    join(programs, 'lexora-buddy.lnk'),
    join(pinned, `${name}.lnk`),
    join(pinned, 'lexora-buddy.lnk'),
  ]
  const results = await Promise.allSettled(paths.map(path => updateShortcut(path, icon, appId)))
  const links = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
  if (links.length && (options.refresh || links.some(link => link.changed)))
    await refreshShortcuts(links.map(link => link.path))
  if (options.installed)
    await updateInstalledApp(icon)
  const failure = results.find(result => result.status === 'rejected')
  if (failure)
    throw failure.reason
}
