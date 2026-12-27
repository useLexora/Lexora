# Lexora Assets

`packages/assets` 存放 Lexora 跨应用复用的品牌与产品资产。这里的文件是应用可直接消费的最终资产或可追溯参考源。

## 当前结构

- `brand/lexora-avatar.png`：Lexora 的高清品牌头像，带简约青蓝背景，README 直接消费它。
- `brand/lexora-avatar-classic.png`：古典形象的高清备份。
- `brand/desktop-app-icon.png`：桌面端默认的白底四色飞鸟。
- `brand/tray-icon.png`：桌面端的小尺寸飞鸟托盘图标。
- `brand/app-icon.png`：Android 应用图标和桌面端可选的经典头像。
- `sources/default-reference.png`：默认 Buddy 的初始参考原图，带粉色背景，不是运行时资源。

## 边界

- 未被产品直接消费的原图、可编辑源和参考材料放在 `sources/` 下。
- 应用直接消费的最终品牌与身份资产放在 `brand/`。
- `apps/buddy/resources/brand/lexora-avatar.png` 是 Buddy 启动页使用的品牌头像副本；发布校验保证它与 `brand/lexora-avatar.png` 字节一致。
- `apps/buddy/resources/icons/app-icon.png` 与 `brand/desktop-app-icon.png` 字节一致，`app-icon-classic.png` 与 `brand/app-icon.png` 字节一致。
- `apps/buddy/resources/icons/tray-icon.png` 是独立的托盘图标副本，与 `brand/tray-icon.png` 字节一致。
- `apps/mobile` 构建时直接消费 `brand/app-icon.png` 作为 Android 应用图标。
- 本地候选图、私有源、临时 sheet 和生成脚本不是最终资产，不放在这个包的公开结构里。
