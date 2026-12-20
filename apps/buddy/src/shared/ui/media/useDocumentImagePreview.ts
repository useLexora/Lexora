import type { ImagePreviewItem } from '@buddy-shared/files/imagePreview'
import type { BuddyLocale } from '@/i18n/buddyI18n'
import { imagePreviewItem } from '@buddy-shared/files/imagePreview'
import { provide, shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'
import { remoteImagePromptKey } from '@/shared/ui/markdown/markdownImage'

export function useDocumentImagePreview(language: () => BuddyLocale) {
  const { t } = useBuddyI18n(language)
  const preview = shallowRef<ImagePreviewItem | null>(null)

  provide(remoteImagePromptKey, (placeholder, src, alt) => {
    const item = imagePreviewItem(src)
    if (item?.origin !== 'remote' || placeholder.closest('button, summary'))
      return
    const button = placeholder.ownerDocument.createElement('button')
    button.type = 'button'
    button.className = 'buddy-remote-image-trigger'
    button.ariaHasPopup = 'dialog'
    button.textContent = [t('desktop.imagePreview.loadRemote'), new URL(src).hostname].join(' · ')
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      preview.value = { ...item, alt }
    })
    const target = placeholder.closest('a') ?? placeholder
    target.after(button)
    return () => button.remove()
  })

  function documentImage(element: EventTarget | null) {
    const target = element as HTMLImageElement | null
    if (target?.tagName !== 'IMG' || !target.matches('.desktop-markdown-image, .buddy-markdown-html-img, .skill-files__image img') || target.closest('a, button, summary'))
      return
    const item = imagePreviewItem(target.currentSrc || target.src)
    if (item)
      return { image: target, item }
  }

  function prepareImage(event: Event) {
    const target = documentImage(event.target)
    if (!target)
      return
    const { image } = target
    image.tabIndex = 0
    image.role = 'button'
    image.ariaHasPopup = 'dialog'
    image.ariaLabel = t('desktop.imagePreview.open', { name: image.alt || 'image' })
  }

  function openImage(event: MouseEvent | KeyboardEvent) {
    if (event.defaultPrevented || ('key' in event && !['Enter', ' '].includes(event.key)))
      return
    const target = documentImage(event.target)
    if (!target)
      return
    const { image, item } = target
    event.preventDefault()
    event.stopPropagation()
    image.focus({ preventScroll: true })
    preview.value = { ...item, alt: image.alt }
  }

  return { preview, prepareImage, openImage }
}
