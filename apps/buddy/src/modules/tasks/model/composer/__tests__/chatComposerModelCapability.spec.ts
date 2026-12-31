import type { LocalRuntimeModelOption } from '@buddy-shared/providers/providerApi'

import { describe, expect, it } from 'vitest'
import { resolveChatComposerModelInputIssue } from '../chatComposerModelCapability'

function model(capabilities: readonly string[]): LocalRuntimeModelOption {
  return {
    available: true,
    type: 'chat',
    sourceType: 'chat',
    typeOverride: null,
    catalogMatch: 'not_applicable',
    catalog: { source: null, selection: null, candidates: [] },
    metadataKnown: true,
    capabilityOverrides: null,
    fileInputMimeTypes: capabilities.includes('pdf') ? ['application/pdf'] : [],
    sourceCapabilities: { image: capabilities.includes('image'), reasoningOptions: ['off'] },
    api: 'openai-completions',
    capabilities: [...capabilities],
    contextWindow: 128_000,
    displayName: 'Fixture',
    enabled: true,
    hasParameterOverride: false,
    lastSeenAt: null,
    maxTokens: 4_096,
    modelId: 'fixture',
    overrideContextWindow: null,
    overrideMaxTokens: null,
    providerId: 'fixture',
    reasoningOptions: [],
    serviceTiers: [],
    source: 'builtin',
    sourceContextWindow: 128_000,
    sourceMaxTokens: 4_096,
    sourceParametersUpdated: false,
  }
}

describe('composer model capability', () => {
  it('allows desktop file references and legacy copies in Linux, but not raw paths or desktop folders', () => {
    const resource = { resourceId: 'source', kind: 'text' as const, mimeType: 'text/plain', sourcePath: '/local/notes.txt' }
    const input = { isLinuxWorkspace: true, model: model(['text']), resources: [{ resource }], resourceIds: ['source'] }
    expect(resolveChatComposerModelInputIssue(input)).toBe('local_file_reference')
    expect(resolveChatComposerModelInputIssue({ ...input, model: null })).toBe('local_file_reference')
    expect(resolveChatComposerModelInputIssue({ ...input, resourceIds: [] })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ ...input, isLinuxWorkspace: false })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ ...input, resources: [{ resource: { ...resource, attachmentId: 'snapshot' } }] })).toBeNull()
    const origin = { artifactId: 'artifact', branchId: 'branch', conversationId: 'chat' }
    const localReference = { path: '/managed/image.png', kind: 'file' as const, mimeType: 'image/png', name: 'image.png', sizeBytes: 3 }
    const artifact = { resourceId: 'source', kind: 'image' as const, mimeType: 'image/png', localReference, source: { localReference, origin } }
    expect(resolveChatComposerModelInputIssue({ ...input, resources: [{ resource: artifact }] })).toBeNull()
    const file = { ...artifact, source: { localReference } }
    expect(resolveChatComposerModelInputIssue({ ...input, resources: [{ resource: file }] })).toBeNull()
    const directory = { ...file, kind: 'directory' as const, localReference: { ...localReference, kind: 'directory' as const } }
    expect(resolveChatComposerModelInputIssue({ ...input, resources: [{ resource: directory }] })).toBe('local_file_reference')
    const workspaceReference = { ...directory.localReference, path: '/home/dev/code', target: { spaceId: 'space', directoryId: 'root', path: 'code', revision: 1 } }
    const workspaceDirectory = { ...resource, kind: 'directory' as const, source: { workspaceReference } }
    expect(resolveChatComposerModelInputIssue({ ...input, resources: [{ resource: workspaceDirectory }] })).toBeNull()
  })

  it('distinguishes unsupported conversation lookups from files that can still be attached as metadata', () => {
    const text = { ...model(['text']), toolCalling: false }
    const pdf = { resourceId: 'pdf', kind: 'pdf' as const, mimeType: 'application/pdf' }
    const input = { isLinuxWorkspace: true, model: text, resources: [{ resource: pdf }], resourceIds: ['pdf'] }
    expect(resolveChatComposerModelInputIssue(input)).toBeNull()
    expect(resolveChatComposerModelInputIssue({ ...input, hasSessionReferences: true })).toBe('reference_tools_unsupported')
    expect(resolveChatComposerModelInputIssue({ ...input, isLinuxWorkspace: false, hasBrowserReferences: true })).toBe('browser_tools_unsupported')
    expect(resolveChatComposerModelInputIssue({ ...input, hasBrowserReferences: true, model: { ...text, toolCalling: true } })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ ...input, hasSessionReferences: true, model: { ...text, toolCalling: true } })).toBeNull()
  })

  it('allows audio files even when the native format is unsupported', () => {
    const audioModel: LocalRuntimeModelOption = { ...model(['text', 'audio']), fileInputMimeTypes: ['audio/wav', 'audio/mpeg'] }
    const resources = [{ resource: { resourceId: 'audio-1', kind: 'audio' as const, mimeType: 'audio/mp4' } }]
    expect(resolveChatComposerModelInputIssue({ model: audioModel, resources, resourceIds: ['audio-1'] })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ model: { ...audioModel, fileInputMimeTypes: [...audioModel.fileInputMimeTypes, 'audio/mp4'] }, resources, resourceIds: ['audio-1'] })).toBeNull()
  })
  it('allows PDF files independently from native image capabilities', () => {
    const resources = [{ resource: { resourceId: 'pdf-1', kind: 'pdf' as const, mimeType: 'application/pdf' } }]
    expect(resolveChatComposerModelInputIssue({ model: model(['text', 'image']), resources, resourceIds: ['pdf-1'] })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ model: model(['text', 'pdf']), resources, resourceIds: ['pdf-1'] })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ model: model(['text']), resources, resourceIds: [] })).toBeNull()
  })

  it('allows image files on text-only models', () => {
    const input = {
      resourceIds: ['resource-1'],
      resources: [{ resource: { resourceId: 'resource-1', kind: 'image' as const, mimeType: 'image/png' } }],
    }

    expect(resolveChatComposerModelInputIssue({ ...input, model: model(['text']) })).toBeNull()
    expect(resolveChatComposerModelInputIssue({ ...input, model: model(['text', 'image']) })).toBeNull()
  })
})
