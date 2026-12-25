import { describe, expect, it } from 'vitest'
import { serviceLaunchSchema } from '../../../../shared/service/localServiceProtocol'
import { nodeServiceConfigSchema } from '../nodeServiceConfig'

describe('run event authority', () => {
  it('defaults an independent Node service to SQLite', () => {
    expect(nodeServiceConfigSchema.shape.storageAuthority.parse(undefined)).toBe('sqlite')
  })

  it('rejects old event writers at both service entry points', () => {
    for (const schema of [nodeServiceConfigSchema, serviceLaunchSchema]) {
      expect(schema.shape.storageAuthority.safeParse('legacy_jsonl').success).toBe(false)
      expect(schema.shape.storageAuthority.parse('sqlite')).toBe('sqlite')
    }
  })
})
