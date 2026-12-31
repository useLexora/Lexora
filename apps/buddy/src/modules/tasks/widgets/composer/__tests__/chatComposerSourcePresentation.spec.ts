import type { ChatPromptContextOption } from '@/modules/prompt-input'
import { describe, expect, it } from 'vitest'
import { translateBuddy } from '@/i18n/buddyMessages'
import { composerPathHints } from '../../../model/composer/composerPathHints'
import { composerDirectoryBreadcrumbs, describeChatComposerSource, getChatComposerSourceRoot } from '../chatComposerSourcePresentation'

const file: ChatPromptContextOption = {
  category: 'space',
  description: null,
  entryKind: 'file',
  kind: 'file',
  label: 'notes.txt',
  path: '/work/src/notes.txt',
  fileMetadata: { mimeType: 'text/plain', sizeBytes: 1024 },
  source: { bindingId: 'binding', relativePath: 'src/notes.txt', spaceId: 'space' },
  value: 'notes',
}
const t = (key: Parameters<typeof translateBuddy>[1]) => translateBuddy('zh-CN', key)

describe('composer source presentation', () => {
  it.each([
    ['/work/src/notes.txt', 'src/notes.txt', '/work'],
    ['/notes.txt', 'notes.txt', '/'],
    ['C:\\work\\src\\notes.txt', 'src/notes.txt', 'C:\\work'],
    ['C:\\notes.txt', 'notes.txt', 'C:\\'],
    ['\\\\server\\share\\notes.txt', 'notes.txt', '\\\\server\\share'],
  ])('separates the root from %s and keeps the workspace full path visible', (path, relativePath, root) => {
    const option = { ...file, path, source: { bindingId: 'binding', relativePath, spaceId: 'space' } }
    expect(getChatComposerSourceRoot(option)).toBe(root)
    expect(describeChatComposerSource(option, 'zh-CN', t, root)).toBe(`${path} · 1 KB`)
  })

  it('only offers visited ancestors of external folders and never navigates above the granted root', () => {
    const directory = { path: '/external/project/src/views', workingDirectory: '/work', status: 'ready' as const, hasMore: false }
    expect(composerDirectoryBreadcrumbs(directory)).toEqual([])
    expect(composerDirectoryBreadcrumbs(directory, new Set(['/work', '/external/project', '/external/project/src']))).toEqual([
      { name: 'project', path: '/external/project' },
      { name: 'src', path: '/external/project/src' },
      { name: 'views', path: '/external/project/src/views' },
    ])
    expect(composerDirectoryBreadcrumbs({ ...directory, workingDirectory: 'C:\\Root', path: 'C:\\Root\\src\\views' })).toEqual([
      { name: 'src', path: 'C:\\Root\\src' },
      { name: 'views', path: 'C:\\Root\\src\\views' },
    ])
  })

  it('keeps different roots distinguishable and describes workspace directories with their full path', () => {
    expect(describeChatComposerSource(file, 'zh-CN', t, null)).toBe('/work/src/notes.txt · 1 KB')
    const folder = { ...file, label: 'src', path: '/work/src', entryKind: 'directory' as const, source: { bindingId: 'binding', relativePath: 'src', spaceId: 'space' } }
    expect(describeChatComposerSource(folder, 'zh-CN', t, '/work', '/work')).toBe('/work/src · 目录')
    const external = { ...folder, category: 'external' as const, path: '/external/src' }
    expect(describeChatComposerSource(external, 'zh-CN', t, '/work', '/external')).toBe('目录')
  })

  it('keeps the distinguishing directory visible when identical filenames share a long suffix', () => {
    const paths = ['/root/project/src/ui/panels/main/index.ts', '/root/shared/src/ui/panels/main/index.ts', '/root/src/index.ts', '/root/file.txt']
    expect([...composerPathHints(paths).values()]).toEqual(['project/…/main', 'shared/…/main', 'src'])
    expect([...composerPathHints(['C:\\mirror-a\\modules', 'D:\\mirror-b\\modules']).values()]).toEqual(['mirror-a', 'mirror-b'])
  })

  it('describes clipboard images from metadata without exposing storage paths', () => {
    const clipboard = { ...file, category: 'current' as const, label: '[Image #1]', path: null, fileMetadata: { mimeType: 'image/png', sizeBytes: 77, nameSource: 'clipboard' as const } }
    expect(describeChatComposerSource(clipboard, 'zh-CN', t, null)).toBe('剪贴板 · PNG · 77 B')
  })

  it('localizes historical timestamps and keeps skill descriptions unchanged', () => {
    const createdAt = '2026-09-15T10:00:00.000Z'
    const history = { ...file, category: 'history' as const, path: null, fileMetadata: { ...file.fileMetadata!, createdAt } }
    const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(createdAt))
    expect(describeChatComposerSource(history, 'zh-CN', t, null)).toBe(`${date} · 1 KB`)
    expect(describeChatComposerSource({ ...file, kind: 'skill', description: 'A useful skill' }, 'zh-CN', t, null)).toBe('A useful skill')
  })
})
