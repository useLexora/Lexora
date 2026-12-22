import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { isAbsolutePath } from '@buddy-shared/runtime/apiValidation'

export function documentLinkPath(documentPath: string, href: string): string | null {
  if (isDocumentRelativePath(href))
    return documentRelativePath(documentPath, href)
  const path = localFileLinkPath(href)
  return path && isAbsolutePath(path) && !/^[\\/]{2}/.test(path) ? path : null
}

export function isDocumentRelativePath(src: string): boolean {
  return !/^[a-z][a-z\d+.-]*:/i.test(src) && !/^[#?/\\]/.test(src)
}

export function documentRelativePath(documentPath: string, src: string): string | null {
  if (!isDocumentRelativePath(src))
    return null
  let relative: string
  try {
    relative = decodeURIComponent(src.split(/[?#]/, 1)[0]!)
  }
  catch { return null }
  if (!relative || relative.includes('\0') || /^(?:[\\/]|[a-z]:[\\/])/i.test(relative))
    return null

  const windowsRoot = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])/i.exec(documentPath)?.[0]
  const separator = windowsRoot && documentPath.includes('\\') ? '\\' : '/'
  const root = windowsRoot?.replace(/[\\/]/g, separator) ?? (documentPath.startsWith('/') ? '/' : '')
  const segments = documentPath.slice(root.length).split(windowsRoot ? /[\\/]/ : /\//).filter(Boolean)
  segments.pop()
  for (const part of relative.split(/[\\/]/)) {
    if (part === '' || part === '.')
      continue
    if (part !== '..') {
      segments.push(part)
      continue
    }
    if (!segments.length)
      return null
    segments.pop()
  }
  return segments.length ? `${root}${segments.join(separator)}` : null
}
