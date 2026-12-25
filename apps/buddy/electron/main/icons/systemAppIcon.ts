import type { NativeImage } from 'electron'
import type { Buffer } from 'node:buffer'
import type { BuddyRuntimePaths } from '../paths'
import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { app } from 'electron'
import { isMissing } from '../../../platform/storage/storageFiles'
import { isAppIconExport } from './appIconLibrary'
import { syncLinuxAppIcon } from './linuxAppIcon'
import { syncMacosAppIcon } from './macosAppIcon'
import { encodeWindowsIcon, syncWindowsAppIcon } from './windowsAppIcon'

async function exportIcon(path: string, bytes: Buffer) {
  try {
    const info = await lstat(path)
    if (info.isFile() && info.size === bytes.length && bytes.equals(await readFile(path)))
      return false
  }
  catch (error) {
    if (!isMissing(error))
      throw error
  }
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
    return true
  }
  finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function syncSystemAppIcon(paths: BuddyRuntimePaths, directory: string, key: string, image: NativeImage | null) {
  const extension = process.platform === 'win32' ? 'ico' : 'png'
  const files = (await readdir(directory)).filter(isAppIconExport)
  if (!image && !files.length)
    return
  const icon = image ? join(directory, `lexora-buddy-${key}.${extension}`) : null
  const exported = image && icon ? await exportIcon(icon, extension === 'ico' ? encodeWindowsIcon(image) : image.toPNG()) : false

  if (process.platform === 'linux') {
    const dataHome = process.env.XDG_DATA_HOME
    const data = dataHome && isAbsolute(dataHome) ? dataHome : join(app.getPath('home'), '.local', 'share')
    const entry = `${paths.desktopName}.desktop`
    await syncLinuxAppIcon({
      source: join('/usr/share/applications', entry),
      destination: join(data, 'applications', entry),
      desktop: join(app.getPath('desktop'), entry),
      executable: process.execPath,
      icon,
    })
  }
  else if (process.platform === 'win32') {
    const metadata = JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'))
    await syncWindowsAppIcon({
      appData: app.getPath('appData'),
      desktop: app.getPath('desktop'),
      name: paths.appName,
      appId: paths.desktopName,
      installed: metadata.desktopDistribution?.format === 'nsis',
      refresh: exported || files.some(name => join(directory, name) !== icon),
      icon,
    })
  }
  else if (process.platform === 'darwin') {
    await syncMacosAppIcon(paths.desktopName, icon, image)
  }
  for (const name of files) {
    const path = join(directory, name)
    if (path !== icon)
      await unlink(path)
  }
  return icon
}
