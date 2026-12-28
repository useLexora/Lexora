import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTemporaryDirectory } from '@buddy-tests/temporaryDirectories'
import { expect, it } from 'vitest'
import { syncLinuxAppIcon } from '../linuxAppIcon'

async function fixture() {
  const root = await createTemporaryDirectory('lexora-app-icon-')
  const executable = '/opt/lexora-buddy/lexora-buddy'
  const entry = `[Desktop Entry]\nType=Application\nName=Lexora Buddy\nIcon=lexora-buddy\nExec=${executable} %U\nStartupWMClass=Lexora\n`
  const options = {
    source: join(root, 'package.desktop'),
    destination: join(root, 'applications', 'app.desktop'),
    desktop: join(root, 'shortcut.desktop'),
    icon: '/home/test user/lexora-buddy-minimal.png',
    executable,
  }
  await writeFile(options.source, entry)
  return { entry, options }
}

it('refreshes the launcher from the upgraded package and restores only its own icon on the desktop', async () => {
  const { entry, options } = await fixture()
  const shortcut = entry.replace('Name=Lexora Buddy', 'Name=My shortcut')
  await writeFile(options.desktop, shortcut)
  await syncLinuxAppIcon(options)
  expect(await readFile(options.destination, 'utf8')).toContain(`Icon=${options.icon}`)
  expect(await readFile(options.desktop, 'utf8')).toContain(`Icon=${options.icon}`)
  const upgrade = `${entry}Categories=Utility;\n`
  await writeFile(options.source, upgrade)
  await syncLinuxAppIcon(options)
  const updated = await readFile(options.destination, 'utf8')
  expect(updated).toContain(`TryExec=${options.executable}`)
  expect(updated).toContain(`Icon=${options.icon}`)
  expect(updated).toContain('Categories=Utility;')
  expect(await readFile(options.source, 'utf8')).toBe(upgrade)
  await syncLinuxAppIcon({ ...options, icon: null })
  await expect(access(options.destination)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(options.desktop, 'utf8')).toBe(shortcut)
})

it('preserves user overrides and unrelated shortcuts on apply and reset', async () => {
  const { entry, options } = await fixture()
  const other = entry.replace(options.executable, '/opt/other')
  await writeFile(options.desktop, other)
  await syncLinuxAppIcon(options)
  expect(await readFile(options.desktop, 'utf8')).toBe(other)
  const edited = (await readFile(options.destination, 'utf8')).replace(`Icon=${options.icon}`, 'Icon=personal')
  await writeFile(options.destination, edited)
  await expect(syncLinuxAppIcon({ ...options, icon: null })).rejects.toThrow('APP_ICON_ENTRY_CONFLICT')
  await writeFile(options.destination, entry)
  await expect(syncLinuxAppIcon(options)).rejects.toThrow('APP_ICON_ENTRY_CONFLICT')
  expect(await readFile(options.destination, 'utf8')).toBe(entry)
})
