import type { MessageChannelContribution, MessageChannelPlan } from '../../../service/resources/skills/plugin-creator/references/api'
import type { ExtensionMessageChannel, ExtensionMessageChannelPlan } from '../extensionMessageChannels'
import { expect, expectTypeOf, it } from 'vitest'
import { addedExtensionPermissions, extensionManifestSchema, extensionPackageManifest } from '../extensionManifest'
import { messageChannelTextSchema, validateMessageChannelPlan } from '../extensionMessageChannels'

const channel = { id: 'alerts', name: 'Group alerts', protocol: 'feishu-webhook' } as const
const input = { schemaVersion: 1, apiVersion: 5, executionScope: 'service', engines: { lexora: '*' }, version: '1.0.0', id: 'tests.channel', name: 'Channels', entry: 'format.js', permissions: { messageChannels: [channel.protocol] }, contributes: { messageChannels: [channel] } }

it('keeps SDK plans aligned and reviews exactly the newly requested protocols', () => {
  expectTypeOf<MessageChannelContribution>().toEqualTypeOf<ExtensionMessageChannel>()
  expectTypeOf<MessageChannelPlan>().toEqualTypeOf<ExtensionMessageChannelPlan>()
  const current = extensionManifestSchema.parse(input)
  const upgrade = extensionManifestSchema.parse({ ...input, permissions: { messageChannels: ['telegram-bot', channel.protocol] }, contributes: { messageChannels: [channel, { ...channel, id: 'bot', protocol: 'telegram-bot' }] } })
  expect(addedExtensionPermissions(undefined, current.permissions)).toEqual(['messageChannels:feishu-webhook'])
  expect(addedExtensionPermissions(current.permissions, upgrade.permissions)).toEqual(['messageChannels:telegram-bot'])
  expect(addedExtensionPermissions(upgrade.permissions, current.permissions)).toEqual([])
  expect(extensionManifestSchema.parse(extensionPackageManifest(upgrade))).toEqual(upgrade)
  expect(extensionManifestSchema.parse({ ...input, format: 'source', entry: 'format.ts' }).entry).toBe('format.ts')
})

it.each([
  { apiVersion: 4 },
  { executionScope: 'desktop' },
  { entry: undefined },
  { entry: 'format.ts' },
  { entry: 'format.html' },
  { permissions: {} },
  { contributes: {} },
  { permissions: { messageChannels: ['other'] } },
  { permissions: { messageChannels: ['telegram-bot'] } },
  { permissions: { messageChannels: [channel.protocol, channel.protocol] } },
  { contributes: { messageChannels: [channel, channel] } },
  { contributes: { messageChannels: [{ ...channel, endpoint: 'https://example.invalid' }] } },
  { permissions: { ...input.permissions, network: ['https://example.invalid'] } },
  { permissions: { ...input.permissions, inference: true } },
  { permissions: { ...input.permissions, tasks: 'read' } },
  { permissions: { ...input.permissions, notifications: true } },
  { permissions: { ...input.permissions, clipboardWrite: true } },
  { contributes: { ...input.contributes, commands: [{ id: 'tests.channel.share', title: 'Share' }] } },
  { contributes: { ...input.contributes, settings: { modules: [{ id: 'tests.channel.config', title: 'Settings' }] } } },
  { dependencies: { 'tests.reader': '*' } },
])('rejects mixed, unbound or unsupported channel declarations: %j', (patch) => {
  expect(extensionManifestSchema.safeParse({ ...input, ...patch }).success).toBe(false)
})

const text = ' Keep\nthis exact text. '
const plans: MessageChannelPlan[] = [
  { protocol: 'feishu-webhook', body: { msg_type: 'text', content: { text } } },
  { protocol: 'dingtalk-webhook', body: { msgtype: 'text', text: { content: text } } },
  { protocol: 'telegram-bot', body: { text } },
  { protocol: 'weixin-ilink', body: { item_list: [{ type: 1, text_item: { text } }] } },
]
it.each(plans)('only accepts the authorized $protocol body and complete text', (plan) => {
  expect(validateMessageChannelPlan(plan, plan.protocol, text)).toEqual(plan)
  for (const altered of [{ ...plan, url: 'https://example.invalid' }, { ...plan, body: { ...plan.body, chat_id: 'another' } }, { ...plan, body: { ...plan.body, token: 'unexpected' } }])
    expect(() => validateMessageChannelPlan(altered, plan.protocol, text)).toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
  expect(() => validateMessageChannelPlan(plan, plan.protocol, text.trim())).toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
  expect(() => validateMessageChannelPlan(plan, plan.protocol === 'telegram-bot' ? channel.protocol : 'telegram-bot', text)).toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
})

it('rejects nested overrides, additional Weixin items and overlong text instead of truncating it', () => {
  const item = { type: 1, text_item: { text } }
  for (const item_list of [[item, item], [{ ...item, text_item: { text, to_user_id: 'another' } }]])
    expect(() => validateMessageChannelPlan({ protocol: 'weixin-ilink', body: { item_list } }, 'weixin-ilink', text)).toThrow('EXTENSION_MESSAGE_CHANNEL_INVALID_RESULT')
  expect(messageChannelTextSchema.parse('🔔'.repeat(2048))).toHaveLength(4096)
  expect(messageChannelTextSchema.safeParse(`${'🔔'.repeat(2048)}!`).success).toBe(false)
  expect(messageChannelTextSchema.safeParse(' \n ').success).toBe(false)
})
