import type { NativeImage } from 'electron'
import type { AppIconId, AppIconSnapshot, CustomAppIconId } from '../../shared/desktopAppIcon'
import type { BuddyRuntimePaths } from '../paths'
import type { AppIconLibrary } from './appIconLibrary'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { app, nativeImage } from 'electron'
import { isMissing, readStorageJson, writeStorageJson } from '../../../platform/storage/storageFiles'
import { isPngSignature } from '../../../shared/images/imageSignature'
import { APP_ICON_PRESETS, APP_ICON_SIZE, CUSTOM_APP_ICON_LIMIT, isCustomAppIcon } from '../../shared/desktopAppIcon'
import { appIconPresets, desktopIcons } from '../app/desktopIcons'
import { appIconChange, customIconId, savedAppIcons, withoutAppIcon } from './appIconLibrary'
import { syncSystemAppIcon } from './systemAppIcon'

function decodeIcon(bytes: Buffer): NativeImage {
  if (bytes.length < 33 || bytes.length > 1_500_000 || !isPngSignature(bytes) || bytes.toString('ascii', 12, 16) !== 'IHDR'
    || bytes.readUInt32BE(16) !== APP_ICON_SIZE || bytes.readUInt32BE(20) !== APP_ICON_SIZE) {
    throw new Error('INVALID_APP_ICON')
  }
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty() || image.getSize().width !== APP_ICON_SIZE || image.getSize().height !== APP_ICON_SIZE)
    throw new Error('INVALID_APP_ICON')
  return image
}

function preview(image: NativeImage, size = 192) {
  return image.resize({ width: size, height: size, quality: 'best' }).toDataURL()
}

export class DesktopAppIconService {
  readonly #paths: BuddyRuntimePaths
  readonly #directory: string
  readonly #preferencePath: string
  readonly #defaults: { app: string, tray: string }
  readonly #previews = new Map<AppIconId, string>()
  #active: AppIconId = 'default'
  #library: AppIconLibrary = { id: 'default', custom: [] }
  #warning?: AppIconSnapshot['warning']
  #saving = false
  #configured = false
  #activePreview?: string
  #systemIcon?: string | null

  constructor(paths: BuddyRuntimePaths) {
    this.#paths = paths
    this.#directory = join(paths.lexoraHome, 'device', 'app-icon')
    this.#preferencePath = join(this.#directory, 'selection.json')
    this.#defaults = desktopIcons[paths.profile]
  }

  get systemIcon() {
    return this.#systemIcon
  }

  get activePreview() {
    return this.#activePreview
  }

  get path() {
    return this.usesDefault ? this.#defaults.app : this.#iconPath(this.#active)
  }

  get trayPath() {
    if (this.usesDefault)
      return this.#defaults.tray
    if (process.platform === 'win32' && this.#systemIcon)
      return this.#systemIcon
    return this.path
  }

  get usesDefault() {
    return this.#active === 'default'
  }

  async initialize({ isSmokeTest, inheritClassic }: { isSmokeTest: boolean, inheritClassic: boolean }, report: (error: unknown) => void) {
    try {
      const raw = await readStorageJson(this.#preferencePath, 4096)
      if (raw === null) {
        if (!inheritClassic)
          return
        await this.#save({ id: 'classic', custom: [] }, 'upgrade')
      }
      else {
        this.#configured = true
        this.#library = savedAppIcons.parse(raw)
      }
    }
    catch (error) {
      this.#warning = 'load'
      report(error)
      return
    }
    let image: NativeImage | null = null
    const { id } = this.#library
    if (id !== 'default') {
      try {
        const selected = await this.#readIcon(id)
        this.#activePreview = preview(selected, 48)
        this.#active = id
        image = selected
      }
      catch (error) {
        this.#library.id = 'default'
        this.#warning = 'load'
        report(error)
      }
    }
    try {
      app.dock?.setIcon(image ?? this.#defaults.app)
      if (app.isPackaged && this.#paths.profile === 'stable' && !isSmokeTest)
        this.#systemIcon = await syncSystemAppIcon(this.#paths, this.#directory, this.#active, image)
    }
    catch (error) {
      this.#warning ??= 'system'
      report(error)
    }
    try {
      await this.#cleanImports()
    }
    catch (error) {
      this.#warning ??= 'cleanup'
      report(error)
    }
  }

  async snapshot(): Promise<AppIconSnapshot> {
    const { id: selected, custom } = this.#library
    const icons: AppIconSnapshot['icons'] = []
    for (const id of [...APP_ICON_PRESETS, ...custom]) {
      if (!this.#previews.has(id)) {
        try {
          this.#previews.set(id, preview(await this.#readIcon(id)))
        }
        catch (error) {
          if (!isCustomAppIcon(id))
            throw error
        }
      }
      icons.push({ id, preview: this.#previews.get(id) ?? null })
    }
    return { configured: this.#configured, active: this.#active, selected, restartRequired: this.#active !== selected, icons, warning: this.#warning }
  }

  async update(input: unknown): Promise<AppIconSnapshot> {
    const change = appIconChange.parse(input)
    if (this.#saving)
      throw new Error('APP_ICON_BUSY')
    this.#saving = true
    try {
      if (change.action === 'import') {
        await this.#import(change.images)
      }
      else if (change.action === 'remove') {
        await this.#save(withoutAppIcon(this.#library, this.#active, change.id))
        this.#previews.delete(change.id)
        if (change.id !== this.#active) {
          await unlink(this.#iconPath(change.id)).catch((error) => {
            if (!isMissing(error))
              this.#warning = 'cleanup'
          })
        }
      }
      else {
        if (isCustomAppIcon(change.id)) {
          if (!this.#library.custom.includes(change.id))
            throw new Error('MISSING_APP_ICON')
          await this.#readIcon(change.id)
        }
        await this.#save({ ...this.#library, id: change.id })
      }
      return await this.snapshot()
    }
    finally {
      this.#saving = false
    }
  }

  async #save(next: AppIconLibrary, source: 'upgrade' | 'user' = 'user') {
    await writeStorageJson(this.#preferencePath, next)
    this.#configured = source === 'user'
    this.#library = next
    if (this.#warning === 'load')
      this.#warning = undefined
  }

  async #import(images: string[]) {
    if (this.#library.custom.length + images.length > CUSTOM_APP_ICON_LIMIT)
      throw new Error('APP_ICON_LIMIT')
    const added: CustomAppIconId[] = []
    await mkdir(this.#directory, { recursive: true, mode: 0o700 })
    try {
      for (const data of images) {
        const image = decodeIcon(Buffer.from(data.slice('data:image/png;base64,'.length), 'base64'))
        const id: CustomAppIconId = `custom-${randomUUID()}`
        await writeFile(this.#iconPath(id), image.toPNG(), { flag: 'wx', mode: 0o600 })
        added.push(id)
        this.#previews.set(id, preview(image))
      }
      await this.#save({ id: added[0]!, custom: [...this.#library.custom, ...added] })
    }
    catch (error) {
      for (const id of added) {
        this.#previews.delete(id)
        await unlink(this.#iconPath(id)).catch(() => {})
      }
      throw error
    }
  }

  #iconPath(id: AppIconId) {
    if (isCustomAppIcon(id))
      return join(this.#directory, `${id}.png`)
    return appIconPresets[id]
  }

  async #readIcon(id: AppIconId) {
    const path = this.#iconPath(id)
    if (!isCustomAppIcon(id)) {
      const image = nativeImage.createFromPath(path)
      if (image.isEmpty())
        throw new Error('INVALID_APP_ICON')
      return image
    }
    const file = await lstat(path)
    if (!file.isFile() || file.size > 1_500_000)
      throw new Error('INVALID_APP_ICON')
    return decodeIcon(await readFile(path))
  }

  async #cleanImports() {
    for (const name of await readdir(this.#directory)) {
      if (!name.endsWith('.png'))
        continue
      const result = customIconId.safeParse(name.slice(0, -4))
      if (result.success && !this.#library.custom.includes(result.data))
        await unlink(join(this.#directory, name))
    }
  }
}
