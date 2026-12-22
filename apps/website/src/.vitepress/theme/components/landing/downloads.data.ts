import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { defineLoader } from 'vitepress'
import { matchDownloadAsset, parseDownloadRelease } from './landingDownloads'

const platforms = [
  ['windows', 'windows', 'x64', 'nsis'],
  ['macOS', 'macos', 'arm64', 'dmg'],
  ['linuxDeb', 'linux', 'x64', 'deb'],
  ['linuxArch', 'linux', 'x64', 'pacman'],
  ['android', 'android', 'universal', 'apk'],
] as const

function createDownloadMenu(raw: unknown) {
  const release = parseDownloadRelease(raw)
  if (!release)
    throw new Error('Expected a published stable Lexora release')

  const items = platforms.map(([id, system, architecture, format]) => {
    const asset = matchDownloadAsset(release, system, architecture, format)
    if (!asset)
      throw new Error(`Missing ${id} download in ${release.tag}`)
    return { id, system, name: asset.name, url: asset.url }
  })
  return { tag: release.tag, url: release.url, items }
}

declare const data: ReturnType<typeof createDownloadMenu> | null
export { data }

export default defineLoader({
  async load() {
    const file = process.env.WEBSITE_RELEASE_FILE
    if (!file)
      return null
    return createDownloadMenu(JSON.parse(await readFile(file, 'utf8')))
  },
})
