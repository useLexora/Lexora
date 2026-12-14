// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { prepareContentWindow } from '../contentWindowDocument'

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  vi.restoreAllMocks()
})

function openChild(kind: 'context' | 'task' = 'task') {
  const frame = document.body.appendChild(document.createElement('iframe'))
  const child = frame.contentWindow!
  const prepared = prepareContentWindow(child, kind, 'item', 'Title')
  cleanup.push(() => {
    prepared.dispose()
    frame.remove()
  })
  return { doc: child.document, ...prepared }
}

it('permits only extension frames in resource windows and no frames in task windows', () => {
  for (const kind of ['context', 'task'] as const) {
    const { doc } = openChild(kind)
    const policy = doc.head.querySelector('meta')!.content
    if (kind === 'context') {
      const source = doc.querySelector('script')!.textContent!
      const hash = `'sha256-${createHash('sha256').update(source).digest('base64')}'`
      expect(policy).toContain(`script-src ${hash};`)
      expect(readFileSync('index.html', 'utf8')).toContain(`script-src 'self' ${hash};`)
    }
    else {
      expect(policy).toContain('script-src \'none\'')
      expect(doc.querySelector('script')).toBeNull()
    }
    expect(policy).toContain(kind === 'context' ? 'frame-src lexora-extension:;' : 'frame-src \'none\';')
  }
})

it('propagates a style edit to each window without rereading unrelated sheets', async () => {
  const changed = document.head.appendChild(document.createElement('style'))
  const untouched = document.head.appendChild(document.createElement('style'))
  changed.textContent = '.a{}'
  untouched.textContent = '.b{}'
  cleanup.push(() => {
    changed.remove()
    untouched.remove()
  })
  const children = [openChild(), openChild()]
  const read = vi.spyOn(untouched, 'textContent', 'get')
  changed.firstChild!.nodeValue = '.updated{}'
  await Promise.resolve()
  for (const { doc } of children)
    expect(Array.from(doc.head.querySelectorAll('style'), style => style.textContent)).toEqual(['.updated{}', '.b{}'])
  expect(read).not.toHaveBeenCalled()
})

it('keeps the cascade order and copy identity across batched subtree moves, edits and removals', async () => {
  const group = document.createElement('div')
  const nested = document.createElement('div')
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => {
    const style = document.createElement('style')
    style.textContent = `.${name}{}`
    return style
  })
  nested.append(b, c)
  group.append(a, nested)
  document.head.append(group)
  cleanup.push(() => group.remove())
  const children = [openChild(), openChild()]
  const copies = children.map(({ doc }) => Array.from(doc.head.querySelectorAll('style')))
  const locals = children.map(({ doc }) => doc.head.appendChild(doc.createElement('style')))
  group.prepend(nested)
  nested.prepend(c)
  group.insertBefore(d, a)
  a.textContent = '.edited{}'
  await Promise.resolve()
  for (const [i, { doc }] of children.entries()) {
    const actual = Array.from(doc.head.querySelectorAll('style'))
    expect(actual.map(node => node.textContent)).toEqual(['.c{}', '.b{}', '.d{}', '.edited{}', ''])
    expect(actual[0]).toBe(copies[i][2])
    expect(actual[1]).toBe(copies[i][1])
    expect(actual[3]).toBe(copies[i][0])
    expect(actual[4]).toBe(locals[i])
  }
  nested.remove()
  const replacement = document.createElement('div')
  replacement.append(b)
  group.prepend(replacement)
  await Promise.resolve()
  for (const { doc } of children)
    expect(Array.from(doc.head.querySelectorAll('style'), node => node.textContent)).toEqual(['.b{}', '.d{}', '.edited{}', ''])
})

it('mirrors stylesheet URL, rel membership and media without importing scripts or source attributes', async () => {
  const base = document.createElement('base')
  base.href = 'https://example.invalid/assets/'
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = 'one.css'
  link.media = 'print'
  link.setAttribute('onload', 'void 0')
  const script = document.createElement('script')
  script.type = 'application/json'
  document.head.append(base, link, script)
  cleanup.push(() => [base, link, script].forEach(node => node.remove()))
  const { doc } = openChild()
  expect(doc.compatMode).toBe('CSS1Compat')
  const first = doc.head.firstElementChild as HTMLMetaElement
  expect(first.httpEquiv).toBe('Content-Security-Policy')
  expect(first.content).toContain('script-src \'none\'')
  expect(doc.querySelector('base, script, [onload]')).toBeNull()
  const copy = doc.head.querySelector('link')!
  expect([copy.href, copy.rel, copy.media]).toEqual(['https://example.invalid/assets/one.css', 'stylesheet', 'print'])
  base.href = 'https://example.invalid/themes/'
  await Promise.resolve()
  expect(copy.href).toBe('https://example.invalid/themes/one.css')
  link.href = 'two.css'
  link.removeAttribute('media')
  await Promise.resolve()
  expect(copy.href).toBe('https://example.invalid/themes/two.css')
  expect(copy.hasAttribute('media')).toBe(false)
  link.rel = 'preload'
  await Promise.resolve()
  expect(doc.head.querySelector('link')).toBeNull()
  link.href = 'new.css'
  link.rel = 'stylesheet'
  await Promise.resolve()
  expect(doc.head.querySelector('link')!.href).toBe('https://example.invalid/themes/new.css')
})

it('shares live theme and sheet updates until the last subscriber leaves, then seeds a fresh subscriber', async () => {
  const html = document.documentElement
  const sheet = document.head.appendChild(document.createElement('style'))
  const keys = ['dir', 'lang', 'class', 'style', 'data-buddy-theme', 'data-buddy-theme-id', 'data-private']
  const previous = keys.map(key => html.getAttribute(key))
  cleanup.push(() => {
    sheet.remove()
    keys.forEach((key, i) => {
      if (previous[i] !== null)
        html.setAttribute(key, previous[i]!)
      else html.removeAttribute(key)
    })
  })
  const first = openChild()
  html.lang = 'zh-CN'
  html.dir = 'rtl'
  html.className = 'needs-contrast'
  html.style.setProperty('--color', 'red')
  html.dataset.buddyTheme = 'dark'
  html.dataset.buddyThemeId = 'night'
  html.dataset.private = 'host only'
  sheet.textContent = '.one{}'
  const second = openChild()
  for (const { doc, root } of [first, second]) {
    const el = doc.documentElement
    expect([el.lang, el.dir, el.className, el.style.getPropertyValue('--color'), el.dataset.buddyThemeId]).toEqual(['zh-CN', 'rtl', 'needs-contrast', 'red', 'night'])
    expect(root.parentElement!.classList.contains('is-dark')).toBe(true)
    expect(el.hasAttribute('data-private')).toBe(false)
    expect(doc.head.querySelector('style')!.textContent).toBe('.one{}')
  }
  first.dispose()
  delete html.dataset.buddyTheme
  html.removeAttribute('dir')
  sheet.textContent = '.two{}'
  await Promise.resolve()
  expect(first.doc.documentElement.dir).toBe('rtl')
  expect(first.doc.head.querySelector('style')!.textContent).toBe('.one{}')
  expect(second.root.parentElement!.classList.contains('is-dark')).toBe(false)
  expect(second.doc.documentElement.hasAttribute('dir')).toBe(false)
  expect(second.doc.head.querySelector('style')!.textContent).toBe('.two{}')
  second.dispose()
  sheet.textContent = '.three{}'
  const third = openChild()
  second.dispose()
  expect(third.doc.head.querySelector('style')!.textContent).toBe('.three{}')
  sheet.textContent = '.four{}'
  await Promise.resolve()
  expect(second.doc.head.querySelector('style')!.textContent).toBe('.two{}')
  expect(third.doc.head.querySelector('style')!.textContent).toBe('.four{}')
})
