import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelSnapshotSync } from '../ModelSnapshotSync'
import { ProviderModelSnapshotService } from '../ProviderModelSnapshotService'

const hour = 3600000
const data = { openai: { name: 'OpenAI', npm: '@ai-sdk/openai', models: {
  model: { name: 'Test', modalities: { input: ['text'], output: ['text'] }, limit: { context: 4096, output: 1024 } },
} } }

function fixture() {
  const downloads: number[] = []
  let offline = false
  const snapshot = new ProviderModelSnapshotService({
    builtin: { version: 1, data, updatedAt: new Date().toISOString() },
    fetch: async () => {
      downloads.push(Date.now())
      if (offline)
        throw new Error('offline')
      return Response.json(data)
    },
  })
  const sync = new ModelSnapshotSync(() => snapshot.refresh())
  return {
    sync,
    downloads,
    snapshot,
    setOffline(value: boolean) {
      offline = value
    },
  }
}

describe('model snapshot sync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('downloads on first maintenance, retries offline and measures the next day from success', async () => {
    const { sync, downloads, snapshot, setOffline } = fixture()
    sync.setEnabled(true)
    setOffline(true)
    await vi.advanceTimersByTimeAsync(hour)
    expect(downloads).toHaveLength(0)
    sync.start(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(await snapshot.getStatus()).toMatchObject({ source: 'builtin', errorCount: 1, refreshing: false })
    setOffline(false)
    await vi.advanceTimersByTimeAsync(hour - 1)
    expect(downloads).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await snapshot.getStatus()).toMatchObject({ source: 'remote', errorCount: 0 })
    await vi.advanceTimersByTimeAsync(24 * hour - 1)
    expect(downloads).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(downloads).toHaveLength(3)
    sync.stop()
    await vi.advanceTimersByTimeAsync(24 * hour)
    expect(downloads).toHaveLength(3)
  })

  it('respects a restored timestamp, a disabled preference and a manual refresh while disabled', async () => {
    const { sync, downloads } = fixture()
    sync.setEnabled(true)
    sync.start(new Date(Date.now() - 23 * hour).toISOString())
    await vi.advanceTimersByTimeAsync(hour - 1)
    expect(downloads).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(downloads).toHaveLength(1)
    sync.setEnabled(false)
    await vi.advanceTimersByTimeAsync(25 * hour)
    expect(downloads).toHaveLength(1)
    await sync.refresh()
    sync.setEnabled(true)
    await vi.advanceTimersByTimeAsync(23 * hour)
    expect(downloads).toHaveLength(2)
    sync.setEnabled(false)
    await vi.advanceTimersByTimeAsync(2 * hour)
    sync.setEnabled(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(downloads).toHaveLength(3)
    sync.stop()
  })

  it('shares manual and scheduled work and does not rearm after being disabled mid-flight', async () => {
    const { downloads, snapshot } = fixture()
    const gate = Promise.withResolvers<void>()
    const sync = new ModelSnapshotSync(async () => {
      await gate.promise
      return snapshot.refresh()
    })
    sync.start(null)
    sync.setEnabled(true)
    await vi.advanceTimersByTimeAsync(0)
    const manual = sync.refresh()
    sync.setEnabled(false)
    gate.resolve()
    await expect(manual).resolves.toMatchObject({ source: 'remote' })
    await vi.advanceTimersByTimeAsync(25 * hour)
    expect(downloads).toHaveLength(1)
  })
})
