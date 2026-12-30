---
title: "Views and interaction"
description: "Choose pages, resource tabs, mounted panels, menus and input commands."
---

# Views and interaction

Decide how users enter the feature, where they interact, and how they reopen it after closing.

## Choose a surface

| Need | Contribution |
| --- | --- |
| Independent navigation page | `navigation` referencing a `resource: "none"` view |
| File or general tool tab | `location: "context"`, opened by a command, handler or launcher |
| Workbench or pane panel | A `kind: "view"` placement with target and presentation |
| Host content area or control | `kind: "slot"` / `"control"`, with host-owned placement and fallback |
| Decoration without pointer input | `kind: "decoration"` on a public anchor |

Render with `render(context, container)`. The container fills its isolated viewport with no default padding. The plugin owns its layout and cannot access the parent DOM. Prebuild Vue or React into browser modules; see [Dependencies](./workers).

## Commands and menus

Declare commands and register matching handlers in the background. Use `hidden: true` for commands intended only for your views. A slash declaration uses `/plugin-call-name:command` and runs without automatically requesting a model.

Menus place declared commands in public targets. Selected text is supplied only after a click and with selectedContent permission; files use their own resource permission. An input menu may return `{insertText}`; the host inserts it only into the unchanged original draft and does not send it.

```ts
context.subscriptions.add(
  context.commands.register(`${context.extension.id}.open`, async () => {
    await context.views.open(`${context.extension.id}.panel`)
  }),
)
```

## Placement and visibility

Presentation describes the outer frame's position, dimensions and order. Background `placements.show/hide` opens or closes regular mounts; a view can update its frame with setPresentation. Keep the originating pane instanceId across asynchronous operations.

The `when` condition uses public page context. Visibility callbacks report whether the view is actually visible. A hidden view may retain its instance and subscriptions; the plugin decides whether to pause media or animation. Restoration should not replay user actions.

For slots and controls, show/hide changes availability in the current background lifecycle. Store persistent preferences separately. `setActive(false)` yields to the host's default content when the plugin has nothing to display.

## Workspace programs

In an API 5 desktop plugin (`executionScope: "desktop"`), explicitly target `files.sidebar`, `resource.header` or `resource.menu` in the launcher. The folder bound when the view opens determines where programs run. The plugin cannot switch targets. This feature is unavailable in 0.27.1 or earlier.

- Local folders: declare `permissions.programs: ["git"]`. Users can select a local executable or restore automatic discovery in [native settings](./settings#native-settings).
- WSL or SSH folders: both reads and writes also require `permissions.remotePrograms: ["git"]`. This list must be a subset of `programs` and requires separate user review. The target needs a runtime that supports workspace programs and the program itself. Remote execution never uses a locally configured path or falls back to the local machine.

```ts
const result = await context.workspace.run('git', ['--version'])
if (result.code === 0)
  root.textContent = result.stdout.trim()
```

Pass arguments as an array and the program name without a path or extension. For example, use the same `run` method to read Git history or stage changes, and parse the results in your plugin. Review the [runtime boundaries](./permissions#runtime-boundaries) first.

Use `listDirectories(path?, cursor?)` to page through immediate subdirectories. Omit the path for the bound root. Returned `paths` are relative to that root; stop when `nextCursor` is `null`. Use `stat` and `readText` with relative paths and `onDidChange` for folder changes. When confirmation is appropriate, wait for `confirm` to return `true` and recheck the state before acting. For writes, list affected relative paths in the `write` option of `run` to coordinate file locks and unsaved edits.

In a file sidebar, call `openFile` for the original file. Fetch both texts in the plugin and call `await context.workspace.openDiff({ key, path, label, result: { before, after } })` to show a read-only snapshot. The host reuses the tab and updates its snapshot when `viewId`, `key` and `path` match. Each panel can hold up to 64 file comparisons, with a total of 16 Mi UTF-16 code units across both sides of all comparisons.

In a resource view, `await context.workspace.previewDiff({ path, result: { before, after } })` shows a temporary read-only comparison on the left while the plugin keeps the right pane. Temporary comparisons do not count toward the file comparison limits. The promise resolves when the comparison closes or is replaced.

## Read-only data and bound scope

Presentation, data sources and authorization are independent. Declare each source needed in the manifest:

```json
{ "permissions": { "data": ["task.metrics", "context.usage"] } }
```

`context.data.read({ source, scope: 'bound' })` reads a snapshot; `observe(query, listener)` observes changes. Both use only the scope bound by the host to this instance. They accept no arbitrary `taskId`, `branchId` or `actorId`, and never follow another pane's focus. An unbound page returns `no_target`; mounting in a footer, decoration or slot does not grant access. Backgrounds and Workers have no global data entry point.

| Source | Scope and values |
| --- | --- |
| `task.metrics` | Visible branch run tree of the bound task; `turns`, `steps`, input/output and cache tokens, and `throughput` |
| `context.usage` | Model context for the bound task, branch and actor; `tokens`, `window`, `percent`, not historical token totals |

Statistics share the built-in task panel's source, but that panel defaults to the whole task: compare only equivalent scopes. `throughput.tokensPerSecond` divides valid samples' total output tokens by their total output duration. With no valid samples it is `null` and `samples` is 0. Do not invent missing context or timing facts.

Snapshots are read-only `{ source, status, value }`. Only `ready` has a value. `denied` means missing source permission, `no_target` means no binding, and `unavailable` means temporarily unavailable; all three have null values. Do not show them as zero or retain another task's value. Protocol and transport failures still reject direct-read promises.

```ts
import type { ViewContext } from './lexora'

export function render(context: ViewContext, container: HTMLElement) {
  context.data.observe({ source: 'task.metrics', scope: 'bound' }, (snapshot) => {
    container.textContent = snapshot.status === 'ready'
      ? `Turns ${snapshot.value.turns} · Steps ${snapshot.value.steps}`
      : ''
  })
}
```

`observe` asynchronously delivers the initial state, including denied, and keeps observing after no_target. Do not read first and then observe. Its Disposable stops callbacks early; view closure or signal cancellation cleans up subscriptions. Recovery supplies the current snapshot, not every intermediate value. The underlying `data:changed` event does not establish an observation by itself; normally no extra event listener is needed.

## Editor interactions

`setDocumentInfo({title,dirty})` changes metadata, not file content. Use onBeforeClose to wait for saving, and maintain recovery drafts during editing; see [Files and documents](./files).

Clipboard read/write requires independent permissions and foreground visibility and focus. Text plus HTML is limited to 4 MiB. Operations fail after closing or losing focus; use `context.clipboard` instead of `navigator.clipboard`.

## Verify the interface

Check independent instances, page switching, theme changes, reopen paths and disabling. For data views, also check pane binding, per-source denial, no-target state, recovery and revocation, not just rendered numbers. Replacement controls also need stale-proposal rejection and a working default fallback on failure.
