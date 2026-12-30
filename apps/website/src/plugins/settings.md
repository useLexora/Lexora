---
title: "设置与状态"
description: "区分宿主配置、插件私有数据、实例状态和文件内容。"
---

# 设置与状态

先明确状态属于插件、某个视图，还是一份文档。不同所有权决定持久化和同步方式。

## 声明原生设置

API 3 的 `contributes.settings` 包含 `modules`、`groups` 和 `items`。模块和分组可属于插件，也可连接宿主公开的稳定设置位置；不能插入其他插件的设置。

设置项支持 boolean、string、number、select 和 model，必须提供符合类型的默认值。宿主渲染并保存，后台通过 `configuration.get()` 读取。

API 5 的[工作区程序](./views#工作区程序)可在 `items` 的字符串设置项上声明 `type: "string", program: "git", default: ""`。每个 `permissions.programs` 中的程序最多对应一个设置项。用户可选择同名的本机可执行文件或恢复自动检测；WSL/SSH 不使用该路径。

需要配置保存后立即生效时，注册 `configuration.onChange` 并返回应用完成的 Promise。普通 `configuration:changed` 事件仅观察保存事实。没有热应用处理器、处理失败或超时时，宿主可以重启插件来应用已保存配置。

## 插件中心与设置的中英文文案

在 `extension.json` 顶层添加 `localizations`，按 `zh-CN` 或 `en-US` 提供译文。保留原字段，没提供译文的字段仍显示原文。例如，品牌名不变时可以只翻译描述和标签。插件市场同时搜索原文和译文，发布时让目录与插件包使用相同的清单。

下面的示例只演示设置界面，不会实际发送提醒。中文是原文，因此只提供英文译文。

```json
{
  "schemaVersion": 1,
  "id": "example.reminder",
  "name": "喝水提醒",
  "description": "定时提醒你喝水。",
  "tags": ["健康", "提醒"],
  "version": "1.0.0",
  "apiVersion": 3,
  "engines": { "lexora": ">=0.16.2" },
  "contributes": {
    "settings": {
      "modules": [{ "id": "example.reminder.page", "title": "喝水提醒", "section": "integrations" }],
      "groups": [{ "id": "example.reminder.schedule", "module": "example.reminder.page", "title": "时间" }],
      "items": [{
        "id": "example.reminder.interval",
        "group": "example.reminder.schedule",
        "key": "interval",
        "type": "select",
        "title": "间隔",
        "description": "多久提醒一次？",
        "default": "30m",
        "options": [{ "value": "30m", "label": "半小时" }, { "value": "1h", "label": "一小时" }]
      }]
    }
  },
  "localizations": {
    "en-US": {
      "name": "Water Reminder",
      "description": "Get regular reminders to drink water.",
      "tags": ["Health", "Reminders"],
      "settings": {
        "example.reminder.page": { "title": "Water Reminder" },
        "example.reminder.schedule": { "title": "Schedule" },
        "example.reminder.interval": {
          "title": "Interval",
          "description": "How often should you be reminded?",
          "optionLabels": { "30m": "Half an hour", "1h": "One hour" }
        }
      }
    }
  }
}
```

`tags` 整组替换。设置译文按本插件的完整 `id` 匹配：模块和分组翻译 `title`，设置项还可以翻译 `description`。下拉选项按 `value` 匹配，缺译的选项仍用原标签。切换语言后，“半小时”显示为 “Half an hour”，配置中仍是 `30m`。

配色主题插件还可以在语言条目中加上 `"themeLabels": { "example.ocean.light": "Sea Salt" }`，按 `contributes.themes` 中的完整 ID 翻译外观设置中的主题名称。

自绘页面从 `context.environment.language` 读取初始语言，用 `context.onEnvironmentChange` 更新页面文案和标题动作。

## 自定义设置页标题动作

模块的 `view` 可引用本插件无资源的 page 视图。支持标题动作的宿主提供 `ViewContext.setSettingsHeaderActions([{id,title,icon?,disabled?,progress?}])` 和 `onSettingsHeaderAction(id => ...)`，按钮由宿主呈现在设置标题右侧，点击返回原视图，由插件自行导航。

动作整组替换，最多 4 项；id 唯一且最多 64 字符，单行 title 最多 40 字符。icon 可为 `settings`、`download`、`refresh`、`add`、`back`、`more`。例如提交 `[{id:'downloads',title:'下载任务 2',icon:'download'}]`，数量变化时重新提交，`[]` 清空。

可选 `progress` 省略时为普通图标，`null` 为不定圆环，有限数值 `0..100` 为圆环与整数百分比；数量仍写在 title（如 `下载历史 3`）。进度来自插件的真实数据，未知总量不要推测百分比；旧宿主拒绝该字段时提示升级。

先订阅点击，再提交动作；离开设置、停用或视图销毁会清理，返回时重新读取业务状态并提交。仅设置模块中的视图实例可用，不支持普通导航页、父 DOM 访问或自定义 HTML。保持 API 3 清单，并检查两个方法是否存在；旧宿主应提示升级。

## 私有业务数据

后台 `storage.get/set` 保存插件自己的 JSON 业务数据。多个视图通过自己的命令读写，后台广播变化，视图首次进入仍读取快照。

不要同时把原生设置保存一份到 storage。更改持久数据结构时递增 `dataVersion` 并导出 `migrate(previous,from,to)`，处理旧版本；失败时保留旧数据。

推理引擎与权重通过[推理资源](./inference#准备资源)管理；推理凭据通过 `inference.credentials` 保存，MCP 凭据由[宿主连接配置](./capabilities#mcp)管理。不要把密钥放入 configuration、storage 或视图 state。

二进制文件放在 resources 或 documents 中。JSON 只保存名称、资源 ID 和版本等元数据，避免把大文件编码进普通状态。

## 实例状态

资源标签和普通挂载面板可用 `state/setState` 保存阅读位置、筛选条件等。导航页、装饰、插槽和替换控件不使用此持久化通道。

升级时比较 `stateVersion` 与 `expectedStateVersion`，转换后保存新状态。实例布局与业务状态分别处理；两个文件的阅读位置不应共享同一个全局字段。

## 条件与事件

UI 的 `when` 使用公开页面上下文控制呈现。需要依赖设置草稿、模型或任务状态的判断时，声明条件函数及其输入，通过 `conditions.register` 注册；条件不增加数据权限。

`events.on` 支持当前作用域的精确事件与命名空间匹配。先读取快照再订阅变化；普通事件不会重放历史，也不会等候异步监听器完成。完整事件表和类型见 [API 参考](./api)。[视图数据](./views#只读数据与绑定范围)使用 `data.observe` 时会交付初始快照，不另做 read-then-observe，也不用轮询代替订阅。

## 检查恢复

验证设置即时生效、离开页面再返回、重新启用和应用重启。旧配置不符合新范围时应保留修复入口；不要因为一个字段错误清空其他设置或用户内容。
