import { browserMenuLabels } from './browserPageMenu'

export const DETACHED_TOOLBAR_HEIGHT = 44

export function detachedBrowserToolbar(language: keyof typeof browserMenuLabels, finding: boolean) {
  const text = browserMenuLabels[language]
  const controls = finding
    ? `<form method="get" target="_blank" action="about:blank" autocomplete="off">
         <input autofocus type="text" name="q" maxlength="2048" spellcheck="false" aria-label="${text.find}" placeholder="${text.find}">
         <output aria-live="polite"></output>
         <button name="direction" value="next" title="${text.next}" aria-label="${text.next}">↓</button>
         <button name="direction" value="previous" title="${text.previous}" aria-label="${text.previous}">↑</button>
         <a target="_blank" href="about:blank?close" title="${text.close}" aria-label="${text.close}">×</a>
       </form>`
    : `<nav>
         <a target="_blank" href="about:blank?back" title="${text.back}" aria-label="${text.back}">←</a>
         <a target="_blank" href="about:blank?forward" title="${text.forward}" aria-label="${text.forward}">→</a>
         <a target="_blank" href="about:blank?reload" title="${text.reload}" aria-label="${text.reload}">↻</a>
         <a class="address" target="_blank" href="about:blank?address" title="${text.address}">${text.address}</a>
         <a class="return" target="_blank" href="about:blank?return" title="${text.return}">${text.return}</a>
       </nav>`
  const document = `<!doctype html><html lang="${language}"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action about:; base-uri 'none'">
    <style>
      :root { color-scheme: light dark; font: 13px system-ui, sans-serif }
      body { margin: 0; overflow: hidden }
      nav, form { display: flex; height: ${DETACHED_TOOLBAR_HEIGHT}px; box-sizing: border-box; gap: 4px; align-items: center; padding: 6px }
      a, button, input { padding: 0 8px; height: 32px; line-height: 32px; border-radius: 6px; border: 0; text-align: center; color: inherit; font-size: 18px; cursor: pointer; text-decoration: none; background: transparent }
      a:hover, button:hover { background: color-mix(in srgb, CanvasText 12%, transparent) }
      .address, .return, input { font: inherit; line-height: 32px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
      input, .address { flex: 1; min-width: 0; background: color-mix(in srgb, CanvasText 7%, transparent) }
      input { text-align: start; cursor: text }
      .return { max-width: 45% }
      output { font-variant-numeric: tabular-nums }
    </style></head><body>${controls}</body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(document)}`
}
