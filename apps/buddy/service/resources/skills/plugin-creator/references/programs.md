# 工作区程序

在 API 5 桌面视图中，通过 `context.workspace` 在绑定目录运行程序。例如，插件可调用 Git 查询状态与历史、读取对比内容、暂存或提交，自行解析结果并在写入前复核状态。普通文件预览、文档编辑或只读统计无需申请程序权限。

以下清单片段只申请本机执行（将 `sample.tools` 换成自己的插件 ID）：

```json
{
  "apiVersion": 5,
  "executionScope": "desktop",
  "permissions": { "programs": ["git"] },
  "contributes": {
    "views": [{ "id": "sample.tools.view", "title": "History", "entry": "view.ts", "resource": "none" }],
    "launchers": [{ "id": "sample.tools.history", "title": "History", "view": "sample.tools.view", "target": "resource.menu" }]
  }
}
```

`target` 必须显式指定 `resource.menu`、`resource.header` 或 `files.sidebar`。视图绑定打开时的已授权目录，由该目录决定执行端，插件不能另选目录或执行端。

- 本机目录：`permissions.programs` 声明可运行的程序名。宿主使用[本机程序设置](settings.md#设置)或本机 PATH 查找程序，不在项目内查找。
- WSL 或 SSH 目录：如需查看和写入，还要声明 `permissions.remotePrograms: ["git"]`。它必须是 `programs` 的子集，并由用户额外审核。目标端需有支持工作区程序的运行时和相应程序。远端不使用本机配置的可执行文件路径，也不会回退到本机执行。

安装或更新时用户审核新增的程序。最多声明 16 个不重复的程序名，格式为 `^[a-z0-9][a-z0-9_+-]{0,63}$`，Windows 上也不写 `.exe`。工作区不是沙箱：程序及其子进程以目标端账户权限运行，可能读写工作区外的文件、访问凭据和网络。此权限不属于 Agent 工具、后台入口、Worker 或 `shells` 候选检测。

```ts
import type { ViewContext } from './lexora'

export async function render(context: ViewContext, root: HTMLElement) {
  const { workspace } = context
  const result = await workspace.run('git', ['--version'])
  root.textContent = result.code === 0 ? result.stdout.trim() : 'Git unavailable'
}
```

- `run(name, args, { stdin?, env?, write? })` 直接传递参数数组，不拼接 shell 命令。环境只继承基础变量，可追加至多 64 项，不能重设 PATH。最多 2048 个参数，标准输入最多 2 Mi 个 UTF-16 代码单元。每次调用最多 25 秒。返回 `code, stdout, stderr, binary, truncated`；找不到程序返回 `-1`，非零退出码由插件处理。两个输出各保留至多 2 MiB，超出置 `truncated`；无效 UTF-8 标记 `binary`，NUL 原样保留。
- `listDirectories(path?, cursor?)` 分页列出直属子目录。省略 `path` 表示绑定根，返回 `{ paths, nextCursor }`；`paths` 为相对绑定根的路径，排除符号链接和不可用项。每页最多 250 项，可能为空，直到 `nextCursor` 为 `null`。按需限制扫描深度和页数。
- `stat(paths)` 按顺序返回类型、大小、修改标记及可执行标记；`readText(path)` 返回 `{text}`、`'binary'` 或 `'large'`（超过 2 MiB）。路径相对绑定根，使用 `/`，不使用 `.`、`..` 或符号链接。`stat` 和 `write` 分别最多 550 项。`onDidChange(listener)` 通知目录变化；重新可见时主动刷新，丢弃过期结果。
- 写操作列出 `write` 影响的相对路径，供宿主协调未保存编辑及文件锁。若命中未保存的文件，调用以 `Error('unsaved')` 失败。路径声明不限制程序实际可访问的文件。需要用户决定的操作先在聚焦视图中 `await workspace.confirm({title,content,accept,destructive})`，仅在返回 `true` 后复核状态并执行。不要为普通读取重复确认。
- 聚焦的文件侧栏通过 `openFile(path)` 在新页签打开原件。插件先获取两侧内容，再调用 `await workspace.openDiff({key,path,label,result:{before,after}})`。页签展示只读快照，不会在文件变化时自行读盘。按 `viewId`、`key` 和 `path` 复用页签，再次打开会更新快照；同一路径的不同 `key` 独立打开。同一面板最多 64 项，所有文件对比的两侧正文合计最多 16 Mi 个 UTF-16 代码单元。未能打开时返回 `false`。
- 独立资源视图调用 `previewDiff({path,result,description?,backLabel?,share?})` 显示临时只读比较，不占用文件对比页签的配额，插件保留右侧区域。`share` 为左栏占比，默认 0.6，范围 0.2–0.8。返回的 Promise 在关闭或替换时完成；主动关闭用 `closePreview()`。无需上报坐标。`result` 是 `{before,after}`（每侧最多 2 Mi 个 UTF-16 代码单元）或状态字符串，见 [API 类型](api.d.ts)。
