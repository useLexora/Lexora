import type { InjectionKey, Ref } from 'vue'
import type { ReaderOutput, ReaderSend } from './readerProtocol'

export const readerImageOutputsKey: InjectionKey<Readonly<Ref<Record<string, ReaderOutput>>>> = Symbol('reader-image-outputs')
export const readerImageHostKey: InjectionKey<{
  runId: Readonly<Ref<string | null>>
  output: Readonly<Ref<ReaderOutput | undefined>>
  send: ReaderSend
}> = Symbol('reader-image-host')
