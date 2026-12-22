# Lexora for Android

Android 客户端连接已启用移动访问的 Lexora Core 服务。任务由服务执行；手机保存本地输入、发件记录和配对凭据。

需要仓库要求的 Node.js、pnpm、JDK 17 或更新版本，以及 Android SDK 36。先在仓库根目录运行 `pnpm install`；Gradle 构建时会一起打包本地对话页面。配置 `JAVA_HOME` 和 `ANDROID_HOME` 后，在本目录运行：

```sh
./gradlew :android:assembleDebug
./gradlew :android:testDebugUnitTest :android:connectedDebugAndroidTest
```

开发 APK 位于 `android/build/outputs/apk/debug/`。正式构建运行 `./gradlew :android:assembleRelease`，通过 `LEXORA_ANDROID_KEYSTORE`、`LEXORA_ANDROID_STORE_PASSWORD`、`LEXORA_ANDROID_KEY_ALIAS` 和 `LEXORA_ANDROID_KEY_PASSWORD` 提供签名。签名文件和密码应独立保管；手动更新使用同一签名。

## 本地联调

Debug 构建默认使用下列地址。可在运行 Gradle 前修改环境变量，重新构建后生效。登录和邀请注册共用 Cloud 地址，桌面端与手机的环境需一致。

```sh
LEXORA_CLOUD_ORIGIN=http://127.0.0.1:9080 \
LEXORA_RELAY_ORIGIN=https://127.0.0.1:8443 \
./gradlew :android:assembleDebug

adb reverse tcp:9080 tcp:9080
adb reverse tcp:8443 tcp:8443
```

仅填写协议、主机及可选端口。Cloud 仅 `127.0.0.1` 可使用 HTTP；中继始终要求 HTTPS 和设备信任、与主机匹配的证书。更换 Cloud 地址后需重新登录。Release 和 Benchmark 固定使用官方地址，忽略上述变量。

## 连接服务

在桌面端打开「连接」，开启「允许连接到本机」。局域网或 Tailscale 直连无需登录。需要跨网络连接时，在桌面端登录 Lexora Cloud，再到「连接 → 本机」开启「官方中继」（实验性）。手机使用同一账号，无需填写中继地址。

- 首次配对：在桌面端打开「连接 → 移动设备」，在手机首页点「连接服务 → 添加服务」，选择「扫码连接」即可，无需再输入 PIN。也可以选择「使用 8 位 PIN 配对」→「同一网络直连」或「官方中继」。只有直连需要填写地址。核对两端的服务指纹一致后，再输入 PIN。
- 官方中继：在手机首页点当前服务，连接图显示实际连接方式。点「官方中继」可为此服务单独开启或关闭中继。开启后仍优先直连。退出 Cloud 会关闭手机上使用该账号的中继，不影响已有设备授权和直连。
- 管理服务：点「切换」才会更换服务。点齿轮查看详情、重命名或断开连接。断开后可直接重连；移除后需要重新配对，手机保留本地输入和已下载文件。如需同时撤销授权，请先切换到该服务，或在对应桌面端的「连接」中解除配对。

App 默认在后台保持与服务的连接，并显示一条常驻通知；前台使用时由界面接管这条连接，离开应用后继续在后台连接，并提醒需要你处理的审批、提问和未读结果。手机系统的后台限制仍可能冻结或结束应用，这种情况下后台提醒会中断，属于移动端保活的固有边界；可在设置里关闭“在后台保持连接”，改为仅前台连接。回前台后重新连接并核对任务；“回执待确认”时查询原发件记录，避免重复提交。提醒只来自当前选中的服务，与服务断开时不会收到，也不做云端推送。清除 App 数据或重装后需要重新配对。
