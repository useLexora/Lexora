# Lexora Buddy Packaging

本目录提供 Lexora Buddy 桌面安装包的构建入口。产品说明见 [`apps/buddy/README.md`](../../apps/buddy/README.md)。

## 构建

| 产物 | 命令 |
| --- | --- |
| Ubuntu x64 / ARM64 deb | `pnpm --filter @uselexora/lexora-buddy package:deb` |
| Fedora 43 x86_64 / aarch64 RPM | `pnpm --filter @uselexora/lexora-buddy package:rpm` |
| Arch Linux x64 / Arch Linux ARM aarch64 pacman | `pnpm --filter @uselexora/lexora-buddy package:arch` |
| Windows x64 / ARM64 NSIS | `pnpm --filter @uselexora/lexora-buddy package:windows` |
| macOS 15+ ARM64 DMG | `pnpm --filter @uselexora/lexora-buddy package:macos` |

产物写入 `apps/buddy/.output/artifacts/`。桌面安装包内置 fd、ripgrep 与原生组件，Linux 还内置 Shell 沙箱 helper。构建需要 Rust 工具链；Linux 还需要 C 编译器、Meson、Ninja、libcap 开发包，运行沙箱需要 socat，包校验需要 `bsdtar`；RPM 构建还需要 `rpm-build`，校验需要 `rpm`。Windows 构建需要 MSVC C++ Build Tools 与 Windows SDK；macOS 需要 Xcode Command Line Tools。各平台安装包在对应系统和 CPU 架构上构建和验证。

macOS 默认使用 ad-hoc 签名，无需 Apple 开发者证书。将 DMG 中的 `lexora-buddy.app` 拖入「应用程序」后，在终端运行以下命令，再打开应用。仅对从本项目 Release 下载或自行构建的应用执行：

```bash
xattr -r -d com.apple.quarantine "/Applications/lexora-buddy.app"
```

安装包未经过 Apple 公证；更新后如再次被系统阻止，重新执行上述命令。

## 原生组件

[Cargo workspace](../../apps/buddy/native/Cargo.toml) 统一管理原生组件与依赖锁。新增 crate 时将目录加入 `members`，只更新 `apps/buddy/native/Cargo.lock`。发布预检和 CI 均对整个 workspace 执行检查。需要分发的可执行文件还要登记在 [nativeHost.json](../../apps/buddy/platform/native/nativeHost.json) 和 [targets.json](../../apps/buddy/platform/targets.json) 中。

- `agent-core`、`ai` 和 `agent-session` 提供循环、模型适配和会话逻辑。`agent` 负责 Buddy 集成，`session` 导出 `lexora-buddy-session.node`。
- `codemode` 生成独立的 `lexora-buddy-codemode`。每次执行启动一个带 QuickJS 的子进程，脚本只能通过宿主提供的工具访问外部能力。宿主逐次检查权限并管理取消、并发和清理。256 MiB 限制适用于 QuickJS 堆，不能视为操作系统级隔离。
- Pi SDK 仅用于开发期兼容测试和 [更新模型目录](../../apps/buddy/service/scripts/updateBuiltinCatalog.mjs)。服务使用本地类型和工具声明。验证安装包时，`check-codemode.mjs` 会调用包内执行程序完成一次工具往返。

## 服务运行时

发布版独立服务使用随包分发的 Node.js 和内置的 `node:sqlite`。升级时同步更新 [nodeRuntime.json](../../apps/buddy/platform/native/nodeRuntime.json) 中的 Node 版本、`sqliteVersion` 和各平台归档信息。用目标 Node 运行 `node -p process.versions.sqlite` 查看 SQLite 版本，按 [Node 官方发行目录](https://nodejs.org/dist/) 中对应版本的 `SHASUMS256.txt` 核对每个归档的 SHA-256。

在仓库根目录执行 `node packaging/buddy/release/node-runtime.mjs` 可单独准备并验证当前平台的运行时。准备阶段和安装包校验阶段都会用目标 Node 检查版本，在临时数据库中验证 WAL、FULL 同步、STRICT 表、JSON、事务回滚和备份读取。检查不会打开用户的业务数据库、文件操作日志或服务租约文件。

可用以下命令验证独立服务在客户端断开后继续执行任务，并在进程重启后读取已保存的结果。

```bash
pnpm --filter @uselexora/lexora-buddy build:service
pnpm exec playwright test --config .playwright/scripts/playwright.config.mjs service-process.e2e.mjs
```

## 校验

```bash
pnpm release:version:check
pnpm --filter @uselexora/lexora-buddy lint
pnpm --filter @uselexora/lexora-buddy type-check
pnpm --filter @uselexora/lexora-buddy test
pnpm check:buddy
```

`check:buddy` 是本地完整预检，包含质量检查、当前平台安装包构建和测试。

Release 提供 `SHA256SUMS.txt` 和每个安装包的 `.sha256` 文件。将安装包与对应校验文件放在同一目录后，可运行 `sha256sum -c <安装包文件名>.sha256`。
