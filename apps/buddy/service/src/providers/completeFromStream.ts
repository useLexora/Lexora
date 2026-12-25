import type { Models } from '@earendil-works/pi-ai'

type CompletionRuntime = Pick<Models, 'completeSimple'> & Partial<Pick<Models, 'streamSimple'>>

// Pi's lazyStream forwards eagerly. Calling only result() on that outer
// stream would retain a queue of updates for the entire completion.
export async function completeFromStream(runtime: CompletionRuntime, ...args: Parameters<Models['completeSimple']>) {
  if (!runtime.streamSimple)
    return runtime.completeSimple(...args)

  const stream = runtime.streamSimple(...args)
  for await (const event of stream) {
    if (event.type === 'done' || event.type === 'error')
      break
  }
  return stream.result()
}
