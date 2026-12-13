import type { DatabaseSync } from 'node:sqlite'
import type { ConversationStorageAuthority } from '../storage/conversationPurgeRepository'
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { BuddyDataPaths } from '../storage/BuddyDataPaths'
import { createConversationDeletionRepository } from '../storage/conversationDeletionRepository'
import { ConversationPurgeError, ConversationPurgeRepository, isPurgeDescendant } from '../storage/conversationPurgeRepository'

export interface ConversationPurgeOptions {
  database: DatabaseSync
  home: string
  storageAuthority: ConversationStorageAuthority
}

export class ConversationPurgeService {
  private readonly paths: BuddyDataPaths
  private readonly repository: ConversationPurgeRepository
  private readonly deletion: ReturnType<typeof createConversationDeletionRepository>

  constructor(options: ConversationPurgeOptions) {
    this.paths = new BuddyDataPaths(options.home)
    this.repository = new ConversationPurgeRepository(options.database, this.paths, options.storageAuthority)
    this.deletion = createConversationDeletionRepository(options.database)
  }

  async purge(id: string): Promise<void> {
    if (!this.deletion.has(id))
      return
    try {
      const manifest = this.repository.prepare(id)
      if (!manifest)
        return
      const directories = this.repository.directories(id, manifest)
      const stagingFiles = this.repository.stagingFiles(manifest)
      for (const directory of directories)
        await this.inspect(directory)
      for (const path of stagingFiles) {
        await this.assertPath(path)
        const stat = await this.stat(path)
        if (stat && !stat.isFile())
          throw new ConversationPurgeError('CONVERSATION_FILE_BOUNDARY')
      }
      for (const directory of directories)
        await this.remove(directory)
      for (const path of stagingFiles) {
        await this.assertPath(path)
        if (await this.stat(path))
          await unlink(path)
      }
      this.repository.finish(id, manifest)
    }
    catch (error) {
      const code = error instanceof ConversationPurgeError ? error.code : 'CONVERSATION_PURGE_FAILED'
      this.deletion.failed(id, code, new Date().toISOString())
      throw new ConversationPurgeError(code, { cause: error })
    }
  }

  private async inspect(path: string): Promise<void> {
    await this.assertPath(path)
    const stat = await this.stat(path)
    if (!stat)
      return
    if (!stat.isDirectory() && !stat.isFile())
      throw new ConversationPurgeError('CONVERSATION_FILE_BOUNDARY')
    if (stat.isDirectory()) {
      for (const name of await readdir(path))
        await this.inspect(join(path, name))
    }
  }

  private async remove(path: string): Promise<void> {
    await this.assertPath(path)
    const stat = await this.stat(path)
    if (!stat)
      return
    if (stat.isDirectory()) {
      for (const name of await readdir(path))
        await this.remove(join(path, name))
      await this.assertPath(path)
      await rmdir(path)
    }
    else if (stat.isFile()) {
      await unlink(path)
    }
    else {
      throw new ConversationPurgeError('CONVERSATION_FILE_BOUNDARY')
    }
  }

  private async assertPath(path: string): Promise<void> {
    const root = this.paths.root
    if (!isPurgeDescendant(root, path) || await realpath(root) !== root || (await lstat(root)).isSymbolicLink())
      throw new ConversationPurgeError('CONVERSATION_FILE_BOUNDARY')
    let current = root
    for (const segment of relative(root, resolve(path)).split(sep)) {
      current = join(current, segment)
      const stat = await this.stat(current)
      if (!stat)
        return
      if (stat.isSymbolicLink())
        throw new ConversationPurgeError('CONVERSATION_FILE_BOUNDARY')
    }
  }

  private async stat(path: string) {
    try {
      return await lstat(path)
    }
    catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        return null
      throw error
    }
  }
}
