import type { DownloadItem } from 'electron'
import { Buffer } from 'node:buffer'
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, parse } from 'node:path'

export function writableDownloadDirectory(directory: string): boolean {
  if (!isAbsolute(directory))
    return false
  try {
    accessSync(directory, constants.W_OK)
    return statSync(directory).isDirectory()
  }
  catch {
    return false
  }
}

function safeFilename(filename: string) {
  return !!filename && !/^[. ]|[. ]$|[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(filename)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(filename)
    && Buffer.byteLength(filename) <= 240
}

function reserve(directory: string, filename: string) {
  const { name, ext } = parse(filename)
  for (let i = 0; i < 1000; i++) {
    const path = join(directory, i ? `${name} (${i})${ext}` : filename)
    try {
      const fd = openSync(path, 'wx', 0o600)
      try {
        const original = fstatSync(fd, { bigint: true })
        return {
          path,
          release() {
            try {
              const file = lstatSync(path, { bigint: true })
              if (file.dev === original.dev && file.ino === original.ino && file.birthtimeNs === original.birthtimeNs && file.size === 0n)
                unlinkSync(path)
            }
            catch {}
          },
        }
      }
      finally { closeSync(fd) }
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        break
    }
  }
}

export function prepareBrowserDownload(item: DownloadItem, directory: string, ask: boolean) {
  const filename = item.getFilename()
  const usable = writableDownloadDirectory(directory) && safeFilename(filename)
  if (usable && !ask) {
    const target = reserve(directory, filename)
    if (target) {
      try {
        item.setSavePath(target.path)
        item.once('done', (_event, status) => {
          if (status !== 'completed')
            target.release()
        })
        return
      }
      catch { target.release() }
    }
  }
  item.setSaveDialogOptions({ properties: ['showOverwriteConfirmation'], ...(usable ? { defaultPath: join(directory, filename) } : {}) })
}
