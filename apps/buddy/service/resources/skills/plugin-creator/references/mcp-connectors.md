# 随插件提供 MCP 连接

`contributes.mcpConnectors` 可独立声明远端 HTTPS 连接（API 4 起）或随包本机程序（实验性，API 5）。不需要其他贡献、`entry` 或额外插件权限。安装不等于启用、执行确认或工具调用授权。

通过 `engines.lexora` 限定实际支持此字段的宿主版本，不能仅凭 `apiVersion: 4` 宣称兼容所有 API 4 宿主。以下片段并入[插件清单](protocol.md)；保留插件身份，兼容范围填写目标宿主已确认的支持版本，不照搬其他能力的示例版本。

```json
{
  "apiVersion": 4,
  "contributes": {
    "mcpConnectors": [
      {
        "id": "legal-search",
        "name": "法规检索",
        "transport": "streamable-http",
        "url": "https://legal.example.com/mcp",
        "authentication": "bearer"
      }
    ]
  }
}
```

将示例地址替换为实际服务地址；此示例只声明连接及认证需求，不包含凭据。

## 声明约束

- 每项必填 `id`、`name`、`transport` 和对应传输字段，最多 16 个连接。`id` 为 1–64 个小写字母、数字、`-`、`_`，首字符只能是字母或数字，同包的 MCP 连接内不得重复；`name` 为 1–128 字符。
- `id` 是包内局部 ID，**不加插件 ID 前缀**，不是用户连接 ID。命令、视图、Skills 等贡献的前缀规则不适用于这里。宿主按插件来源区分连接；作者不拼接宿主内部 ID，也不能接管用户或其他包的连接。
- `transport: "streamable-http"` 必填 `url`、`authentication`。URL 最长 2048 字符，必须是 HTTPS 且不含 userinfo。不要把 Token、密码、API Key 或其他秘密放在 URL、清单或包内资源中。
- 远端的 `authentication` 必须显式提供，为 `none`、`bearer` 或 `oauth`，仅声明认证需求。凭据由用户在宿主中配置，不随插件分发；不允许请求头、凭据、`credential` 或 `deferred` 字段。声明 `oauth` 不代表任意目标宿主都支持完整登录流程，需核对实际支持。

## 随包本机程序（实验性，API 5）

```json
{
  "apiVersion": 5,
  "contributes": {
    "mcpConnectors": [
      {
        "id": "local-reader",
        "name": "本地读取器",
        "transport": "stdio",
        "executables": { "linux-x64": "bin/linux-x64/local-reader" },
        "args": []
      }
    ]
  }
}
```

- `executables` 至少一项。键为 `linux-x64`、`linux-arm64`、`windows-x64`、`windows-arm64`、`macos-x64`、`macos-arm64` 之一，按实际构建和验证的平台声明。必须是包内常规文件 `bin/<平台键>/<文件名>`；文件名仅限 ASCII 字母、数字、下划线和短横线，Windows 另加 `.exe`。不支持脚本、符号链接、外部路径、PATH 搜索或安装时下载。Linux 提供 ELF64，Windows 提供 PE，macOS 提供对应架构的单架构 Mach-O。宿主检查各平台文件的格式与架构，不执行它们来探测兼容性。单文件最多 64 MiB、压缩包最多 128 MiB、展开最多 256 MiB；安装时宿主设置执行位。
- `args` 必须是空数组；不得声明 `command`、`env`、`cwd`、`url` 或认证字段。程序须独立运行，标准输入输出仅用于 MCP 协议，支持取消和 stdin 关闭；版本协商可能启动一次短暂的探测进程，不要在启动时执行业务动作、截图或修改系统。不得依赖安装包目录可写。
- **本机程序以用户身份运行，不在插件视图或命令沙箱中，可能访问桌面、文件与网络。** 安装和升级会展示风险与程序路径。用户须在 MCP 设置确认当前版本的程序并启用连接；无匹配平台不启动。仅此类已授权的程序会在 Linux 获得可用的桌面会话变量，如 `DISPLAY`、`XAUTHORITY`、`XDG_RUNTIME_DIR` 和会话总线地址。程序更新必须通过插件升级；切换包内容、停用插件或停用连接后需重新确认。工具调用仍服从宿主任务审批。
- 交互视图可用 `await context.mcp.getStatus('local-reader')` 查询本包 stdio 连接，或用 `await context.mcp.stop('local-reader')` 停用它。二者返回 `{ enabled, executionConfirmed, status }`，不会启动程序、调用工具或返回图像。视图只在可见时按需查询；关闭后停止轮询。用户只能在宿主里重新启用。不要让按钮暗示停用能撤销已发生的操作。

## 可选的视图通道（API 5）

仅对需要直接与本包交互视图通信的 `stdio` 贡献，在 `args: []` 同级声明 `"interactive": true`。普通连接省略该字段；远端连接不支持。安装与更新审核会说明此通道和匿名任务标识。只有用户已确认当前版本、启用且程序正在运行时才能请求，调用不会启动程序或自动重连。

```js
const { data } = await context.mcp.view('local-reader', { action: 'refresh' })
```

- 只允许本包交互视图。后台入口、装饰、控件、插槽不可用。视图关闭、来源更新或停用后，不应再使用旧请求的结果；出错时提示用户检查连接状态，不要循环重试。
- 程序实现固定 JSON-RPC 方法 `lexora/view`，参数为 `{"request":{"action":"refresh"}}`，结果如 `{"data":{"ready":true}}`。按协商的 MCP 版本处理协议字段。`request` 和 `data` 顶层必须是 JSON 对象，不能是数组或 `null`。按紧凑 JSON 的 UTF-8 计，`request` 最多 16 KiB，整个 `{data}` 最多 6 MiB，含图像的编码开销。仅在可见且确有操作时按需更新，不持续传输图像。
- 这是视图直接与程序交换数据的通道，不是 `tools/call`，不会逐次触发工具审批。程序应校验允许的动作和参数，不要把请求转发为任意方法、命令或工具调用。不得用它绕过任务工具的权限或审批。
- 仅对 `interactive: true` 的随包程序，宿主启动时在各平台注入 `LEXORA_VIEW_HOST_PID`，值为持有桌面顶层窗口的 Electron 主进程 PID（十进制正整数字符串，非 Core 或 iframe 渲染进程）。它不来自视图请求或继承的环境。需要控制桌面的程序应拒绝自动操作该进程的窗口，防止通过自己的控制页修改授权；无法确认目标时不得放行。PID 不是凭据，不能据此授予权限。
- **仅任务工具调用**会收到宿主提供的 `params._meta["lexora.dev/owner"]`，是不透明的匿名标识，用于区分同一连接中不同任务、伙伴或线程的调用；服务重启后会变化。不要依赖它长期识别用户或把它当作凭据。视图请求不附带该标识，通道不授予读取任务历史的能力。

## 配置与生命周期

连接名称、地址、传输与认证要求由插件来源管理，更新跟随来源。远端连接的凭据、启用状态和工具发现方式由用户在宿主中管理，不是清单字段。修改连接定义应更新插件；自建连接属于用户自己的配置，不会被同名插件贡献覆盖。

启用仍受来源状态与认证条件限制；安装不会自动连接或授予远端调用权限。远端工具的权限和副作用继续由宿主策略与用户授权约束，不能靠清单或提示词把它们变成只读操作。

停用、卸载插件或移除声明会使相应连接不可用。普通卸载保留用户配置，不把来源连接自动转换为用户自建连接；只有用户显式选择清理时才删除相应配置与凭据。

验收应覆盖认证配置、连接启停、真实工具发现与调用，以及更新和卸载后的不可用状态；清单解析成功不代表远端服务可用。
