import type { InjectionKey } from 'vue'

export const reviewOperationKey: InjectionKey<(recoveryId: string) => void | Promise<void>> = Symbol('review-operation')
