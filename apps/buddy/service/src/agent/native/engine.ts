import type { Buffer } from 'node:buffer'
import type { NativeJournal } from './binding'

export interface NativeRun {
  cancel: () => void
  interrupt: () => void
  disconnect: () => void
  reply: (call: number, payload: string, error?: string) => void
}

export interface NativeConversation {
  begin: (opening: string) => string
  start: (submission: string, notify: (frame: string | Buffer) => void) => NativeRun
  close: () => void
}

export interface NativeEngine {
  openConversation: (previous?: string) => NativeConversation | null
  start: (operation: string, payload: string, notify: (frame: string | Buffer) => void) => NativeRun
  seed: (key: string, session: NativeJournal['driver'], bytes: number) => number
  release: (key: string) => void
}

export type NativeEngineConstructor = new () => NativeEngine
