# 参与贡献 / Contributing

## 中文

欢迎提交针对 Lexora 的问题修复和改进。[新建 Issue](https://github.com/useLexora/Lexora/issues/new/choose) 时请选择缺陷报告、功能建议或文档问题；其他话题可以使用空白 Issue，安全漏洞请[私密报告](https://github.com/useLexora/Lexora/security/advisories)。每个 Issue 聚焦一个问题。缺陷报告请写明版本、运行环境、复现步骤和实际与预期结果。提交日志或截图前，请移除密钥和个人信息。

较大的产品变更请先通过 Issue 讨论方向。提交 PR 前，请阅读[贡献许可](#贡献许可)，并按以下步骤准备。

1. Fork 仓库，从最新的 `master` 创建分支。
2. 按 [本地开发说明](README.md#本地开发)安装依赖并运行相关应用。Node.js 和 pnpm 版本以根目录的 `.node-version`、`package.json` 为准。
3. 提交前运行 `pnpm lint`、`pnpm type-check`，并运行与改动有关的测试。修改 Buddy 时可先运行 `pnpm --filter @uselexora/lexora-buddy test:unit`。
4. 向 `useLexora/Lexora:master` 提交 PR，说明变更、验证方式；界面改动请附截图或短录屏。

PR 会运行按改动范围选择的检查。首次从 fork 贡献时，GitHub 可能要求维护者批准工作流；等待批准即可，无需重新提交 PR。合并前，PR 的 `CI Gate` 必须通过。

### 贡献许可

你保留对自己贡献的著作权。提交 PR 即表示你同意以下条款，并确认有权作出相应授权。

- 你同意按 [AGPL-3.0-only](LICENSE) 发布你的贡献。
- 你同时授权 Lexora 项目权利人在全球范围内使用、复制、修改、分发你的贡献，并通过网络向公众提供。此项授权在著作权保护期内有效，非独占、免许可费、不可撤销且可再许可。Lexora 项目权利人可将你的贡献纳入 Lexora 商业版本，并按其他条款分发和授权，包括闭源商业许可。

上述授权仅适用于你在本次 PR 中提交的贡献，不追溯以往的贡献。若包含第三方材料，请在 PR 中注明来源和适用许可。

## English

Bug fixes and improvements are welcome. When [opening an issue](https://github.com/useLexora/Lexora/issues/new/choose), choose the bug, feature, or documentation form; use a blank issue for other topics and [report security vulnerabilities privately](https://github.com/useLexora/Lexora/security/advisories). Keep each issue focused on one problem. Bug reports should include the version, environment, reproduction steps, and actual and expected behavior. Remove secrets and personal information from logs or screenshots.

For larger product changes, discuss the direction in an issue first. Before submitting a PR, read the [contribution license](#contribution-license) and follow these steps.

1. Fork the repository and create a branch from the latest `master`.
2. Install dependencies and run the relevant app using the [local development guide](README.en.md#local-development). The root `.node-version` and `package.json` define the Node.js and pnpm versions.
3. Run `pnpm lint`, `pnpm type-check`, and tests relevant to your changes before submitting. For Buddy changes, you can start with `pnpm --filter @uselexora/lexora-buddy test:unit`.
4. Open a PR against `useLexora/Lexora:master`. Describe the change and how you verified it; include a screenshot or short recording for UI changes.

PR checks are selected by the changed files. GitHub may require maintainer approval before running workflows for a first contribution from a fork; you do not need to reopen the PR. The `CI Gate` must pass before merging.

### Contribution license

You retain any copyright you hold in your contributions. By submitting a PR, you agree to the following terms and confirm that you have authority to grant these permissions.

- You agree to release your contributions under [AGPL-3.0-only](LICENSE).
- You also grant the Lexora project rights holders a worldwide, non-exclusive, royalty-free, irrevocable, sublicensable license for the duration of copyright to use, copy, modify, distribute and make your contributions available to the public over a network. They may include your contributions in commercial versions of Lexora and distribute and license them under other terms, including closed-source commercial licenses.

These grants apply only to your contributions in this PR and do not apply retroactively to earlier submissions. If you include third-party material, identify its source and license in the PR.
