import type { FileSymbol } from './fileOutline'
import { babelParse } from 'vue/compiler-sfc'

function parseScript(path: string, text: string) {
  const { program } = babelParse(text, {
    sourceType: 'unambiguous',
    plugins: ['decorators-legacy', .../\.[mc]?tsx?$/i.test(path) ? ['typescript' as const] : [], .../\.(?:[mc]?js|[jt]sx)$/i.test(path) ? ['jsx' as const] : []],
    errorRecovery: true,
    attachComment: false,
  })
  const symbols: FileSymbol[] = []
  function add(node: { loc?: { start: { line: number, column: number } } | null, name?: string, value?: unknown }, kind: FileSymbol['kind'], depth = 0) {
    const name = node.name ?? (typeof node.value === 'string' ? node.value : '')
    if (!node.loc || !name)
      return
    symbols.push({ name, depth, kind, line: node.loc.start.line, column: node.loc.start.column + 1, length: name.length })
  }
  for (const entry of program.body) {
    const node = entry.type === 'ExportNamedDeclaration' || entry.type === 'ExportDefaultDeclaration' ? entry.declaration : entry
    if (!node)
      continue
    switch (node.type) {
      case 'VariableDeclaration':
        for (const { id, init } of node.declarations) {
          if (id.type === 'Identifier')
            add(id, init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression' ? 'function' : 'value')
        }
        break
      case 'FunctionDeclaration':
      case 'TSDeclareFunction':
        if (node.id)
          add(node.id, 'function')
        break
      case 'ClassDeclaration':
      case 'TSInterfaceDeclaration':
        if (node.id)
          add(node.id, 'type')
        for (const member of node.body.body) {
          if (!('key' in member) || ('computed' in member && member.computed))
            continue
          const key = member.key
          if (key.type === 'Identifier' || key.type === 'StringLiteral')
            add(key, member.type.includes('Method') ? 'function' : 'value', node.id ? 1 : 0)
          else if (key.type === 'PrivateName')
            add(key.id, 'function', node.id ? 1 : 0)
        }
        break
      case 'TSTypeAliasDeclaration':
      case 'TSEnumDeclaration':
        add(node.id, 'type')
    }
  }
  return symbols
}

globalThis.onmessage = ({ data }: MessageEvent<{ path: string, text: string }>) => {
  try {
    globalThis.postMessage(parseScript(data.path, data.text))
  }
  catch {
    globalThis.postMessage([])
  }
}
