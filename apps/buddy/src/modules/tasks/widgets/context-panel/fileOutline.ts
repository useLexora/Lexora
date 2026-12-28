import { isMarkdownFile } from '@/shared/ui/files/fileDocumentPresentation'
import { extractMarkdownHeadings } from '@/shared/ui/markdown/markdownOutline'
import ScriptOutlineWorker from './scriptOutline.worker?worker'

export interface FileSymbol {
  name: string
  kind: 'type' | 'function' | 'value' | 'heading'
  depth: number
  line: number
  column: number
  length: number
}

export function hasOutline(path: string) {
  return isMarkdownFile(path) || /\.(?:[cm]?[jt]s|[jt]sx|java)$/i.test(path)
}

function markdownOutline(text: string): FileSymbol[] {
  return extractMarkdownHeadings(text).map(heading => ({
    kind: 'heading' as const,
    name: heading.text,
    depth: heading.depth,
    line: heading.line,
    column: heading.column,
    length: heading.length,
  }))
}

async function javaOutline(text: string): Promise<FileSymbol[]> {
  const { loadDesktopMonaco } = await import('@/shared/ui/monaco/desktopMonaco')
  const { editor } = await loadDesktopMonaco()
  await editor.colorize('', 'java', {})
  const tokens = editor.tokenize(text, 'java')
  const lines = text.split('\n')
  const symbols: FileSymbol[] = []
  const scopes: boolean[] = []
  const statement: { name: string, line: number, column: number }[] = []
  for (const [i, items] of tokens.entries()) {
    for (const [j, token] of items.entries()) {
      if (/^(?:string|comment|annotation)/.test(token.type))
        continue
      const value = lines[i]!.slice(token.offset, items[j + 1]?.offset)
      for (const part of value.matchAll(/[\p{L}\p{N}_$]+|[{}();=.]/gu)) {
        const name = part[0]
        if (!['{', '}', ';'].includes(name)) {
          if (!scopes.length || scopes.at(-1))
            statement.push({ name, line: i + 1, column: token.offset + part.index + 1 })
          continue
        }
        const index = statement.findIndex(item => ['class', 'interface', 'record', 'enum'].includes(item.name))
        const type = index >= 0 && name === '{' && statement[index - 1]?.name !== '.' ? statement[index + 1] : undefined
        const paren = statement.findLastIndex(item => item.name === '(')
        const method = scopes.at(-1) && paren > 0 && name !== '}' && !statement.some(item => item.name === '=' || item.name === 'new') ? statement[paren - 1] : undefined
        const node = type ?? method
        if (node && /^[\p{L}_$]/u.test(node.name))
          symbols.push({ ...node, length: node.name.length, kind: type ? 'type' : 'function', depth: scopes.length })
        if (name === '{')
          scopes.push(!!type)
        if (name === '}')
          scopes.pop()
        statement.length = 0
      }
    }
  }
  return symbols
}

export async function readFileOutline(path: string, source: string, signal: AbortSignal): Promise<FileSymbol[]> {
  const text = source.replace(/\r\n?/g, '\n')
  if (isMarkdownFile(path))
    return markdownOutline(text)
  if (/\.java$/i.test(path))
    return javaOutline(text)
  const worker = new ScriptOutlineWorker()
  const { promise, resolve } = Promise.withResolvers<FileSymbol[]>()
  const stop = () => resolve([])
  signal.addEventListener('abort', stop, { once: true })
  try {
    worker.onmessage = ({ data }) => resolve(data)
    worker.onerror = stop
    worker.postMessage({ path, text })
    return await promise
  }
  finally {
    signal.removeEventListener('abort', stop)
    worker.terminate()
  }
}
