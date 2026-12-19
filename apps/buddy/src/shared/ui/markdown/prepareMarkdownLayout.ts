import { classifyMarkdownImageSrc } from './safeMarkdownHtml'

const layoutCandidates = [
  '.desktop-markdown-image-status[aria-busy="true"]',
  'img.desktop-markdown-image',
  'img.buddy-markdown-html-img',
  '.buddy-chat-markdown .node-placeholder',
  '[data-node-type="code_block"] > .node-content:empty',
  '[data-markstream-mermaid]:is([data-markstream-mode="fallback"], [data-markstream-mode="pending"])',
].join(',')

export function prepareMarkdownLayout(view: HTMLElement, anchorRow?: HTMLElement): boolean {
  const candidates = (anchorRow ?? view).querySelectorAll<HTMLElement>(layoutCandidates)
  if (!candidates.length)
    return true
  const bounds = view.getBoundingClientRect()
  let ready = true
  for (const element of candidates) {
    const image = element.tagName === 'IMG' ? element as HTMLImageElement : null
    if (image?.hasAttribute('src') && image.complete)
      continue
    const rect = element.getBoundingClientRect()
    if (rect.top > bounds.bottom)
      continue
    if (rect.bottom < bounds.top) {
      if (!anchorRow || (!image && !element.classList.contains('desktop-markdown-image-status')))
        continue
      if (image?.loading === 'lazy' && classifyMarkdownImageSrc(image.src) === 'local-protocol')
        image.loading = 'eager'
    }
    if (!anchorRow)
      return false
    ready = false
  }
  return ready
}
