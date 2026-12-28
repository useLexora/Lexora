import type { NativeImage } from 'electron'
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { systemPreferences } from 'electron'

const finderScript = `function run(args) {
  ObjC.import('AppKit')
  const image = args[1] ? $.NSImage.alloc.initWithContentsOfFile(args[1]) : $()
  if (args[1] && image.isNil())
    throw Error('INVALID_APP_ICON')
  const workspace = $.NSWorkspace.sharedWorkspace
  if (!workspace.setIconForFileOptions(image, args[0], 0))
    throw Error('APP_ICON_FINDER_FAILED')
  workspace.noteFileSystemChanged(args[0])
}`

export async function syncMacosAppIcon(appId: string, icon: string | null, image: NativeImage | null) {
  const bundle = dirname(dirname(dirname(process.execPath)))
  if (!bundle.endsWith('.app') || dirname(process.execPath) !== join(bundle, 'Contents', 'MacOS'))
    throw new Error('APP_ICON_BUNDLE_UNAVAILABLE')

  const png = image?.resize({ width: 256, height: 256, quality: 'best' }).toPNG().toString('base64') ?? ''
  systemPreferences.setUserDefault('LexoraDockIconPNG', 'string', png)
  try {
    await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', finderScript, bundle, icon ?? ''], { timeout: 5000 })
  }
  finally {
    systemPreferences.postNotification(`${appId}.AppIconChanged`, {}, true)
  }
}
