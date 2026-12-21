# 商业使用与闭源授权

[English](#english)

[AGPL-3.0-only](LICENSE) 允许收费。你是否需要提供源码、需要提供给谁，取决于如何交付和运行 Lexora。本文说明常见场景，具体以所用版本随附的许可为准。

## 我可以用 Lexora 做什么？

| 使用场景 | 需要注意的事项 |
| --- | --- |
| 个人使用、企业内部办公 | 可以免费使用和自行修改。仅在本机自用无需公布源码。若用户通过网络与修改版交互，仍需遵守第 13 条 |
| 用 Lexora 接单写代码、做文档或插画 | 可以收费交付独立成果。仅因使用 Lexora 创作，无需公开成果或客户资料 |
| 为客户收费修改、部署或运维 Lexora | 可以收取服务费。向客户交付软件副本时，按分发规则处理。仅受客户委托并在其指挥和控制下工作的情形，另见[第 2 条](LICENSE#L142-L166) |
| 商业二次开发、销售原版或修改版 | 可以定价销售。分发受协议覆盖的修改版时，须将整个修改版按 AGPL 授权给接收者，允许其修改和再分发 |
| 对外运营订阅、托管或 API 服务 | 可以收费。修改 Lexora 并让用户通过网络与修改版交互时，须在显著位置提供链接，供所有这些用户免费获取对应源码 |

## 源码要提供给谁？

**交付软件副本。** 例如，只向一位客户交付定制安装包时，可以把完整对应源码一并交给该客户，无需向全网公开仓库。客户有权按 AGPL 继续分发，不能再用保密协议禁止其行使这些权利。通过网站提供安装包下载时，可以在同一处提供对应源码下载，且不另收费。其他方式见[第 4 至 6 条](LICENSE#L183-L329)和[第 10 条](LICENSE#L434-L458)。

**运营修改版。** 即使用户没有下载安装包，也须在界面等显著位置提供链接，让所有通过网络与该修改版交互的用户免费获取对应源码。只托管未经修改的原版且未交付副本，收费本身不会触发这项义务。见[第 13 条](LICENSE#L540-L559)。

[对应源码](LICENSE#L100-L141)要与实际交付或运行的版本一致，包括你的改动和构建、安装等所需的脚本。修改过 Lexora 后，只链接到原项目仓库通常不够。与 Lexora 相互独立的程序、用户数据和凭据无需仅因与它一起使用而公开。

## 再分发时如何署名？

随副本附上许可全文，保留适用的版权、许可和免责声明。修改版须显著注明已修改、修改日期和适用许可。建议在 README 或“关于”页提供来源链接，例如“基于 [Lexora](https://github.com/useLexora/Lexora) 的非官方修改版”。

## 什么时候需要另行授权？

若要闭源分发受 AGPL 覆盖的修改版、限制客户再分发，或免除向远程用户提供源码的义务，须事先取得相应的书面授权。可以只申请特定项目、版本或用途的例外。

请通过 [heylexora@gmail.com](mailto:heylexora@gmail.com) 联系 Lexora 开发者，说明项目、版本、交付方式和希望豁免的义务。授权范围以书面协议为准。公开的额外许可见 [EXCEPTIONS.md](EXCEPTIONS.md)。另有许可的组件、模型和素材按各自条款使用。

## English

Lexora uses [AGPL-3.0-only](LICENSE). Charging for customization, deployment, maintenance, software copies or hosted access is allowed. The obligations depend on how you distribute or run the software.

- **Personal and internal use.** Private local changes do not have to be published. You can sell independent work created with Lexora without disclosing it. Special conditions for contractors working exclusively on a client's behalf are in [section 2](LICENSE#L142-L166).
- **Distribution.** Include the license and retain copyright, license and warranty notices. Prominently mark modifications, their dates and the applicable license. We recommend linking back to [Lexora](https://github.com/useLexora/Lexora). License the covered derivative as a whole under the AGPL. You can supply complete corresponding source alongside a custom build directly to the customer without publishing it to the world. Recipients remain free to redistribute it. See [sections 4–6](LICENSE#L183-L329) and [10](LICENSE#L434-L458).
- **Network use.** If you modify Lexora, prominently offer every user who interacts with that version remotely free access to its [corresponding source](LICENSE#L100-L141), including your changes and required build and installation scripts. This applies even without distributing copies. Charging for access to an unmodified instance alone does not trigger [section 13](LICENSE#L540-L559).
- **Separate permission.** To distribute a covered derivative under closed terms, restrict redistribution or withhold source otherwise required by the AGPL, first obtain written permission. Email the Lexora developers at [heylexora@gmail.com](mailto:heylexora@gmail.com) with the project, version, delivery model and requested exception. The written agreement defines the scope of the grant. See [public permissions](EXCEPTIONS.md) for any published grants. Separately licensed components, models and assets retain their own terms.
