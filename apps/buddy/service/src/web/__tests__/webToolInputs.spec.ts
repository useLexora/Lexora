import { expect, it } from 'vitest'
import { fetchParameters, fetchTargets, searchQueries } from '../webToolInputs'

const url = 'https://docs.example.org/guide'
const ref = 'doc:returned'

it('explains the two-step fetch when find is used before a snapshot exists', () => {
  expect(fetchParameters.properties.find).toMatchObject({ description: expect.stringMatching(/first fetch.*then.*returned doc:.*find/i) })
  for (const input of [{ url }, { urls: [url] }, { ref: 'src:returned' }, { refs: [ref] }]) {
    expect(() => fetchTargets({ ...input, find: 'target' }))
      .toThrow(/^Invalid web fetch parameters: First fetch.*URL.*src:.*Then.*returned doc: ref.*add find/)
  }
  expect(fetchTargets({ url })).toEqual([url])
  expect(fetchTargets({ ref, find: 'target', offset: 12 })).toEqual([ref])
  expect(fetchTargets({ ref, section: 2, offset: 42 })).toEqual([ref])
})

it('keeps local navigation, provider selection and cursor continuation mutually constrained', () => {
  expect(() => fetchTargets({ url, offset: 0 })).toThrow(/returned doc:.*add offset/)
  expect(() => fetchTargets({ ref: 'src:returned', section: 2 })).toThrow(/returned doc:.*add section/)
  expect(() => fetchTargets({ ref, find: 'target', section: 1 })).toThrow(/find or section, not both/)
  expect(() => fetchTargets({ refs: ['src:returned', ref], provider: 'local' })).toThrow(/omit provider/i)
  expect(() => fetchTargets({ ref, cursor: 'cursor' })).toThrow(/original url/)
  expect(() => fetchTargets({ url, ref })).toThrow(/exactly one/)
  expect(() => fetchTargets({ ref: 'unknown' })).toThrow(/never invent refs/)
  const unsupported = { url, limit: 10 }
  expect(() => fetchTargets(unsupported)).toThrow(/^Invalid web fetch parameters/)
  expect(fetchTargets({ url, cursor: 'cursor' })).toEqual([url])
})

it('accepts up to four distinct targets or queries and rejects blank or duplicate entries', () => {
  const queries = ['one', 'two', 'three', 'four']
  const urls = queries.map(term => `${url}/${term}`)
  expect(fetchTargets({ urls })).toEqual(urls)
  expect(searchQueries({ queries })).toEqual(queries)
  for (const values of [[...queries, 'five'], ['one', ' one '], [' ']]) {
    expect(() => searchQueries({ queries: values })).toThrow(/^Invalid web search parameters/)
    expect(() => fetchTargets({ urls: values })).toThrow(/^Invalid web fetch parameters/)
  }
})
