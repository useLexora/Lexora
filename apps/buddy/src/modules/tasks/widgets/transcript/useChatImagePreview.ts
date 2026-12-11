import type { BuddyLocale } from '@/i18n/buddyI18n'
import { shallowRef } from 'vue'
import { useBuddyI18n } from '@/i18n/buddyI18n'

export function useChatImagePreview(language: () => BuddyLocale) {
  const { t } = useBuddyI18n(language)
  const preview = shallowRef<{ src: string, name: string } | null>(null)

  function transcriptImage(element: EventTarget | null) {
    const target = element as HTMLImageElement | null
    return target?.tagName === 'IMG'
      && target.matches('.desktop-markdown-image, .buddy-markdown-html-img')
      && !target.closest('a, button, summary')
      && target.naturalWidth > 0 && target.currentSrc
      ? target
      : null
  }

  function prepareImage(event: Event) {
    const image = transcriptImage(event.target)
    if (!image)
      return
    image.tabIndex = 0
    image.role = 'button'
    image.ariaHasPopup = 'dialog'
    image.ariaLabel = t('desktop.imagePreview.open', { name: image.alt || 'image.png' })
  }

  function openImage(event: MouseEvent | KeyboardEvent) {
    if (event.defaultPrevented || ('key' in event && !['Enter', ' '].includes(event.key)))
      return
    const image = transcriptImage(event.target)
    if (!image)
      return
    event.preventDefault()
    event.stopPropagation()
    image.focus({ preventScroll: true })
    preview.value = { src: image.currentSrc, name: image.alt || 'image.png' }
  }

  return { preview, prepareImage, openImage }
}
