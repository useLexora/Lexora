import type { BrowserPasswordOptions } from '../../../shared/browser/browserInteraction'
import type { BrowserPasswordAnswer } from '../../../shared/browser/browserPasswords'
import type { BrowserActionReceipt } from '../../../shared/browser/results'
import type { BrowserDebugger } from './BrowserDebugger'
import type { SemanticBrowserTarget } from './browserObservationProjection'
import { randomUUID } from 'node:crypto'
import { setTimeout as settle } from 'node:timers/promises'
import { matchesBrowserPrivateReply } from '../../../shared/browser/browserInteraction'
import { cdpIsolatedWorldSchema, cdpResolveNodeSchema, cdpRuntimeResultSchema } from './browserCdpSchemas'
import { BrowserHostError } from './BrowserHostError'
import { BIND_PRIVATE_FORM } from './browserPrivateForm'

export interface BrowserPasswordTargets {
  mode?: BrowserPasswordOptions['mode']
  username?: SemanticBrowserTarget
  submit?: SemanticBrowserTarget
  onProgress?: (phase: 'filling' | 'filled' | 'submitting' | 'submitted') => void
}

const CALL_FORM = 'function(phase, username, secret) { return this(phase, username, secret) }'
const SETTLE_MS = 180

function unavailable(): never {
  throw new BrowserHostError('BROWSER_TARGET_STALE', 'Private input is no longer available', 'INVALID_TARGET')
}

function cancelled(): never {
  throw new BrowserHostError('BROWSER_PASSWORD_CANCELLED', 'Private input cancelled')
}

function outcome(result: unknown): BrowserActionReceipt {
  switch (result) {
    case 'submitted': return { effect: 'confirmed', evidence: ['input-events', 'submitted'] }
    case 'clicked': return { effect: 'dispatched', evidence: ['input-events', 'value-matched'] }
    case 'matched': return { effect: 'confirmed', evidence: ['input-events', 'value-matched'] }
    case 'rejected': return { effect: 'no-effect', evidence: ['input-events', 'value-mismatch'] }
    case 'invalid': return { effect: 'no-effect', evidence: ['value-matched', 'form-invalid'] }
    case 'blocked': return { effect: 'no-effect', evidence: ['blocked'] }
    case 'conflict': return { effect: 'not-dispatched', evidence: ['blocked'] }
    default: return { effect: 'unknown', evidence: ['page-changed'] }
  }
}

export async function fillBrowserPassword(
  connection: BrowserDebugger,
  target: SemanticBrowserTarget,
  origin: string,
  request: () => Promise<BrowserPasswordAnswer | null>,
  assertCurrent: () => void,
  options: BrowserPasswordTargets = {},
): Promise<BrowserActionReceipt> {
  const { username, submit, onProgress, mode = 'password' } = options
  const targets = [target, username, submit].filter(item => !!item)
  if ((mode === 'login') !== !!username || targets.some(node => node.frameId !== target.frameId)
    || new Set(targets.map(node => node.backendDOMNodeId)).size !== targets.length) {
    unavailable()
  }
  assertCurrent()
  const { executionContextId } = cdpIsolatedWorldSchema.parse(
    await connection.sendCommand('Page.createIsolatedWorld', {
      frameId: target.frameId,
      worldName: 'lexora-browser-password',
    }),
  )
  const objectGroup = `lexora-auth-${randomUUID()}`
  const bind = async (node: SemanticBrowserTarget) => {
    assertCurrent()
    const { object } = cdpResolveNodeSchema.parse(await connection.sendCommand('DOM.resolveNode', {
      backendNodeId: node.backendDOMNodeId,
      executionContextId,
      objectGroup,
    }))
    return { objectId: object.objectId }
  }
  let objectId: string | undefined
  let dispatched = false
  const run = async (phase: string, user?: string, secret?: string) => {
    const result = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: CALL_FORM,
      arguments: [{ value: phase }, { value: user ?? null }, { value: secret ?? null }],
      returnByValue: true,
      silent: true,
    }))
    return result.exceptionDetails ? 'changed' : result.result.value
  }
  try {
    const field = await bind(target)
    const account = username ? await bind(username) : { value: null }
    const button = submit ? await bind(submit) : { value: null }
    assertCurrent()
    await connection.sendCommand('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendDOMNodeId })
    assertCurrent()
    const binding = cdpRuntimeResultSchema.parse(await connection.sendCommand('Runtime.callFunctionOn', {
      ...field,
      functionDeclaration: BIND_PRIVATE_FORM,
      arguments: [{ value: origin }, { value: mode }, account, button],
      objectGroup,
      returnByValue: false,
      silent: true,
    }))
    if (binding.exceptionDetails || typeof binding.result.objectId !== 'string')
      unavailable()
    objectId = binding.result.objectId
    assertCurrent()
    if (await run('ready') !== 'ready')
      unavailable()
    assertCurrent()
    const answer = await request()
    assertCurrent()
    if (answer === null)
      cancelled()
    const reply = typeof answer === 'string' ? { kind: 'password' as const, password: answer } : answer
    if (reply.kind === 'account' || !matchesBrowserPrivateReply({ mode, submit: !!submit }, reply))
      cancelled()
    const check = () => {
      assertCurrent()
      if (typeof answer !== 'string' && answer.isCurrent && !answer.isCurrent())
        cancelled()
    }
    if (await run('ready') !== 'ready')
      unavailable()
    const user = reply.kind === 'login' ? reply.username : undefined
    const secret = reply.kind === 'otp' ? reply.code : reply.password
    check()
    onProgress?.('filling')
    check()
    dispatched = true
    if (username) {
      const status = await run('username', user)
      if (status !== 'filled')
        return outcome(status)
      await settle(SETTLE_MS)
      check()
    }
    const status = await run('fill', user, secret)
    if (status !== 'filled')
      return outcome(status)
    await settle(SETTLE_MS)
    check()
    const result = await run('verify', user, secret)
    if (result !== 'matched')
      return outcome(result)
    onProgress?.('filled')
    if (!submit)
      return outcome(result)
    check()
    onProgress?.('submitting')
    check()
    const submission = await run('submit', user, secret)
    if (submission === 'submitted')
      onProgress?.('submitted')
    return outcome(submission)
  }
  finally {
    if (dispatched && objectId)
      await run('dispose').catch(() => {})
    await connection.sendCommand('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}
