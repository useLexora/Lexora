import type { PreparedLinuxRuntime } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { readLinuxFileBytes } from '../../../../platform/linuxWorkspace/workspaceRuntime'
import { LinuxTextPageReader } from '../../spaces/linuxTextPage'
import { NativeFileEngine } from '../NativeFileEngine'

vi.mock('../../../../platform/wsl/wslTransport', () => ({ wslCommand: streamCommand }))
vi.mock('../../../../platform/ssh/sshTransport', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../platform/ssh/sshTransport')>(),
  sshCommand: streamCommand,
}))

function streamCommand(_target: unknown, _bootstrap: string, args: string[]) {
  if (args[0] !== 'stream')
    throw new Error('Expected a version-pinned stream')
  return { binary: process.env.LEXORA_BUDDY_FILE_READER!, args: ['--stream'], env: { SystemRoot: process.env.SystemRoot } }
}

async function fixture(kind: 'wsl' | 'ssh') {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'linux-byte-stream-')))
  const root = join(temp, 'root')
  const directory = join(temp, 'journal')
  await mkdir(root)
  const release = { version: '1.2.3', sha256: 'b'.repeat(64), target: 'linux-x64' as const }
  const runtime: PreparedLinuxRuntime = kind === 'wsl'
    ? { distribution: { id: '6a37a94b-9e35-434c-bbe7-129d0265ec48', name: 'Test' }, uid: 1000, release }
    : { ssh: { alias: 'build', identity: 'a'.repeat(64), uid: 1000, user: 'dev', home: '/home/dev' }, uid: 1000, release }
  const engine = new NativeFileEngine(directory, undefined, {
    spawn: () => spawn(process.env.LEXORA_BUDDY_FILE_READER!, ['--serve', directory], { stdio: 'pipe', windowsHide: true }),
    readyTimeoutMs: 10000,
    readBytes: (root, path, maxBytes, signal, metadata) => readLinuxFileBytes(runtime, '', root, path, maxBytes, signal, metadata),
  })
  onTestFinished(async () => {
    await engine.dispose()
    await rm(temp, { recursive: true, force: true })
  })
  await engine.ready()
  return { engine, root }
}

async function version(path: string) {
  const { dev, ino, size, mtimeNs } = await stat(path, { bigint: true })
  return { size: Number(size), identity: `${dev}:${ino}:${size}:${mtimeNs}` }
}

describe('version-pinned Linux file transport', () => {
  it.each(['wsl', 'ssh'] as const)('reads exact bytes on %s, including empty payloads, and rejects stale identities', async (kind) => {
    const { engine, root } = await fixture(kind)
    const file = join(root, 'binary')
    await writeFile(file, '')
    expect(await engine.readBytes(root, file, 1, undefined, await version(file))).toEqual(Buffer.alloc(0))
    const bytes = Buffer.alloc(100_000, 0xFF)
    bytes[0] = 1
    bytes[1] = 0
    await writeFile(file, bytes)
    const metadata = await version(file)
    expect(await engine.readBytes(root, file, bytes.length, undefined, metadata)).toEqual(bytes)
    await expect(engine.readBytes(root, file, bytes.length)).rejects.toThrow('FILE_INVALID_REQUEST')
    await expect(engine.readBytes(root, file, bytes.length - 1, undefined, metadata)).rejects.toThrow('BOUNDED_FILE_OUTPUT_LIMIT')
    await expect(engine.readBytes(root, file, bytes.length, AbortSignal.abort(), metadata)).rejects.toMatchObject({ name: 'AbortError' })
    await writeFile(join(root, 'replacement'), Buffer.alloc(bytes.length))
    await rename(join(root, 'replacement'), file)
    await expect(engine.readBytes(root, file, bytes.length, undefined, metadata)).rejects.toThrow()
  })

  it.each(['wsl', 'ssh'] as const)('transfers only the requested windows of a large file over the %s stream protocol', async (kind) => {
    const { engine, root } = await fixture(kind)
    const path = join(root, 'large.txt')
    const first = '首行😀\r\n'
    const size = 33 * 1024 * 1024
    await writeFile(path, first + 'a'.repeat(64 * 1024))
    await truncate(path, size)
    await appendFile(path, 'tail')
    const metadata = await version(path)
    const transfers: { start: number, bytes: number }[] = []
    const read = async (start: number, length: number) => {
      const bytes = await engine.readBytes(root, path, length, undefined, { ...metadata, range: { start, length } })
      transfers.push({ start, bytes: bytes.length })
      return bytes
    }
    const file = { ...metadata, path, read }
    const reader = new LinuxTextPageReader()
    const budget = 1792
    const page = await reader.read(file, { limit: 1 }, budget)
    expect(page.body).toBe(first)
    expect(page.metadata.next).toEqual({ offset: 2, cursor: 0 })
    let next = page.metadata.next!
    for (let index = 1; index <= 4; index++) {
      const part = await reader.read(file, next, budget)
      expect(part.body).toBe('a'.repeat(budget))
      next = part.metadata.next!
      expect(next).toEqual({ offset: 2, cursor: index * budget })
    }
    expect(transfers.map(chunk => chunk.start)).toEqual([0, ...[0, 1, 2, 3].map(index => Buffer.byteLength(first) + index * budget)])
    expect(transfers.reduce((sum, chunk) => sum + chunk.bytes, 0)).toBeLessThanOrEqual(6 * budget + 20)
    expect((await read(size, 4)).toString()).toBe('tail')
    for (const range of [{ start: -1, length: 1 }, { start: 0.5, length: 2 }, { start: size, length: 5 }, { start: 0, length: 6 }, { start: 0, length: -1 }])
      await expect(engine.readBytes(root, path, 5, undefined, { ...metadata, range })).rejects.toThrow('BOUNDED_FILE_OUTPUT_LIMIT')
  })

  it.skipIf(process.platform === 'win32')('refuses an in-root symbolic link even with the target file ID and size', async () => {
    const { engine, root } = await fixture('ssh')
    const file = join(root, 'private')
    const link = join(root, 'alias')
    await writeFile(file, 'data')
    await symlink('private', link)
    await expect(engine.readBytes(root, link, 4, undefined, await version(file))).rejects.toThrow('SSH_READ_FAILED')
  })
})
