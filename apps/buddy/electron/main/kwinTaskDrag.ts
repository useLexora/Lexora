import type { BrowserWindow, Point } from 'electron'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { TASK_DRAG_CARD } from '../shared/contentWindowDragBadge'

const previewScope = `lexora-drag-${randomUUID()}`
const exec = promisify(execFile)
const service = 'org.kde.KWin'
const scripting = 'org.kde.kwin.Scripting'
const call = (object: string, method: string, ...args: string[]) => exec('qdbus6', [service, object, method, ...args], { timeout: 1500, maxBuffer: 8192 })

export function supportsKwinTaskDrag() {
  return process.platform === 'linux' && !!process.env.XDG_RUNTIME_DIR && !!(process.env.WAYLAND_DISPLAY || process.env.WAYLAND_SOCKET)
    && /(?:^|:)(?:KDE|plasma)(?:$|:)/i.test([process.env.XDG_CURRENT_DESKTOP, process.env.DESKTOP_SESSION].join(':'))
}

export function supportsKwinCursorPreview(): Promise<boolean> {
  if (!supportsKwinTaskDrag())
    return Promise.resolve(false)
  return call('/Scripting', `${scripting}.isScriptLoaded`, previewScope).then(() => true, () => false)
}

export async function captureKwinTaskCard(source: BrowserWindow, origin: Point, zoom: number) {
  const box = {
    x: Math.round(origin.x * zoom),
    y: Math.round(origin.y * zoom),
    width: Math.round(TASK_DRAG_CARD.width * zoom),
    height: Math.round(TASK_DRAG_CARD.height * zoom),
  }
  const [width, height] = source.getContentSize()
  if (box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height)
    return
  const image = await source.webContents.capturePage(box).catch(() => null)
  return image && !image.isEmpty() ? image.toPNG() : undefined
}

export async function showKwinTaskPreview(zoom: number, png: Uint8Array, lifetime: number, signal: AbortSignal, native = false) {
  // KWin caches the focus visibility rule with the QML URL.
  const slot = path.join(process.env.XDG_RUNTIME_DIR!, `${previewScope}-${native ? 'native' : 'pointer'}-${zoom}`)
  const root = await mkdir(slot, { mode: 0o700 }).then(() => slot, (error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST')
      return mkdtemp(`${slot}-`)
    throw error
  })
  const name = path.basename(root)
  const file = path.join(root, 'Preview.qml')
  const qml = `import QtQuick
import QtQuick.Window
import QtCore
import org.kde.kwin as WM

Window {
    title: ${JSON.stringify(name)}
    width: ${Math.round(TASK_DRAG_CARD.width * zoom)}
    height: ${Math.round(TASK_DRAG_CARD.height * zoom)}
    x: WM.Workspace.cursorPos.x - ${Math.round(TASK_DRAG_CARD.grabX * zoom)}
    y: WM.Workspace.cursorPos.y - ${Math.round(TASK_DRAG_CARD.grabY * zoom)}
    flags: Qt.ToolTip | Qt.FramelessWindowHint | Qt.WindowDoesNotAcceptFocus | Qt.WindowTransparentForInput | Qt.WindowStaysOnTopHint
    visible: card.status === Image.Ready${native ? '' : ` && WM.Workspace.activeWindow !== null && WM.Workspace.activeWindow.pid === ${process.pid}`}
    color: "transparent"
    property bool presented: false
    onFrameSwapped: {
        if (visible && !presented) {
            presented = true
            state.setValue("presented", true)
            state.sync()
        }
    }
    Settings {
        id: state
        location: Qt.resolvedUrl("frame.ini")
    }
    Image {
        id: card
        anchors.fill: parent
        source: "card.png"
        cache: false
    }
    WM.DBusCall {
        id: unload
        service: "${service}"
        path: "/Scripting"
        dbusInterface: "${scripting}"
        method: "unloadScript"
        arguments: [${JSON.stringify(name)}]
    }
    Timer {
        interval: ${lifetime}
        running: true
        onTriggered: unload.call()
    }
}`
  let loaded = false
  let presented = false
  const release = async () => {
    if (loaded)
      await call('/Scripting', `${scripting}.unloadScript`, name).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
  try {
    const options = { flag: 'wx', mode: 0o600, signal }
    await writeFile(file, qml, options)
    await writeFile(path.join(root, 'card.png'), png, options)
    signal.throwIfAborted()
    const { stdout } = await call('/Scripting', `${scripting}.loadDeclarativeScript`, file, name)
    const id = stdout.trim()
    if (!/^\d+$/.test(id))
      return false
    loaded = true
    signal.throwIfAborted()
    await call(`/Scripting/Script${id}`, 'org.kde.kwin.Script.run')
    const ready = path.join(root, 'frame.ini')
    const deadline = performance.now() + 800
    while (!(await stat(ready, { throwIfNoEntry: false }))?.size) {
      if (performance.now() >= deadline)
        return false
      await delay(16, undefined, { signal })
    }
    await rm(path.join(root, 'card.png'))
    signal.throwIfAborted()
    signal.addEventListener('abort', () => {
      void release().catch(() => {})
    }, { once: true })
    presented = true
    return true
  }
  finally {
    if (!presented)
      await release()
  }
}

export async function prepareKwinTaskDrop(name: string, drop: Point, zoom: number): Promise<boolean> {
  const root = await mkdtemp(path.join(process.env.XDG_RUNTIME_DIR!, 'lexora-task-drop-'))
  const file = path.join(root, 'place.js')
  const script = `
const name = ${JSON.stringify(name)};
function unload() {
    callDBus("${service}", "/Scripting", "${scripting}", "unloadScript", name);
}
const timer = new QTimer();
timer.singleShot = true;
timer.interval = 5000;
timer.timeout.connect(unload);
timer.start();
const source = workspace.activeWindow;
if (source && source.normalWindow && source.pid === ${process.pid}) {
    const x = source.clientGeometry.x + ${Math.round(drop.x * zoom)};
    const y = source.clientGeometry.y + ${Math.round(drop.y * zoom)};
    const output = workspace.screenAt({ x: x, y: y });
    const area = workspace.clientArea(KWin.MaximizeArea, output, workspace.currentDesktop);
    workspace.windowAdded.connect(function (w) {
        if (w.pid !== ${process.pid} || !w.normalWindow || w.caption !== name)
            return;
        const width = Math.min(w.frameGeometry.width, area.width);
        const height = Math.min(w.frameGeometry.height, area.height);
        w.frameGeometry = {
            x: Math.max(area.x, Math.min(x - ${Math.round(TASK_DRAG_CARD.grabX * zoom)}, area.x + area.width - width)),
            y: Math.max(area.y, Math.min(y - ${Math.round(TASK_DRAG_CARD.grabY * zoom)}, area.y + area.height - height)),
            width: width, height: height
        };
        unload();
    });
} else {
    unload();
}`
  try {
    await writeFile(file, script, { flag: 'wx', mode: 0o600 })
    const { stdout } = await call('/Scripting', `${scripting}.loadScript`, file, name)
    const id = stdout.trim()
    if (!/^\d+$/.test(id))
      return false
    await call(`/Scripting/Script${id}`, 'org.kde.kwin.Script.run')
    return true
  }
  catch {
    await call('/Scripting', `${scripting}.unloadScript`, name).catch(() => {})
    return false
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
}

export function holdKwinDropWindowTitle(child: BrowserWindow, name: string, fallback: string) {
  let title = fallback
  const holdTitle = (event: Electron.Event, updated: string) => {
    event.preventDefault()
    title = updated
  }
  child.on('page-title-updated', holdTitle)
  child.once('show', async () => {
    const deadline = performance.now() + 5000
    try {
      while (!child.isDestroyed() && performance.now() < deadline) {
        const result = await call('/Scripting', `${scripting}.isScriptLoaded`, name)
        if (result.stdout.trim() !== 'true')
          break
        await delay(20)
      }
    }
    catch {}
    finally {
      if (!child.isDestroyed()) {
        child.off('page-title-updated', holdTitle)
        child.setTitle(title)
      }
    }
  })
}

export async function verifyKwinTaskReturn(source: BrowserWindow, release: Point, target: BrowserWindow, enter: Point): Promise<boolean> {
  const root = await mkdtemp(path.join(process.env.XDG_RUNTIME_DIR!, 'lexora-task-return-'))
  const name = path.basename(root)
  const file = path.join(root, 'Verify.qml')
  const sourceZoom = source.webContents.getZoomFactor()
  const targetZoom = target.webContents.getZoomFactor()
  const qml = `import QtQuick
import QtCore
import org.kde.kwin as WM

QtObject {
    property Settings result: Settings { location: Qt.resolvedUrl("result.ini") }
    function verify() {
        const origins = Array.from(WM.Workspace.windows).filter(w => w.normalWindow && w.pid === ${process.pid} && w.captionNormal === ${JSON.stringify(source.getTitle())});
        const origin = origins.length === 1 ? origins[0] : WM.Workspace.activeWindow;
        if (origins.length !== 1 && !(${source.isFocused()} && origins.includes(origin))) return false;
        const point = Qt.point(origin.clientGeometry.x + ${release.x * sourceZoom}, origin.clientGeometry.y + ${release.y * sourceZoom});
        const surface = Array.from(WM.Workspace.windowAt(point, -1)).find(w => !w.caption.startsWith(${JSON.stringify(previewScope)}));
        if (!surface || surface === origin || !surface.normalWindow || surface.pid !== ${process.pid} || surface.captionNormal !== ${JSON.stringify(target.getTitle())}) return false;
        const rect = surface.clientGeometry;
        return Math.abs(point.x - rect.x - ${enter.x * targetZoom}) <= 2
            && Math.abs(point.y - rect.y - ${enter.y * targetZoom}) <= 2;
    }
    Component.onCompleted: {
        result.setValue("accepted", verify());
        result.sync();
    }
}`
  let loaded = false
  try {
    await writeFile(file, qml, { flag: 'wx', mode: 0o600 })
    const { stdout } = await call('/Scripting', `${scripting}.loadDeclarativeScript`, file, name)
    const id = stdout.trim()
    if (!/^\d+$/.test(id))
      return false
    loaded = true
    await call(`/Scripting/Script${id}`, 'org.kde.kwin.Script.run')
    return (await readFile(path.join(root, 'result.ini'), 'utf8')).split(/\r?\n/).includes('accepted=true')
  }
  finally {
    if (loaded)
      await call('/Scripting', `${scripting}.unloadScript`, name).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
}
