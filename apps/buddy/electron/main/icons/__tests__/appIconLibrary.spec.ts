import type { AppIconLibrary } from '../appIconLibrary'
import { expect, it } from 'vitest'
import { CUSTOM_APP_ICON_LIMIT } from '../../../shared/desktopAppIcon'
import { appIconChange, isAppIconExport, savedAppIcons, withoutAppIcon } from '../appIconLibrary'

const first = 'custom-19ed9054-1441-46cf-b537-cfafefce1550'
const second = 'custom-a07885db-e933-4cbf-9790-bef0393fd34f'
const both: AppIconLibrary = { id: second, custom: [first, second] }

it('retains all imports in order for both preset and uploaded selections', () => {
  for (const id of ['default', 'minimal', second])
    expect(savedAppIcons.parse({ id, custom: [first, second] })).toEqual({ id, custom: [first, second] })
})

it('rejects dangling selections, duplicate ids, untrusted paths, preset deletion and oversized batches', () => {
  for (const value of [{ id: 'unknown', custom: [] }, { id: first, custom: [second] }, { id: 'default', custom: [first, first] }, { id: 'minimal', custom: ['custom-../x'] }])
    expect(savedAppIcons.safeParse(value).success).toBe(false)
  for (const id of ['default', 'minimal', 'custom-../../other', `${first}.png`])
    expect(appIconChange.safeParse({ action: 'remove', id }).success).toBe(false)
  for (const images of [[], Array.from({ length: CUSTOM_APP_ICON_LIMIT + 1 }).fill('data:image/png;base64,YWJj')])
    expect(appIconChange.safeParse({ action: 'import', images }).success).toBe(false)
})

it('keeps an unrelated selection, cancels a pending deletion target and never resurrects an already removed icon', () => {
  expect(withoutAppIcon(both, first, first)).toEqual({ id: second, custom: [second] })
  expect(withoutAppIcon(both, first, second)).toEqual({ id: first, custom: [first] })
  expect(withoutAppIcon(both, 'minimal', second)).toEqual({ id: 'minimal', custom: [first] })
  expect(withoutAppIcon(both, second, second)).toEqual({ id: 'default', custom: [first] })
  const remaining = withoutAppIcon(both, first, first)
  expect(withoutAppIcon(remaining, first, second)).toEqual({ id: 'default', custom: [] })
  expect(() => withoutAppIcon(remaining, first, first)).toThrow('MISSING_APP_ICON')
})

it('only cleans system exports, not retained gallery images or similarly named user files', () => {
  expect(isAppIconExport('lexora-buddy-minimal.png')).toBe(true)
  expect(isAppIconExport(`lexora-buddy-${first}.ico`)).toBe(true)
  for (const name of [`${first}.png`, 'lexora-buddy-default.png', 'lexora-buddy-other.png', 'lexora-buddy-minimal.png.bak', 'lexora-buddy-custom-abc.ico'])
    expect(isAppIconExport(name)).toBe(false)
})
