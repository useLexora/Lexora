import type { LocalMessage } from '@buddy-shared/conversation/conversationApi'
import type { Token, Tokens } from 'marked'
import type { PresentedArtifactReference } from './chatMessageContent'
import type { BuddyLocale } from '@/i18n/buddyMessages'
import { localFileLinkPath } from '@buddy-shared/files/fileLink'
import { Marked } from 'marked'
import { translateBuddy } from '@/i18n/buddyMessages'
import { getChatMessageText } from './chatMessageContent'

// Otherwise Marked discards duplicate definitions even though their destinations remain in the source.
const markdown = new Marked({ extensions: [{
  name: 'clipboardDuplicateDefinition',
  level: 'block',
  tokenizer(source) {
    if (/^ {0,3}\[/.test(source)) {
      const definition = this.lexer.options.tokenizer?.def(source)
      if (definition && Object.hasOwn(this.lexer.tokens.links, definition.tag))
        return definition
    }
  },
}] })

const internalScheme = /^(?:artifact|attachment|sandbox|file|blob|data|lexora(?:-[\w-]+)?):/i
const absolutePath = /^(?:\/(?!\/)|\\|~[/\\]|[a-z]:[/\\])/i

function presentedName(name: string): string | undefined {
  if (!internalScheme.test(name))
    return name.split(/[/\\]/).at(-1)
}

function localReference(href: string, artifacts: readonly PresentedArtifactReference[]): { name?: string } | null {
  if (href.startsWith('//'))
    return null
  const id = /^(?:artifact:|lexora-artifact:\/\/preview\/)([^?#]+)/i.exec(href)?.[1]
  const path = localFileLinkPath(href)?.replaceAll('\\', '/').replace(/^\.\//, '')
  const local = absolutePath.test(href) || Boolean(path && absolutePath.test(path))
  const match = artifacts.find((artifact) => {
    if (id)
      return id === artifact.artifactId || id === encodeURIComponent(artifact.artifactId)
    const candidate = artifact.path.replaceAll('\\', '/')
    return path && (candidate === path || (!local && candidate.endsWith(`/${path}`)))
  })
  if (match)
    return { name: presentedName(match.name) }
  return local || internalScheme.test(href) ? {} : null
}

function safeLabel(label: string, href: string): boolean {
  const path = localFileLinkPath(href)
  return Boolean(label.trim()) && !(path && /[/\\]/.test(path) && label.includes(path))
    && !/(?:^|[\s`(:：])(?:\/|[.~]+[/\\]|[a-z]:[\\/]|\\\\)|\b(?:artifact|attachment|sandbox|file|blob|data|lexora(?:-[\w-]+)?):/i.test(label)
}

interface Span { start: number, end: number }

// Marked retains token.raw, but normalizes line endings and strips container prefixes and table pipe escapes.
function locateToken(source: string, raw: string, from: number): Span | null {
  if (source.startsWith(raw, from))
    return { start: from, end: from + raw.length }
  const lines = raw.split('\n')
  let start = from
  let end = from
  for (const [index, line] of lines.entries()) {
    if (index > 0) {
      const newline = /[\r\n]/g
      newline.lastIndex = end
      const match = newline.exec(source)
      if (!match)
        return null
      end = match.index + (source.startsWith('\r\n', match.index) ? 2 : 1)
    }
    if (!line)
      continue
    let at = source.indexOf(line, end)
    let length = line.length
    if (line.includes('|')) {
      const escaped = line.replaceAll('|', '\\|')
      const bar = source.indexOf(escaped, end)
      if (bar !== -1 && (at === -1 || bar < at)) {
        at = bar
        length = escaped.length
      }
    }
    if (at === -1)
      return null
    if (index === 0)
      start = at
    end = at + length
  }
  return { start, end }
}

function children(token: Token): Token[] | undefined {
  if (token.type === 'list')
    return (token as Tokens.List).items
  if (token.type === 'table') {
    const { header, rows } = token as Tokens.Table
    return [header, ...rows].flatMap(row => row.flatMap(cell => cell.tokens))
  }
  return 'tokens' in token ? token.tokens : undefined
}

export function getChatAssistantClipboardText(message: LocalMessage, artifacts: readonly PresentedArtifactReference[], language: BuddyLocale): string {
  if (message.role !== 'assistant')
    return ''
  const text = getChatMessageText(message)
  if (!text.trim() && (message.attachments.length || artifacts.length)) {
    return [...message.attachments, ...artifacts].map(({ name }) => presentedName(name)).filter(Boolean).join('\n')
  }
  if (!text.includes('[') && !text.includes('<'))
    return text

  function project(source: string, tokens: Token[]): string {
    let from = 0
    let result = ''
    for (const token of tokens) {
      const span = locateToken(source, token.raw, from)
      if (!span)
        continue
      const original = source.slice(span.start, span.end)
      result += source.slice(from, span.start) + projectToken(original, token)
      from = span.end
    }
    return result + source.slice(from)
  }

  function projectToken(source: string, token: Token): string {
    if (token.type === 'def')
      return localReference(token.href, artifacts) ? /[\r\n]*$/.exec(source)![0] : source
    if (token.type === 'link' || token.type === 'image') {
      const reference = localReference(token.href, artifacts)
      if (reference) {
        if (reference.name)
          return reference.name
        const label = project(token.text, token.tokens ?? [])
        return safeLabel(label, token.href) ? label : translateBuddy(language, token.type === 'image' ? 'tool.image' : 'tool.file')
      }
    }
    const nested = children(token)
    return nested?.length ? project(source, nested) : source
  }

  return project(text, markdown.lexer(text))
}
