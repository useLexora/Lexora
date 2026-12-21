import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { resolveBuddyPrivateDirectories } from '../../../apps/buddy/platform/native/nativeHost'
import { SnapshotTransfer } from '../../../apps/buddy/platform/sync/SnapshotTransfer'

export async function transferSnapshot({ source, destination, id, archive, app }) {
  const objects = new Map()
  const adapter = {
    prepare: async () => {},
    write: async (key, bytes) => objects.set(key, bytes.slice()),
    read: async key => objects.get(key) ?? null,
  }
  const executable = resolveBuddyPrivateDirectories(app)
  const transfer = home => new SnapshotTransfer(adapter, join(home, 'exports/snapshots'), () => {}, executable)
  const signal = new AbortController().signal
  await transfer(source).upload(id, signal)
  const manifest = JSON.parse(new TextDecoder().decode(objects.get(`snapshots/${id}.json`)))
  const entry = manifest.files.find(file => file.path === archive)
  const stored = Buffer.concat(entry.chunks.map(chunk => objects.get(`objects/${chunk.hash}`)))
  const downloaded = await transfer(destination).download(id, signal)
  return { downloaded, paths: manifest.files.map(file => file.path), hash: entry.hash, storedHash: createHash('sha256').update(stored).digest('hex') }
}
