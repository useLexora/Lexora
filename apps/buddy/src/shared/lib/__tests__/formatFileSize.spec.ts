import { describe, expect, it } from 'vitest'
import { formatFileSize } from '../formatFileSize'

describe('formatFileSize', () => {
  it('formats bytes and keeps values below a unit boundary in the smaller unit', () => {
    expect(formatFileSize(512)).toBe('512 B')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(1024 * 1023.9)).toBe('1023.9 KB')
  })

  it('moves to the next unit when the displayed value rounds up to 1024', () => {
    expect(formatFileSize(1024 * 1024 - 1)).toBe('1 MB')
    expect(formatFileSize(1024 ** 3 - 1)).toBe('1 GB')
  })
})
