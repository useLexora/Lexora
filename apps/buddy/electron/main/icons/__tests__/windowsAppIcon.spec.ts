import { expect, it } from 'vitest'
import { isManagedShortcut } from '../windowsAppIcon'

const target = 'C:\\Users\\Example\\Programs\\Lexora Buddy\\Lexora Buddy.exe'
const appId = 'example.LexoraBuddy'

it('recognizes the installed executable and previous icon exports after a data move', () => {
  for (const icon of [undefined, '', target.toLowerCase(), 'D:\\旧数据\\device\\app-icon\\lexora-buddy-minimal.ico', 'D:\\data\\device\\app-icon\\lexora-buddy-custom-c7e71391-34dd-4167-97c9-7c068b1936d0.ico'])
    expect(isManagedShortcut({ target, icon, iconIndex: 0, appUserModelId: appId }, target, appId)).toBe(true)
  expect(isManagedShortcut({ target }, target, appId)).toBe(true)
})

it('preserves a manual icon, resource index, different app identity or another installation', () => {
  for (const link of [
    { target, icon: 'C:\\Pictures\\lexora-buddy-minimal.ico' },
    { target, icon: 'C:\\data\\device\\app-icon\\lexora-buddy-custom-not-an-id.ico' },
    { target, icon: 'C:\\data\\device\\app-icon\\lexora-buddy-minimal.png' },
    { target, icon: 'C:\\Windows\\System32\\imageres.dll', iconIndex: 13 },
    { target, icon: target, iconIndex: 1 },
    { target, appUserModelId: `${appId}.Test` },
    { target: 'D:\\Portable\\Lexora Buddy.exe' },
  ]) {
    expect(isManagedShortcut(link, target, appId)).toBe(false)
  }
})
