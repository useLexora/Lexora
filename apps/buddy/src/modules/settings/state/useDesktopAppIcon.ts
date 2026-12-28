import type { AppIconChange, AppIconId, AppIconSnapshot, CustomAppIconId } from '@buddy-electron/shared/desktopAppIcon'
import { APP_ICON_SIZE, CUSTOM_APP_ICON_LIMIT, isCustomAppIcon } from '@buddy-electron/shared/desktopAppIcon'
import { detectSupportedImageMime } from '@buddy-shared/images/imageSignature'
import { computed, onBeforeUnmount, onMounted, shallowRef } from 'vue'
import { requireDesktopApi } from '@/platform/desktop/desktopApi'

async function readAppIcon(file: File) {
  if (!/\.(?:png|jpe?g|webp|ico)$/i.test(file.name) || file.size > 8 * 1024 * 1024)
    throw new Error('INVALID_APP_ICON')
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  const type = detectSupportedImageMime(header)
  const ico = header[0] === 0 && header[1] === 0 && header[2] === 1 && header[3] === 0
  if (!ico && (!type || type === 'image/gif'))
    throw new Error('INVALID_APP_ICON')
  const bitmap = await createImageBitmap(file)
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = APP_ICON_SIZE
    const context = canvas.getContext('2d')
    if (!context || !side)
      throw new Error('INVALID_APP_ICON')
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, APP_ICON_SIZE, APP_ICON_SIZE)
    return canvas.toDataURL('image/png')
  }
  finally {
    bitmap.close()
  }
}

function useAppIconSource() {
  const snapshot = shallowRef<AppIconSnapshot>()
  const busy = shallowRef(false)
  const error = shallowRef<'readFailed' | 'invalid' | 'limit' | 'saveFailed'>()
  let disposed = false
  onBeforeUnmount(() => {
    disposed = true
  })

  async function load() {
    if (busy.value)
      return
    busy.value = true
    error.value = undefined
    try {
      snapshot.value = await requireDesktopApi().settings.getAppIcon()
    }
    catch { error.value = 'readFailed' }
    finally { busy.value = false }
  }
  onMounted(load)

  async function save(change: AppIconChange) {
    if (!snapshot.value || busy.value)
      return
    error.value = undefined
    busy.value = true
    try {
      snapshot.value = await requireDesktopApi().settings.setAppIcon(change)
    }
    catch { error.value = 'saveFailed' }
    finally { busy.value = false }
  }

  async function readImages(files?: FileList | null) {
    if (!files?.length || !snapshot.value || busy.value)
      return
    const count = snapshot.value.icons.filter(icon => isCustomAppIcon(icon.id)).length
    if (count + files.length > CUSTOM_APP_ICON_LIMIT) {
      error.value = 'limit'
      return
    }
    const images: string[] = []
    error.value = undefined
    busy.value = true
    try {
      for (const file of Array.from(files)) {
        images.push(await readAppIcon(file))
        if (disposed)
          return
      }
    }
    catch {
      error.value = 'invalid'
      return
    }
    finally { busy.value = false }
    return images
  }

  return { snapshot, busy, error, load, save, readImages }
}

export function useDesktopAppIcon() {
  const { snapshot, busy, error, load, save, readImages } = useAppIconSource()

  function select(id: AppIconId) {
    if (id !== snapshot.value?.selected || snapshot.value.warning)
      return save({ action: 'select', id })
    error.value = undefined
  }

  function remove(id: CustomAppIconId) {
    return save({ action: 'remove', id })
  }

  async function upload(files?: FileList | null) {
    const images = await readImages(files)
    if (images)
      await save({ action: 'import', images })
  }

  return { snapshot, busy, error, load, select, remove, upload }
}

export function useAppIconDraft() {
  const { snapshot: saved, busy, error, load, save, readImages } = useAppIconSource()
  const choice = shallowRef<AppIconId>()
  const image = shallowRef<string>()
  const draftId: CustomAppIconId = 'custom-draft'
  const restartPreview = shallowRef<string | null>(null)
  const snapshot = computed(() => {
    const current = saved.value
    if (!current)
      return
    const icons = image.value ? [...current.icons, { id: draftId, preview: image.value }] : current.icons
    const selected = choice.value ?? current.selected
    return { ...current, selected, icons, restartRequired: selected !== current.active }
  })

  function select(id: AppIconId) {
    choice.value = id
    error.value = undefined
  }

  async function upload(files: FileList) {
    const images = await readImages(files)
    if (images) {
      image.value = images[0]
      select(draftId)
    }
  }

  async function commit() {
    const id = choice.value
    if (!id || id === saved.value?.selected)
      return true
    if (id === draftId && image.value)
      await save({ action: 'import', images: [image.value] })
    else
      await save({ action: 'select', id })
    if (error.value)
      return false
    const current = saved.value
    restartPreview.value = current?.restartRequired ? current.icons.find(icon => icon.id === current.selected)?.preview ?? null : null
    choice.value = undefined
    image.value = undefined
    return true
  }

  return { snapshot, busy, error, load, select, upload, commit, restartPreview }
}

export type AppIconDraft = ReturnType<typeof useAppIconDraft>
