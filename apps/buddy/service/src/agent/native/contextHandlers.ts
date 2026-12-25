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
