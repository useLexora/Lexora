import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isMissing } from '../../../platform/storage/storageFiles'

interface LinuxLauncher {
  source: string
  destination: string
  desktop: string
  executable: string
  icon: string | null
}

const marker = 'X-Lexora-AppIcon'

function entryValue(entry: string, key: string) {
  const start = entry.indexOf('[Desktop Entry]')
  if (start < 0)
    return undefined
  const group = entry.slice(start).split(/\n\[/, 1)[0]!
  return group.split(/\r?\n/).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1)
}

function withIcon(entry: string, icon: string | null) {
  const clean = entry.replace(/^X-Lexora-AppIcon=.*\r?\n/m, '')
  return clean.replace(/^Icon=.*$/m, () => icon ? `Icon=${icon}\n${marker}=${icon}` : 'Icon=lexora-buddy')
}

async function existing(path: string) {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 128 * 1024)
      throw new Error('APP_ICON_ENTRY_CONFLICT')
    return { content: await readFile(path, 'utf8'), mode: stat.mode & 0o777 }
  }
  catch (error) {
    if (isMissing(error))
      return null
    throw error
  }
}

async function saveEntry(path: string, content: string, previous: Awaited<ReturnType<typeof existing>>) {
  if (previous?.content === content)
    return
  if (!previous) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, content, { flag: 'wx', mode: 0o644 })
    return
  }
  const temp = join(dirname(path), `.lexora-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, content, { flag: 'wx', mode: previous.mode })
    await chmod(temp, previous.mode)
    await rename(temp, path)
  }
  finally {
    await unlink(temp).catch(() => {})
  }
}

export async function syncLinuxAppIcon(options: LinuxLauncher) {
  const { source, destination, desktop, executable } = options
  const icon = options.icon?.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r') ?? null
  const previous = await existing(destination)
  if (previous) {
    const managed = entryValue(previous.content, marker)
    if (!managed || managed !== entryValue(previous.content, 'Icon') || entryValue(previous.content, 'Exec')?.split(' ')[0] !== executable)
      throw new Error('APP_ICON_ENTRY_CONFLICT')
  }
  if (icon) {
    const installed = await readFile(source, 'utf8')
    if (entryValue(installed, 'Icon') !== 'lexora-buddy' || entryValue(installed, 'Exec')?.split(' ')[0] !== executable)
      throw new Error('APP_ICON_ENTRY_MISMATCH')
    const entry = entryValue(installed, 'TryExec') ? installed : installed.replace('[Desktop Entry]', () => `[Desktop Entry]\nTryExec=${executable}`)
    await saveEntry(destination, withIcon(entry, icon), previous)
  }
  else if (previous) {
    await unlink(destination)
  }
  const shortcut = await existing(desktop)
  if (!shortcut || entryValue(shortcut.content, 'Exec')?.split(' ')[0] !== executable)
    return
  const current = entryValue(shortcut.content, 'Icon')
  if (current === 'lexora-buddy' || (current && current === entryValue(shortcut.content, marker)))
    await saveEntry(desktop, withIcon(shortcut.content, icon), shortcut)
}
