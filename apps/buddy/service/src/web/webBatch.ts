export async function runWebBatch<T>(items: string[], parent: AbortSignal | undefined, run: (item: string, signal: AbortSignal) => Promise<T>) {
  parent?.throwIfAborted()
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
  const jobs = items.map(item => run(item, signal))
  try {
    const results = await Promise.all(jobs)
    signal.throwIfAborted()
    return results
  }
  catch (error) {
    controller.abort(error)
    await Promise.allSettled(jobs)
    throw error
  }
}

export function webBatchResult<T extends { ok: boolean }>(results: T[], batch: boolean) {
  if (!batch)
    return results[0]!
  const ok = results.some(result => result.ok)
  return { ok, partial: ok && results.some(result => !result.ok), provider: null, results }
}
