import type { BuddyInProcessExtension } from '../extensions/BuddyInProcessExtension'

type Factory = BuddyInProcessExtension['factory']
const factories = new WeakSet<Factory>()
const readers = new WeakSet<object>()

// Pi creates a distinct registration wrapper for each callback. Trust only
// the original wrapper of a reviewed factory, never its extension name.
export function contextReaderFactory(factory: Factory): Factory {
  factories.add(factory)
  return factory
}

export function registerContextReader(factory: Factory, handlers?: readonly object[]) {
  if (factories.has(factory) && handlers?.length === 1)
    readers.add(handlers[0]!)
}

export function onlyContextReaders(handlers: readonly object[]): boolean {
  return handlers.every(handler => readers.has(handler))
}

// These internal callbacks do not read or append journal entries between
// the opening system delta and the user's message. Preserve that property
// across our registration wrappers, never infer it from an extension name.
const inputObservers = new WeakSet<object>()

export function inputObserver<T extends object>(handler: T, wrapped?: object): T {
  if (!wrapped || inputObservers.has(wrapped))
    inputObservers.add(handler)
  return handler
}

export function observesInputOnly(handler: object): boolean {
  return inputObservers.has(handler)
}
