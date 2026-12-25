import type { ReadToolDetails } from '@earendil-works/pi-coding-agent'
import { loadBinding } from '../native/binding'

interface TextPageDetails extends ReadToolDetails {
  textMaterial: {
    state: 'current'
    range: { unit: 'utf16', start: number, end: number }
    complete: boolean
    next: { offset: number, cursor: number } | null
  }
}

export function readTextFilePage(text: string, input: { offset?: number, cursor?: number, limit?: number }) {
  const page = loadBinding().readTextPage(text, input.offset ?? 1, input.cursor, input.limit)
  const details: TextPageDetails = JSON.parse(page.details)
  return {
    content: [{ type: 'text' as const, text: page.text }],
    structuredContent: page.text,
    details,
  }
}
