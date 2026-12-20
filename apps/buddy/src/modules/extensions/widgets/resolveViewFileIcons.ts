import { z } from 'zod'
import { resolveResourceIcon } from '@/shared/ui/file-icon'

const resources = z.array(z.object({
  path: z.string().min(1).max(4096),
  kind: z.enum(['file', 'directory']),
  expanded: z.boolean().optional(),
}).strict()).max(128)

const builtinImages = new Map<string, Promise<string | null>>()

async function loadBuiltin(url: string) {
  const response = await fetch(url)
  if (!response.ok)
    throw new Error('EXTENSION_ICON_UNAVAILABLE')
  const image = await response.blob()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = reject
    reader.readAsDataURL(image)
  })
}

export function resolveViewFileIcons(input: unknown) {
  return Promise.all(resources.parse(input).map((resource) => {
    const { url, fallbackUrl } = resolveResourceIcon(resource)
    if (url !== fallbackUrl)
      return url
    let image = builtinImages.get(url)
    if (!image) {
      image = loadBuiltin(url).catch(() => {
        builtinImages.delete(url)
        return null
      })
      builtinImages.set(url, image)
    }
    return image
  }))
}
