import type { EditToolDetails, EditToolInput } from '@earendil-works/pi-coding-agent'

export interface ToolBinding {
  editText: (path: string, original: string, edits: EditToolInput['edits']) => { text: string, details: EditToolDetails }
  linuxEditDiff: (path: string, original: string, updated: string) => EditToolDetails | null
  outputTail: (text: string, maxBytes: number) => { content: string, truncated: boolean }
  readTextPage: (text: string, offset: number, cursor?: number, limit?: number) => { text: string, details: string }
  parseSkill: (text: string) => { metadata: string, body: string }
}
