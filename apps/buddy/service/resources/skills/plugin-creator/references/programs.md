# 本机程序与工作区

需要把目录交给本机工具处理时，使用 API 5 的桌面视图。普通文件预览、文档编辑或现有只读数据源能满足需求时，无需申请程序权限。

清单片段（将 `sample.tools` 换成自己的插件 ID）：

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

`target` 必须显式指定 `resource.menu`、`resource.header` 或 `files.sidebar`。入口绑定打开时的已授权目录，不能换成其他目录或传绝对路径。仅支持本机目录，WSL 和 SSH 不会回退到本机。插件可声明至多 16 个不重复的程序名，格式为 `^[a-z0-9][a-z0-9_+-]{0,63}$`，Windows 上也不写 `.exe`。安装和增加程序时由用户审核。以当前账户权限执行，工作目录不是沙箱：程序及其启动的其他程序可能访问工作区外文件、凭据和网络。此权限不属于 Agent 工具、后台入口、Worker 或 `shells` 候选检测。

```ts
import type { ViewContext } from './lexora'

export async function render(context: ViewContext, root: HTMLElement) {
  const { workspace } = context
  const result = await workspace.run('git', ['--version'])
  root.textContent = result.code === 0 ? result.stdout.trim() : 'Git unavailable'
}
```

- `run(name, args, { stdin?, env?, write? })` 直接传递参数数组，不拼接 shell 命令。程序由宿主从设置或本机 PATH 查找，不在项目内查找。环境只继承基础变量，可追加至多 64 项，不能重设 PATH。最多 2048 个参数，标准输入最多 2 Mi 个 UTF-16 代码单元。每次调用最多 25 秒。返回 `code, stdout, stderr, binary, truncated`；找不到程序返回 `-1`，非零退出码由插件处理。两个输出各保留至多 2 MiB，超出置 `truncated`；无效 UTF-8 标记 `binary`，NUL 原样保留。
- `stat(paths)` 按顺序返回类型、大小、修改标记及可执行标记；`readText(path)` 返回 `{text}`、`'binary'` 或 `'large'`（超过 2 MiB）。路径相对绑定根，使用 `/`，不使用 `.`、`..` 或符号链接。`stat` 和 `write` 分别最多 550 项。`onDidChange(listener)` 通知目录变化；重新可见时主动刷新，丢弃过期结果。
- 写操作列出 `write` 影响的相对路径，供宿主协调未保存编辑及文件锁。若命中未保存的文件，调用以 `Error('unsaved')` 失败。路径声明不限制程序实际可访问的文件。需要用户决定的操作先在聚焦视图中 `await workspace.confirm({title,content,accept,destructive})`，仅在返回 `true` 后复核状态并执行。不要为普通读取重复确认。
- 聚焦的文件侧栏通过 `openFile(path)` 在新页签打开原件。用 `setDiffProvider(async ({key,path}) => ...)` 注册文本比较，再 `openDiff({key,path,label})` 在所属文件页签显示；同一路径的不同 `key` 可独立打开。回调返回 `TextComparison`，宿主按需重新读取。
- 独立资源视图调用 `previewDiff({path,result,description?,backLabel?,share?})` 显示临时只读比较，插件保留右侧区域。`share` 为左栏占比，默认 0.6，范围 0.2–0.8。返回的 Promise 在关闭或替换时完成；主动关闭用 `closePreview()`。无需上报坐标。`result` 是 `{before,after}`（每侧最多 2 Mi 个 UTF-16 代码单元）或状态字符串，见 [API 类型](api.d.ts)。
