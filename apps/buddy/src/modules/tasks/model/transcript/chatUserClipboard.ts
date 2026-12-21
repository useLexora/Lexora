import type { LocalAttachment } from '@buddy-shared/conversation/attachmentApi'
import type { BuddyInputMaterial } from '@buddy-shared/conversation/buddyInputMaterial'
import type { LocalMessage } from '@buddy-shared/conversation/conversationApi'
import type { BuddyLocale } from '@/i18n/buddyMessages'
import { buddyInputMaterialKey, getBuddyInputMaterials } from '@buddy-shared/conversation/buddyInputMaterial'
import { buddyPromptDirectiveToText } from '@buddy-shared/conversation/buddyUserContent'
import { getChatImageLabels } from '@buddy-shared/conversation/imageLabels'
import { isAbsolutePath } from '@buddy-shared/runtime/apiValidation'
import { translateBuddy } from '@/i18n/buddyMessages'
import { inputMaterialLabel } from '../materials/inputMaterialView'
import { getChatMessageUserContent } from './chatMessageContent'

export interface ChatHistoryClipboardSource {
  messageId: string
  conversationId: string
  branchId: string
}

const htmlLimit = 4 * 1024 * 1024
const tokenLifetime = 10 * 60 * 1000
const marker = 'data-lexora-user-input'
let latest: { token: string, text: string, source: ChatHistoryClipboardSource, expires: number } | null = null

function displayName(value: string, fallback: string): string {
  const trimmed = value.trim()
  if (/^(?:lexora[\w-]*|blob|data|file):/i.test(trimmed))
    return fallback
  return isAbsolutePath(trimmed) ? trimmed.split(/[/\\]/).filter(Boolean).at(-1) || fallback : value || fallback
}

function materialLabel(material: Exclude<BuddyInputMaterial, { kind: 'resource' }>, language: BuddyLocale): string {
  const label = inputMaterialLabel(material, language)
  const name = material.kind === 'message_quote' ? material.quote.source.author?.name : material.kind === 'session' ? material.reference.title : material.quote.source.title
  if (!name)
    return label
  const safe = displayName(name, translateBuddy(language, material.kind === 'session' ? 'desktop.chat.sessionReferences' : 'desktop.chat.quoteSelection'))
  return safe === name ? label : label.replace(name, () => safe)
}

function legacyMessageText(content: LocalMessage['content']): string {
  if (typeof content === 'string')
    return content
  return content && typeof content === 'object' && 'text' in content && typeof content.text === 'string' ? content.text : ''
}

function projectUserInput(message: LocalMessage, language: BuddyLocale) {
  const structured = getChatMessageUserContent(message)
  const content = structured?.userContent
  const materials = content ? getBuddyInputMaterials(content) : []
  const attachments = new Map(message.attachments.map(item => [item.attachmentId, item]))
  const bound = new Set(structured?.resourceSnapshots.flatMap(snapshot => snapshot.attachmentId ? [snapshot.attachmentId] : []))
  const resources = new Map(structured?.resourceSnapshots.map(snapshot => [snapshot.resourceId, attachments.get(snapshot.attachmentId ?? '') ?? snapshot.workspaceReference ?? snapshot.localReference]))
  const remaining = [...attachments.values()].filter(item => !bound.has(item.attachmentId))
  const imageLabels = getChatImageLabels([
    ...materials.flatMap((item) => {
      const resource = item.kind === 'resource' ? resources.get(item.id) : null
      return resource && 'attachmentId' in resource ? [{ kind: resource.kind, nameSource: resource.nameSource, resourceId: item.id }] : []
    }),
    ...remaining.map(item => ({ kind: item.kind, nameSource: item.nameSource, resourceId: `attachment:${item.attachmentId}` })),
  ])
  const fallback = translateBuddy(language, 'desktop.chat.outlineAttachment')
  const resourceLabel = (id: string, resource?: Pick<LocalAttachment, 'name'>) => imageLabels.get(id) ?? `@${displayName(resource?.name ?? '', fallback)}`
  const labels = new Map(materials.map((item) => {
    const label = item.kind === 'resource' ? resourceLabel(item.id, resources.get(item.id)) : `@${materialLabel(item, language)}`
    return [buddyInputMaterialKey(item), { label, quote: 'quote' in item ? item.quote.text : undefined }]
  }))
  const seen = new Set<string>()
  function render(key: string) {
    const material = labels.get(key)!
    const excerpt = !seen.has(key) && material.quote
    seen.add(key)
    return excerpt ? `${material.label} “${excerpt}”` : material.label
  }

  let hasStructure = labels.size > 0 || remaining.length > 0
  const body = content
    ? content.body.map(paragraph => paragraph.content.map((node) => {
        switch (node.type) {
          case 'text': return node.text
          case 'hard_break': return '\n'
          case 'resource_ref': return render(`resource:${node.resourceId}`)
          case 'session_ref': return render(`session:${node.sessionId}`)
          case 'quote_ref': return render(`${node.quoteKind}_quote:${node.quoteId}`)
          case 'actor_ref':
            hasStructure = true
            return `@${displayName(node.name, translateBuddy(language, 'desktop.chat.sourcePickerReference'))}`
          case 'prompt_directive':
            hasStructure = true
            return buddyPromptDirectiveToText(node)
          default: throw new Error('Unsupported composer inline node')
        }
      }).join('')).join('\n')
    : legacyMessageText(message.content)
  const footer = [
    ...[...labels.keys()].filter(key => !seen.has(key)).map(render),
    ...remaining.map(item => resourceLabel(`attachment:${item.attachmentId}`, item)),
  ].join('\n')
  return { text: [body, footer].filter(Boolean).join('\n\n'), hasStructure }
}

export function getChatUserClipboardText(message: LocalMessage, language: BuddyLocale): string {
  return message.role === 'user' ? projectUserInput(message, language).text : ''
}

function normalized(text: string) {
  return text.replace(/\r\n?/g, '\n')
}

export async function writeChatUserClipboard(message: LocalMessage, sourceBranchId: string, language: BuddyLocale, write: (text: string, html?: string) => Promise<void>): Promise<void> {
  if (message.role !== 'user')
    return
  const { text, hasStructure } = projectUserInput(message, language)
  if (hasStructure && sourceBranchId && text.length < htmlLimit) {
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    const token = crypto.randomUUID()
    const html = `<span ${marker}="${token}" style="white-space: pre-wrap">${escaped}</span>`
    if (html.length <= htmlLimit) {
      await write(text, html)
      latest = { token, text: normalized(text), source: { messageId: message.id, conversationId: message.conversationId, branchId: sourceBranchId }, expires: Date.now() + tokenLifetime }
      return
    }
  }
  await write(text)
  latest = null
}

function hasClipboardSibling(element: Element): boolean {
  for (let node: Node = element; node.parentNode; node = node.parentNode) {
    for (const sibling of node.parentNode.childNodes) {
      if (sibling === node || sibling.nodeType === Node.COMMENT_NODE || (sibling.nodeType === Node.TEXT_NODE && !sibling.textContent?.trim()))
        continue
      if (sibling instanceof Element && sibling.matches('meta[charset], meta[http-equiv="content-type" i]'))
        continue
      return true
    }
  }
  return false
}

export function readChatUserClipboard(data: DataTransfer): ChatHistoryClipboardSource | 'expired' | null {
  const html = data.getData('text/html')
  if (html.length > htmlLimit + 4096 || !html.includes(marker))
    return null
  const template = document.createElement('template')
  template.innerHTML = html
  const matches = template.content.querySelectorAll(`[${marker}]`)
  const block = matches[0]
  const token = block?.getAttribute(marker) ?? ''
  if (matches.length !== 1 || !(block instanceof HTMLSpanElement) || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(token) || hasClipboardSibling(block))
    return null
  if (latest && Date.now() >= latest.expires)
    latest = null
  const plainSpan = block.getAttributeNames().every(name => name === marker || name === 'style')
    && (!block.hasAttribute('style') || /^white-space\s*:\s*pre-wrap(?:\s*;)?$/i.test(block.getAttribute('style')!.trim()))
    && !block.children.length && !block.closest('[hidden], [inert]')
  if (!latest || token !== latest.token || !plainSpan || block.textContent !== latest.text || normalized(data.getData('text/plain')) !== latest.text)
    return 'expired'
  return { ...latest.source }
}
