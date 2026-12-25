import type { NativeConversation } from './engine'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { openConversation, releaseSession } from './client'

// The SDK permits in-place edits. Compare exact wire values, not object
// identity, tool names or timestamps. IDs only have meaning within one lease.
export class Transcript {
  #ids = new Map<string, number>()
  // Until an edit touches the restored prefix, one immutable snapshot replaces
  // thousands of map keys and their decoded copies. All arrays below it then
  // describe only the suffix. Wire indices remain absolute.
  #base?: { count: number, text: string, source?: readonly object[] }
  #encoded: string[] = []
  #pending: object[] = []
  #context: number[] = []
  #bytes = 0
  #key?: string
  #closed = false
  #conversation?: NativeConversation
  #trusted?: readonly object[]
  #running = false

  static restored(key: string, count: number, text: string, source?: readonly object[]) {
    const transcript = new Transcript()
    transcript.#key = key
    transcript.#base = { count, text, source }
    return transcript
  }

  #expand() {
    if (!this.#base)
      return
    const messages: object[] = JSON.parse(this.#base.text)
    const prefix = messages.map(message => JSON.stringify(message))
    for (const [index, encoded] of prefix.entries()) {
      if (!this.#ids.has(encoded))
        this.#ids.set(encoded, index)
    }
    this.#encoded = prefix.concat(this.#encoded)
    this.#context = [...prefix.keys(), ...this.#context]
    this.#base = undefined
  }

  get #size() {
    return (this.#base?.count ?? 0) + this.#encoded.length
  }

  // Consume a restored prefix once. Live turns never compete for a slot in
  // the bounded cache used by older callers and one-shot restore keys.
  acquire() {
    if (this.#closed || this.#running)
      throw new Error('Native conversation is busy or closed')
    if (!this.#conversation) {
      const previous = this.#key
      this.#key = undefined
      let owner = openConversation(previous)
      if (!owner && previous) {
        // Evicted before opening. No messages or hooks have run yet.
        this.finish()
        owner = openConversation()
      }
      if (!owner)
        throw new Error('Cannot open native conversation')
      this.#conversation = owner
    }
    this.#running = true
    return this.#conversation
  }

  settle(retained: boolean) {
    this.#running = false
    if (!retained || this.#closed)
      this.finish()
  }

  begin() {
    const previous = this.#key
    this.#key = undefined
    return { previous, key: randomUUID() }
  }

  encode(values: readonly object[]) {
    return values.map((value) => {
      const encoded = JSON.stringify(value)
      const found = this.#ids.get(encoded)
      if (found !== undefined)
        return found
      const index = this.#size
      this.#ids.set(encoded, index)
      this.#encoded.push(encoded)
      // Hooks may mutate the original while request preparation is pending.
      // Keep the snapshot paired with its index until it reaches the worker.
      this.#pending.push(JSON.parse(encoded))
      this.#bytes += Buffer.byteLength(encoded)
      return index
    })
  }

  // The worker keeps the committed context. These indices only identify the
  // exact prefix we can reuse. Edited SDK messages must invalidate the suffix.
  project(values: readonly object[], commit = false, trusted = false) {
    // Only the private, recursively frozen journal prefix has trusted
    // identities. A mutable working copy can change at any nesting depth.
    const base = this.#base
    if (base && (values.length < base.count
      || (!base.source?.every((item, i) => item === values[i])
        && JSON.stringify(values.slice(0, base.count)) !== base.text))) {
      this.#expand()
    }
    const offset = this.#base?.count ?? 0
    // Tool turns prepare the same committed journal twice. Entries in the
    // previous trusted projection are recursively frozen, including images.
    // A different identity still needs the exact wire comparison.
    let shared = 0
    const previous = this.#trusted
    if (previous) {
      const limit = Math.min(this.#context.length, values.length - offset)
      while (shared < limit && previous[offset + shared] === values[offset + shared])
        shared++
    }
    const start = offset + shared
    const ids = this.encode(start ? values.slice(start) : values)
    let keep = 0
    while (keep < ids.length && ids[keep] === this.#context[shared + keep])
      keep++
    if (commit) {
      this.#context = shared ? this.#context.slice(0, shared).concat(ids) : ids
      this.#trusted = trusted ? values.slice() : undefined
    }
    return { keep: start + keep, append: keep === 0 ? ids : ids.slice(keep) }
  }

  // Provider-only materialization (e.g. attachment references) never
  // invalidates the committed prefix. Send changed rows, not the whole tail.
  providerView(values: readonly object[]) {
    const source = this.#trusted
    if (!source || values.length !== source.length)
      return this.project(values)
    const replace: [number, number][] = []
    for (let i = 0; i < source.length; i++) {
      const value = values[i]!
      if (source[i] !== value)
        replace.push([i, this.encode([value])[0]!])
    }
    return replace.length ? { length: source.length, replace } : { keep: source.length, append: [] }
  }

  read(index: number) {
    const offset = this.#base?.count ?? 0
    if (index >= 0 && index < offset && this.#base)
      return JSON.parse(this.#base.text)[index]
    const value = this.#encoded[index - offset]
    if (value === undefined)
      throw new Error('Unknown transcript reference')
    return JSON.parse(value)
  }

  register(index: number, message: object) {
    if (index !== this.#size)
      throw new Error('Out-of-order transcript reference')
    const encoded = JSON.stringify(message)
    this.#encoded.push(encoded)
    this.#ids.set(encoded, index)
  }

  additions() {
    if (!this.#pending.length)
      return
    const batch = { values: this.#pending, bytes: this.#bytes }
    this.#pending = []
    this.#bytes = 0
    return batch
  }

  finish(key?: string) {
    if (key && !this.#closed) {
      this.#key = key
      return
    }
    if (key)
      releaseSession(key)
    this.#conversation?.close()
    this.#conversation = undefined
    this.#trusted = undefined
    this.#base = undefined
    this.#context = []
    this.#ids.clear()
    this.#encoded = []
    this.#pending = []
    this.#bytes = 0
  }

  close() {
    this.#closed = true
    if (this.#key) {
      releaseSession(this.#key)
      this.#key = undefined
    }
    this.finish()
  }
}
