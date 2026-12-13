import type { BuddyAvatarImage } from '../../../platform/service/buddyAvatarUpload'
import type { BuddyAvatarUpload, BuddyCreate, BuddyDefaultUpdate, BuddyMutation, BuddyUpdate, LocalBuddy } from '../../../shared/buddies/buddyApi'
import type { BuddyRepository } from '../storage/buddyRepository'
import { avatarImageId, packBuddyAvatars } from '../../../platform/service/buddyAvatarUpload'
import { BUDDY_AVATAR_GALLERY_LIMIT, buddyCreateSchema, buddyDefaultUpdateSchema, buddyMutationSchema, buddyUpdateSchema } from '../../../shared/buddies/buddyApi'
import { Emitter } from '../../../shared/events/Emitter'
import { copyEventSnapshot } from '../../../shared/events/eventSnapshot'
import { runNativeImage } from '../images/runNativeImage'
import { BuddyServiceError, parse } from '../rpc/runtimeRequest'

type BuddyChange = Readonly<{ buddyId: string, catalogRevision: number }>

export class BuddiesService {
  readonly #repository: BuddyRepository
  readonly #changed: Emitter<BuddyChange>
  readonly onDidChange: Emitter<BuddyChange>['event']
  #disposed = false

  constructor(repository: BuddyRepository, onObserverError: (error: unknown) => void = () => {}) {
    this.#repository = repository
    this.#changed = new Emitter(onObserverError)
    this.onDidChange = this.#changed.event
  }

  get defaultBuddyId() {
    return this.#repository.state().defaultBuddyId
  }

  list() {
    return this.#repository.list()
  }

  summary(id: string) {
    return this.#repository.summary(id)
  }

  listUserNpcSettings() {
    return this.#repository.listUserNpcSettings()
  }

  readAvatar(id: string) {
    return this.#repository.readAvatar(id)
  }

  get(buddyId: string) {
    return this.#repository.get(buddyId)
  }

  async create(input: BuddyCreate & BuddyAvatarUpload, signal?: AbortSignal) {
    this.#check(signal)
    const { bytes, uploads, ...profile } = input
    const { request, images } = await this.#prepare(parse(buddyCreateSchema, profile), { bytes, uploads }, undefined, signal)
    this.#check(signal)
    return this.#changeProfile(() => this.#repository.create(request, images))
  }

  async update(input: BuddyUpdate & BuddyAvatarUpload, signal?: AbortSignal) {
    this.#check(signal)
    const { bytes, uploads, ...profile } = input
    const request = parse(buddyUpdateSchema, profile)
    const before = this.get(request.buddyId)
    if (before.deletedAt)
      throw new BuddyServiceError('BUDDY_DELETED')
    if (before.revision !== request.expectedRevision)
      throw new BuddyServiceError('BUDDY_CONFLICT')
    const prepared = await this.#prepare(request, { bytes, uploads }, before, signal)
    this.#check(signal)
    return this.#changeProfile(() => this.#repository.update(prepared.request, prepared.images))
  }

  installManagedNpc(input: Parameters<BuddyRepository['upsertManagedNpc']>[0], signal?: AbortSignal) {
    this.#check(signal)
    return this.#changeProfile(() => this.#repository.upsertManagedNpc(input))
  }

  refreshManaged(id: string): void {
    this.#check()
    this.#changeProfile(() => this.#repository.refreshManaged(id))
  }

  clearManagedConfiguration(id: string): void {
    this.#check()
    this.#changeProfile(() => this.#repository.clearManagedConfiguration(id))
  }

  duplicate(input: BuddyMutation, signal?: AbortSignal) {
    this.#check(signal)
    const request = parse(buddyMutationSchema, input)
    return this.#changeProfile(() => this.#repository.duplicate(request))
  }

  delete(input: BuddyMutation, signal?: AbortSignal) {
    this.#check(signal)
    const request = parse(buddyMutationSchema, input)
    return this.#changeProfile(() => this.#repository.delete(request))
  }

  resetProfile(input: BuddyMutation, signal?: AbortSignal) {
    this.#check(signal)
    const request = parse(buddyMutationSchema, input)
    return this.#changeProfile(() => this.#repository.resetProfile(request))
  }

  setDefault(input: BuddyDefaultUpdate, signal?: AbortSignal) {
    this.#check(signal)
    const request = parse(buddyDefaultUpdateSchema, input)
    const before = this.#repository.state().revision
    const catalog = this.#repository.setDefault(request)
    this.#publish(request.buddyId, before)
    return catalog
  }

  #changeProfile(operation: () => LocalBuddy) {
    const before = this.#repository.state().revision
    const buddy = operation()
    this.#publish(buddy.id, before)
    return buddy
  }

  #publish(buddyId: string, before: number) {
    const catalogRevision = this.#repository.state().revision
    if (catalogRevision !== before)
      this.#changed.fire(copyEventSnapshot({ buddyId, catalogRevision }))
  }

  #check(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.#disposed)
      throw new BuddyServiceError('RUNTIME_UNAVAILABLE')
  }

  async #prepare<T extends BuddyCreate | BuddyUpdate>(profile: T, upload: BuddyAvatarUpload, previous: LocalBuddy | undefined, signal?: AbortSignal) {
    const images = new Map<string, BuddyAvatarImage>()
    try {
      const { bytes, uploads, ...request } = upload.bytes || upload.uploads ? { ...profile, ...upload } : packBuddyAvatars(profile)
      const gallery = new Set(request.customAvatars ?? previous?.customAvatars)
      const avatar = request.avatar === undefined ? previous?.avatar : request.avatar
      if (avatar && !avatar.startsWith('preset:'))
        gallery.add(avatar)
      if (gallery.size > Math.max(BUDDY_AVATAR_GALLERY_LIMIT, previous?.customAvatars.length ?? 0))
        throw new BuddyServiceError('BUDDY_GALLERY_FULL')
      if (request.avatar?.startsWith('data:') || request.customAvatars?.some(source => source.startsWith('data:')))
        throw new BuddyServiceError('VALIDATION_FAILED')
      let offset = 0
      for (const { size, mimeType } of uploads ?? []) {
        this.#check(signal)
        const data = bytes?.subarray(offset, offset + size)
        if (!data || data.length !== size)
          throw new BuddyServiceError('VALIDATION_FAILED')
        const id = avatarImageId(data)
        if (!gallery.has(id) || images.has(id))
          throw new BuddyServiceError('VALIDATION_FAILED')
        await runNativeImage(data, { operation: 'validate', options: { mimeType } }, signal)
        images.set(id, { bytes: data, mimeType })
        offset += size
      }
      if (offset !== (bytes?.length ?? 0))
        throw new BuddyServiceError('VALIDATION_FAILED')
      return { request: request as T, images }
    }
    catch (error) {
      signal?.throwIfAborted()
      if (error instanceof BuddyServiceError)
        throw error
      throw new BuddyServiceError('VALIDATION_FAILED')
    }
  }

  dispose() {
    this.#disposed = true
    this.#changed.dispose()
  }
}
