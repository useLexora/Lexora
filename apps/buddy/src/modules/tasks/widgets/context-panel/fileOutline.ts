import { lexer } from 'marked'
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
  return /\.(?:m(?:d|arkdown)|[cm]?[jt]s|[jt]sx|java)$/i.test(path)
}

function markdownOutline(text: string): FileSymbol[] {
  const headings: FileSymbol[] = []
  const levels: number[] = []
  let line = 1
  for (const token of lexer(text)) {
    if (token.type === 'heading') {
      while (levels.length && levels.at(-1)! >= token.depth)
        levels.pop()
      const first = token.raw.split('\n', 1)[0]!
      const column = first.indexOf(token.text) + 1
      headings.push({ kind: 'heading', name: token.text.replace(/\s+/g, ' '), depth: levels.length, line, column: column || 1, length: column ? token.text.length : first.length })
      levels.push(token.depth)
    }
    for (const c of token.raw) {
      if (c === '\n')
        line++
    }
  }
  return headings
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
  if (/\.(?:md|markdown)$/i.test(path))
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
