# Lexora Relay（实验性）

桌面端与 Android 无法直连时，Lexora Relay 在两端之间转发加密流量。配对和设备授权仍由电脑上的 Lexora Core 处理。

## 构建与测试

需要 Go 1.24 或更高版本，竞态检测还需要 C 编译器。在本目录运行以下命令，无需连接 Cloud：

```sh
go vet ./... ./__tests__
go test -race ./... ./__tests__
go build -o ./dist/ .
```

## 运行

每个中继进程对应一个独立节点，由控制服务分配目标、核销节点专属票据并通过心跳下发策略。每个节点使用独立的 HTTPS 域名与凭据。不要共用密钥或将同一节点地址随机转发给多个进程。控制服务和所有节点须同步支持路由心跳、撤销及账号限额同步。启动或停用后重新上线时，需等节点确认策略才可签票。接口见[控制服务客户端](internal/tunnel/cloud.go)、[心跳策略](internal/tunnel/policy.go)和[模拟服务](__tests__/tunnel_test.go)。

设置以下环境变量后运行 `./dist/relay`（Windows：`.\dist\relay.exe`），默认监听 `127.0.0.1:8080`，可通过 `RELAY_LISTEN` 修改。

- `CLOUD_ORIGIN`：仅节点可访问的控制服务源地址，不是用户登录站点或本节点的公网地址。跨主机使用受信的私网 HTTPS；私有 CA 可用 `SSL_CERT_FILE` 指向只读 CA 公共证书。回环 IP 可使用 HTTP。
- `RELAY_NODE_KEY`：本节点与控制服务共享的 32 字节随机密钥，使用无填充 Base64URL 编码。控制服务根据密钥识别节点，无需额外的账号或注册请求。只给本进程提供对应的密钥，轮换后重新启动。

使用 Docker 时，在本目录执行 `docker build -t lexora-relay .`。仅在隔离的容器网络中设置 `RELAY_DOCKER=1` 和 `RELAY_LISTEN=0.0.0.0:8080`。同机可通过容器服务名访问私网控制服务，如 `http://cloud-internal:3000`。

对外仅通过 HTTPS 反向代理开放 `GET /v2/tunnel`。上游使用 HTTP/1.1，保留 `Authorization`、`Connection: Upgrade` 和 `Upgrade: lexora-relay-v2`，支持升级后的长连接与双向字节流。不要记录票据或密钥。V2 要求控制服务、网关、节点与两端应用同步更新，不支持旧客户端。

本机回环地址的 `GET /healthz` 在节点持有有效策略时返回 200，未就绪时返回 503。维护或停用不代表进程故障。收到 `SIGTERM` 或 `SIGINT` 时，节点停止接入，最多等待 8 秒让已匹配隧道结束。

账号限额按节点独立计算，同一账号的所有服务共享该节点上的额度。限额变更随核销或心跳生效；调低并发只限制新开隧道，不强制断开已有流。单独设置的账号限额不能突破节点上限。

控制服务下发的节点、账号和会话带宽单位是字节/秒，0 表示该层不限；同一层所有流共享双向额度。若要保护同机网站和控制面，应给节点设置低于实际出口的上限，并按高峰负载留出 TLS、协议开销和重传余量。只配账号上限无法控制节点总出口。所有带宽上限为 0 时，不启用带宽排队。

排查连接时，`relay totals` 中的 `controls` 和 `clients` 统计物理连接，`tunnels` 统计活动逻辑流。`consume` 是核销耗时，`stream_open` 是节点接收流到本地排队完成的耗时，不是端到端延迟。对比相邻记录的增量；`host_rtt_snapshot` 则是当前宿主往返时间的快照。耗时总量用微秒，`buckets` 按 `bounds_ms` 的毫秒上界分桶，末桶为超出上界的次数。

`bandwidth_queue.directions`、`accounts` 是采样时等待带宽的流方向数和账号数，`peak` 是进程启动以来等待方向数的峰值。`short_grants` 统计使用优先额度的次数，`expired` 统计等待超时的次数；它们都不是业务消息数。`throttle_wait` 统计一次排队获得发送额度的耗时。若等待尾延迟持续上升或出现超时，结合实际出口流量、各层限额和有效业务回包判断瓶颈，不要仅提高隧道数。
