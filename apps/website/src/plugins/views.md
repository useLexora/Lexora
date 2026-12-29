---
title: "视图与交互"
description: "为插件选择页面、资源标签、挂载面板、菜单或输入命令。"
---

# 视图与交互

先决定用户从哪里进入、在哪里操作、关闭后如何再次打开，再选择视图与入口。

## 选择呈现方式

| 需求 | 声明与行为 |
| --- | --- |
| 独立导航页面 | `navigation` 引用 `resource: "none"` 的视图 |
| 文件标签或通用工具标签 | `location: "context"`，用命令、文件关联或启动入口打开 |
| 工作台或分屏中的面板 | `placements` 的 `kind: "view"`，声明 `target` 与 `presentation` |
| 宿主内容区或控件 | `kind: "slot"` / `"control"`，由宿主提供位置和默认回退 |
| 不接收指针的装饰 | `kind: "decoration"`，绑定正式锚点 |

`render(context, container)` 在独立隔离页面中运行。容器填满视口、无默认内边距，插件负责自己的布局；不读取父页面 DOM。Vue、React 等先构建为浏览器模块，见[依赖与计算](./workers)。

## 命令与菜单

命令须同时在 `contributes.commands` 声明并在后台注册。仅供自己视图调用的命令可设 `hidden: true`。输入命令添加 `slash: {name, description?}`，使用 `/插件调用名:命令`，不会自动向模型发起请求。

`contributes.menus` 把命令放进公开菜单目标。仅用户点击且声明 `selectedContent` 后才提供相应文本；文件仍使用独立资源权限。输入菜单返回 `{insertText}` 时，宿主只向未被修改的原草稿插入文本，不自动发送。

```ts
context.subscriptions.add(
  context.commands.register(`${context.extension.id}.open`, async () => {
    await context.views.open(`${context.extension.id}.panel`)
  }),
)
```

## 挂载与可见性

挂载内容和外框分开定义。`presentation` 提供位置、尺寸和顺序，后台 `placements.show/hide` 打开或关闭面板；视图 `setPresentation` 调整自身外框。进入分屏时固定原 `instanceId`，异步完成后不重新选择焦点。

`when` 使用宿主公开页面上下文控制可用性；`visible/onVisibilityChange` 反馈实际可见状态。隐藏可能保留实例和订阅，暂停动画或媒体由插件决定。实例恢复不意味着应重放用户操作。

插槽和控件的 `show/hide` 表示当前宿主生命周期中的启用状态。持久偏好由插件保存，`setActive(false)` 可表示当前没有可展示内容，宿主随后呈现默认内容。

## 本机程序与工作区

在 API 5 桌面插件中，将 `permissions.programs` 设为 `["git"]`，为入口明确指定 `files.sidebar`、`resource.header` 或 `resource.menu`。视图绑定到打开时的本机目录。此能力需要支持程序权限的新版本，0.27.1 及更早版本不可用。WSL 和 SSH 不会回退到本机执行。

```ts
const result = await context.workspace.run('git', ['--version'])
if (result.code === 0)
  root.textContent = result.stdout.trim()
```

参数按数组传递，程序名称不含路径或扩展名。添加 `type: "string", program: "git", default: ""` 的设置项，用户即可选择本机程序或恢复自动检测。调用前请了解[程序权限](./permissions#运行环境)。

用 `stat` 和 `readText` 读取相对路径，用 `onDidChange` 监听目录变化。需要确认时先调用 `confirm`，再检查数据是否仍然有效。运行程序时通过 `write` 列出受影响的相对路径，以协调文件锁和未保存编辑。

文件侧栏可用 `openFile` 打开原件，或注册 `setDiffProvider` 后调用 `openDiff` 打开独立的差异页签。在资源视图调用 `await context.workspace.previewDiff({ path, result: { before, after } })`，左侧显示只读比较，右侧仍由插件使用。关闭或替换比较时，等待结束。

## 只读数据与绑定范围

视图呈现位置、数据来源与访问权限相互独立。先在清单逐项声明：

```json
{ "permissions": { "data": ["task.metrics", "context.usage"] } }
```

`context.data.read({ source, scope: 'bound' })` 读取当前快照，`observe(query, listener)` 持续观察。两者只访问宿主为当前实例绑定的范围，不接受任意 `taskId`、`branchId` 或 `actorId`，也不跟随其他分屏焦点。没有绑定的页面返回 `no_target`；挂载到 footer、装饰或插槽不会自动获得授权。后台与 Worker 没有此全局数据入口。

| 来源 | 范围与数据 |
| --- | --- |
| `task.metrics` | 绑定任务的可见分支运行树；回合 `turns`、步数 `steps`、输入/输出与缓存 token、`throughput` |
| `context.usage` | 绑定任务、分支与角色的模型上下文；`tokens`、`window`、`percent`，不是历史累计 token |
| `repository.changes` | 入口绑定目录的分支、变更路径及暂存区和工作区状态，最多 500 项 |
| `repository.history` | 入口绑定目录的分支、提交、父提交、标签、作者、时间与摘要，最多 200 条 |

仓库数据绑定到从 `files.sidebar`、`resource.menu` 或 `resource.header` 打开视图时的已授权目录。`limited` 为 true 表示只返回了部分结果。聚焦的文件侧栏可调用 `await context.data.openChange(path, mode)`，路径须来自最近的变更快照。默认 `'editor'` 打开文件，`'preview'` 在新标签页中预览，两者仅适用于未删除的文件。传入 `'index'` 比较 HEAD 与暂存区，传入 `'working'` 比较暂存区与磁盘文件。差异视图要求对应组存在变更，支持已删除的文件。插件只收到打开结果，文件内容由宿主显示。

文件侧栏同时声明 `permissions.repositoryWrite: true` 和 `repository.changes` 数据权限后，可在用户操作时调用 `context.data.applyChange({ kind: 'stage', path })`。`unstage` 取消暂存，`discard` 恢复已跟踪文件的未暂存更改。`context.data.applyChange({ kind: 'commit', message })` 仅提交暂存区。提交和丢弃都需用户确认。`stale` 表示仓库已变化，请等待用户检查新快照。

统计与内置任务面板同源，但内置面板默认全任务，只有范围相同时才可直接比较。`throughput.tokensPerSecond` 是有效样本的输出 token 总数除以输出阶段总时长；无有效样本时为 `null`，`samples` 为 0。缺失上下文或计时事实不能推测补齐。

快照是只读的 `{ source, status, value }`。`ready` 表示读取成功，仓库数据返回 `null` 时说明该目录没有仓库。`denied` 表示缺少来源权限，`no_target` 表示无绑定，`unavailable` 表示暂不可用。仓库数据的 `git_missing` 表示当前工作环境未检测到 Git，`git_invalid` 表示手动选择的程序不可用。非 `ready` 状态下 `value` 为空，请清除旧值。直接读取的协议或运输错误仍会拒绝 Promise。

```ts
import type { ViewContext } from './lexora'

export function render(context: ViewContext, container: HTMLElement) {
  context.data.observe({ source: 'task.metrics', scope: 'bound' }, (snapshot) => {
    container.textContent = snapshot.status === 'ready'
      ? `回合 ${snapshot.value.turns} · 步数 ${snapshot.value.steps}`
      : ''
  })
}
```

`observe` 异步交付初始状态，无权限也交付 denied，无绑定也继续等待后续变化，不需要先 read 再 observe。返回的 Disposable 可提前停止回调；视图关闭或 signal 取消会清理订阅。恢复只保证当前快照，不重放每个中间值。底层 `data:changed` 事件不会自行建立观察，通常不必再订阅它。

## 编辑器交互

交互视图可通过 `setDocumentInfo({title,dirty})` 更新名称和修改标记；它不会保存内容。`onBeforeClose` 可等待保存并决定是否继续关闭，仍应持续维护恢复草稿，见[文件与文档](./files)。

复制粘贴通过 `context.clipboard.read/write`，需要独立权限及前台可见焦点。文本与 HTML 合计最多 4 MiB；关闭或失焦后操作会失败。浏览器的 `navigator.clipboard` 不替代宿主接口。

## 验证界面

检查两份实例的状态独立、切换页面后的行为、主题变化、关闭与重新打开入口，以及停用后的清理。数据视图另检查分屏绑定、逐来源拒绝、无目标、恢复与撤权，不能只验证数字显示。控件还要验证旧版本提交被拒绝和失败时宿主默认内容可用。
