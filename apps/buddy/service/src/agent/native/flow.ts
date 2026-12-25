// Rust counts all wire events and bytes. Only events published to an SDK
// subscriber need downstream credit. Metadata is consumed on arrival.
export class DeltaWindow {
  #outstanding = 0
  #waiter?: PromiseWithResolvers<void>
  #closed = false

  sent() {
    if (this.#closed)
      return false
    this.#outstanding++
    return true
  }

  consumed() {
    if (this.#outstanding > 0 && --this.#outstanding === 0) {
      this.#waiter?.resolve()
      this.#waiter = undefined
    }
  }

  drain() {
    if (this.#outstanding > 0)
      return (this.#waiter ??= Promise.withResolvers<void>()).promise
  }

  close() {
    this.#closed = true
    this.#outstanding = 0
    this.#waiter?.resolve()
    this.#waiter = undefined
  }
}
