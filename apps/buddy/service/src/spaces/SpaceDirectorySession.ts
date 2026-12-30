import type { SpaceExecutionContext } from '../../../shared/conversation/space'
import type { LinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import type { LocalSpaceDirectoryPage, SpaceFileTarget } from '../../../shared/spaces/spaceFileApi'
import type { NativeFileEngine } from '../files/NativeFileEngine'
import { addAbortListener } from 'node:events'
import { sameLinuxWorkspace } from '../../../shared/spaces/linuxWorkspace'
import { BuddyServiceError } from '../rpc/runtimeRequest'

export interface FileRoute { root: string, workspace?: LinuxWorkspace, binding?: SpaceExecutionContext }
export type RoutedTarget = SpaceFileTarget & { expected?: FileRoute }
export interface DirectoryRegistration {
  engine: NativeFileEngine
  generation: symbol
  watch: boolean
}
export interface DirectoryAccess extends DirectoryRegistration { session: SpaceDirectorySession }
export interface RegistrationRequest { watch: boolean, upload: boolean }
interface PendingRegistration {
  request: RegistrationRequest
  controller: AbortController
  waiters: number
  result: Promise<DirectoryRegistration>
}

export async function waitForFileAccess<T>(pending: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>()
  const subscription = addAbortListener(signal, () => cancelled.reject(signal.reason))
  try {
    return await Promise.race([pending, cancelled.promise])
  }
  finally {
    subscription[Symbol.dispose]()
  }
}

export function directoryKey(input: SpaceFileTarget) {
  return JSON.stringify([input.directoryId, input.revision])
}

/** The lifetime of one Space grant, not of a project, a path, or an Agent execution. */
export class SpaceDirectorySession {
  readonly key: string
  readonly target: SpaceFileTarget & { expected: FileRoute }
  readonly requestedRoot: string
  readonly #pages = new Map<string, Promise<LocalSpaceDirectoryPage>>()
  engine?: NativeFileEngine
  watching = false
  registered?: DirectoryRegistration
  #pending?: PendingRegistration

  constructor({ spaceId, directoryId, revision }: SpaceFileTarget, route: FileRoute & { directory: { root: string } }) {
    const { root, workspace } = route
    this.target = { spaceId, directoryId, revision, path: '', expected: { root, workspace: workspace && { ...workspace } } }
    this.requestedRoot = route.directory.root
    this.key = directoryKey(this.target)
  }

  check(input: SpaceFileTarget, route: FileRoute & { directory: { root: string } }) {
    const { expected } = this.target
    if (this.target.spaceId !== input.spaceId || route.directory.root !== this.requestedRoot || route.root !== expected.root || !sameLinuxWorkspace(route.workspace, expected.workspace))
      throw new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED')
  }

  current(watch: boolean) {
    const registration = this.registered
    if (!registration || (watch && !registration.watch))
      return
    const { engine, generation } = registration
    if (engine.hasRegisteredRoot(this.key, this.target.expected.root, watch) && engine.resourceSession.id === generation)
      return registration
  }

  async waitForPendingRegistration() {
    await this.#pending?.result
  }

  async acquire(request: RegistrationRequest, register: (request: RegistrationRequest, signal: AbortSignal) => Promise<DirectoryRegistration>, signal?: AbortSignal): Promise<DirectoryRegistration> {
    signal?.throwIfAborted()
    let pending = this.#pending
    if (!pending) {
      const controller = new AbortController()
      const demand = { ...request }
      const result = register(demand, controller.signal).then((registration) => {
        controller.signal.throwIfAborted()
        if (registration.generation !== this.registered?.generation)
          this.invalidate()
        this.registered = registration
        return registration
      }).finally(() => {
        if (this.#pending?.controller === controller)
          this.#pending = undefined
      })
      pending = { request: demand, result, controller, waiters: 0 }
      this.#pending = pending
    }
    pending.request.watch ||= request.watch
    pending.waiters++
    try {
      const registration = await (signal ? waitForFileAccess(pending.result, signal) : pending.result)
      signal?.throwIfAborted()
      // A plain registration cannot satisfy an upload, nor a dispatched non-watch a browser.
      if ((!request.watch || registration.watch) && (!request.upload || pending.request.upload))
        return registration
      return this.acquire(request, register, signal)
    }
    finally {
      // Only the last departing caller may interrupt the shared native request.
      if (--pending.waiters === 0 && this.#pending === pending) {
        this.#pending = undefined
        pending.controller.abort(signal?.reason)
      }
    }
  }

  close(reason?: Error) {
    this.invalidate()
    this.#pending?.controller.abort(reason ?? new BuddyServiceError('DIRECTORY_NOT_AUTHORIZED'))
  }

  invalidate() {
    this.#pages.clear()
  }

  // Share only an in-flight page. A notification or a new generation ends sharing immediately.
  list({ engine }: DirectoryAccess, path: string, cursor: string | undefined, snapshots: boolean) {
    const key = JSON.stringify([path, cursor, snapshots])
    const pending = this.#pages.get(key)
    if (pending)
      return pending
    const result = engine.list(this.key, path, cursor, snapshots).finally(() => {
      if (this.#pages.get(key) === result)
        this.#pages.delete(key)
    })
    this.#pages.set(key, result)
    return result
  }
}
