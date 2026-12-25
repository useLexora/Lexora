import type { ExtensionTaskSession } from '../conversations/ExtensionTaskContext'
import type { UsageService } from '../usage/UsageService'
import type { ProviderExecutionModelResolver } from './ProviderExecutionModelResolver'
import { createHash } from 'node:crypto'
import { clampThinkingLevel } from '../agent/native/messages'
import { extensionAgentHandler } from '../plugins/extensionAgentHandlers'
import { completeFromStream } from './completeFromStream'

export function createExtensionModelCapabilities(models: Pick<ProviderExecutionModelResolver, 'resolveSession'>, usage: Pick<UsageService, 'record' | 'recordInvocation'>, task: Pick<ExtensionTaskSession, 'model' | 'assertCurrent' | 'conversationId' | 'branchId'>) {
  return {
    'models.generateText': extensionAgentHandler('models.generateText', async (input, context) => {
      task.assertCurrent()
      const selection = input.model ?? task.model
      if (!selection)
        throw new Error('EXTENSION_MODEL_UNAVAILABLE')
      const { model, runtime } = await models.resolveSession({ ...selection, contextWindow: null, maxTokens: null })
      context.signal.throwIfAborted()
      task.assertCurrent()
      const sessionId = createHash('sha256').update(JSON.stringify([task.conversationId, task.branchId, context.extensionId, context.action?.id ?? context.invocationId])).digest('hex')
      const reasoning = input.reasoning ? clampThinkingLevel(model, input.reasoning) : 'off'
      const maxTokens = Math.min(input.maxTokens, model.maxTokens)
      const result = await completeFromStream(
        runtime,
        { ...model, maxTokens },
        { systemPrompt: input.system, messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }] },
        { signal: context.signal, maxTokens, sessionId, cacheRetention: 'none', ...reasoning !== 'off' ? { reasoning } : {} },
      )
      const record = { createdAt: new Date().toISOString(), model: result.model, provider: result.provider, sourceEntryId: `plugin:${context.extensionId}:${context.invocationId}:${context.callNumber}`, usage: result.usage }
      if (context.action)
        usage.recordInvocation({ ...record, invocationId: context.invocationId })
      else if (context.runId)
        await usage.record({ ...record, purpose: 'tool', runId: context.runId })
      context.signal.throwIfAborted()
      task.assertCurrent()
      if (result.stopReason === 'length')
        throw Object.assign(new Error('EXTENSION_MODEL_TRUNCATED'), { code: 'EXTENSION_MODEL_TRUNCATED' })
      if (result.stopReason === 'error' || result.stopReason === 'aborted')
        throw Object.assign(new Error('EXTENSION_MODEL_FAILED'), { code: 'EXTENSION_MODEL_FAILED' })
      return { text: result.content.filter(block => block.type === 'text').map(block => block.text).join(''), model: { providerId: model.provider, modelId: model.id } }
    }),
  }
}
