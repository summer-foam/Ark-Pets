# ArkPets MCP 与外部控制

ArkPets 控制协议 v2 支持多只本机桌宠自动发现。Java 桌宠进程提供 HTTP 控制 API，`bridge/` 提供 stdio MCP 服务。两者都可以独立使用。

## 启用与连接

- 在启动器设置勾选「启用MCP外部控制」，填写 IP 地址和端口后重新启动目标桌宠。对应配置为 `control_enabled: true`，默认关闭。
- 也可以运行 `ArkPets --direct-start --control`，或用 `ArkPets --control` 启动启动器，让本次启动器创建的桌宠启用控制。
- `control_host` 默认为 `127.0.0.1`，也可填写 `0.0.0.0`（监听所有 IPv4 网卡）或本机网卡的 IPv4 地址。`control_port` 接受 `0`–`65535`，默认 `0` 由系统自动分配端口。固定端口被占用时，服务会在同一 IP 上改用系统分配的端口，并记录警告。配置文件中的无效地址或端口会分别回退到默认值。
- `ARKPETS_CONTROL_HOST`、`ARKPETS_CONTROL_PORT`、`ARKPETS_CONTROL_TOKEN` 可独立设置。设置任意一项都会启用外部控制。有效的地址和端口环境变量优先于配置文件。未设置 token 时，每只桌宠生成独立的 32 字节随机 token，以十六进制表示。自定义 token 应使用不含空格的可打印 ASCII 字符。
- 监听非回环地址时，局域网设备可能访问服务。所有请求仍需 Bearer Token，HTTP 会明文传输凭据。请仅在可信网络监听非回环地址，并妥善保管 token 和发现文件。
- MCP 客户端以 stdio 启动 `node <绝对路径>/bridge/dist/index.js`。构建、工具和客户端示例见 [MCP Server 使用说明](../bridge/README.md)。

## 自动发现

默认发现目录为 `%LOCALAPPDATA%\ArkPets\control`，其他平台回退到 `~/.arkpets/control`。Java 进程和 Node 进程都可通过 `ARKPETS_CONTROL_DIR` 指定同一目录。该目录存放凭据，请使用当前用户私有目录。

Java 服务启动后以同目录临时文件和原子移动发布 `<instanceId>.json`，文件系统不支持原子移动时使用替换移动。每次启动生成新的 UUID。正常关闭清理记录，JVM 关闭钩子兜底清理。记录包含 `/info` 的全部字段，以及连接地址 `host`、实际端口 `port` 和 Bearer 凭据 `token`。监听 `0.0.0.0` 时，记录的连接地址为 `127.0.0.1`。旧记录缺少 `host` 时，桥接端按 `127.0.0.1` 连接。

Node 验证文件合法、`protocolVersion` 为整数 `2`、PID 存活，然后认证调用 `/info`，比对 `instanceId`、`pid`，并在双方均提供时核对 `processStartMs`。对遇到 `ESRCH`、已确认内容损坏或身份不符的旧记录，扫描器会复核文件属性并清理。最近 5 秒更新的记录、其他协议版本和无法确认身份的记录可以保留在目录中。探测暂时失败时，本次列表会略过对应桌宠，已有 MCP 会话仍保留租约以便恢复和退出清理。已经确认离线或身份失效时，MCP 会清理该会话。

调用 `list_pets` 获取 `petId`（即 `instanceId`）、`label`、`model`、`title`。省略 `petId` 时，唯一在线桌宠自动接收请求。零只时返回 `pet_not_found`，多只时返回 `ambiguous_target`，并附带 `details.candidates`。指定已经离线或重启前的 ID 会返回 `pet_not_found`。若需要静态单宠模式，可在 Node 进程中同时设置 `ARKPETS_CONTROL_URL` 和 `ARKPETS_CONTROL_TOKEN`，仍按 `/info` 验证 v2。

## Java HTTP v2

所有端点要求 `Authorization: Bearer <token>`。POST 请求体为 UTF-8 JSON 对象，上限 8192 字节。成功响应为 JSON 对象。错误响应为 `{"error":{"code":"…","message":"…"}}`。`/info` 直接提供不可变身份，其余端点在渲染线程读取或修改桌宠状态。

| 方法和路径 | 请求与响应 |
| --- | --- |
| `GET /info` | `protocolVersion`（整数 `2`）、`instanceId`（UUID）、`pid`（整数）、`processStartMs`（进程启动时间戳毫秒数或 `null`）、`label`（`character_label`）、`model`（脱敏后的目录名）、`title`、`appVersion` |
| `GET /state` | `instanceId`、`label`、`model`、`stage`（整数）、`stageName`、`facing`（`left` 或 `right`）、`manual`（布尔值）、`currentAction`、`targetAction`、`mode`、`priority`、`leaseRemainingMs`（整数）、`requestId`、`status` |
| `GET /actions` | `{actions: [{id, type, modes}]}`，`type` 为小写动作类型，`modes` 列出支持的 `once` 和 `hold` |
| `POST /action` | `{requestId, action, mode, leaseMs, leaseId?, priority?}` → `{leaseId, requestId, status}`。`action` 使用动作列表给出的 ID，`requestId` 最多 128 字符 |
| `POST /control/renew` | `{leaseId, leaseMs}` → `{leaseId, leaseRemainingMs}` |
| `POST /control/release` | `{leaseId}` → `{released: true}` |
| `GET /stages` | `{stages: [{id, name, current}], currentStage, currentStageName}`，阶段名形如 `C0` |
| `POST /stage` | `{stage, leaseId?}`，按整数 ID 或名称精确匹配 → `/stages` 的字段加 `actions`。有活动租约时必须提交匹配的 `leaseId`，成功后释放该租约 |
| `POST /facing` | `{facing, leaseId?}` → `{facing}`。如果当前有租约，必须提交对应的 `leaseId` |

`mode` 为 `auto`（自主）、`external`（外部租约）或 `manual`（本地手动）。`priority` 为 `explicit`、`ambient` 或无外部租约时的 `null`。`currentAction`、`targetAction` 或 `requestId` 缺失时用 `null`，无外部租约时 `leaseRemainingMs` 为 `0`。`/state` 的 `status` 为 `idle`（无待执行目标或单次动作已完成）、`pending`（已接收，等待执行）或 `applied`（目标已播放）。拖拽、下落和不可中断的动画可能推迟播放。手动控制与阶段变化会清除外部租约。

租约期限为 1000–30000 毫秒。`priority` 省略时为 `explicit`。新的显式客户端可在不提交 `leaseId` 时抢占 `ambient`，取得新租约。其他客户端遇到已有租约时需提交匹配的凭据，且同一租约的优先级固定。旧持有者凭原 ID 执行动作、续约或释放时，收到 `lease_preempted`。最近 60 秒内到期的旧租约返回 `lease_expired`。

同一请求重试保留原始 `requestId`、动作、模式、时长和优先级。已成功获取的租约允许持有者用相同内容重试。请求重试不会重放或续租，先前命令已被同租约的后续命令替换时，`/action` 返回 `superseded`。去重记录保留 60 秒，最多 4096 条，写入时清理过期记录。每次新调用使用新的 ID。

### 错误码

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 400 | `invalid_request` | 缺少字段或字段类型、长度无效 |
| 400 | `invalid_json` | 请求体不是有效的 UTF-8 JSON 对象 |
| 400 | `invalid_lease` | `leaseMs` 不是 1000–30000 的整数 |
| 400 | `unsupported_mode` | 动作不支持指定的播放模式 |
| 400 | `invalid_facing` | 朝向不是 `left` 或 `right` |
| 400 | `invalid_priority` | 优先级不是 `explicit` 或 `ambient` |
| 401 | `unauthorized` | Bearer 凭据缺失或错误 |
| 404 | `not_found` | 路径不存在 |
| 404 | `unknown_action` | 当前阶段无此动作 |
| 404 | `unknown_stage` | 模型无此阶段 |
| 405 | `method_not_allowed` | 已知路径的 HTTP 方法错误，允许的方法见 `Allow` 响应头 |
| 409 | `lease_conflict` | 租约归属、优先级或有效性不匹配 |
| 409 | `lease_expired` | 指定的租约已过期 |
| 409 | `lease_preempted` | 指定的租约已被更高优先级抢占 |
| 409 | `request_conflict` | 同一 `requestId` 的请求内容或租约归属不匹配 |
| 409 | `manual_mode` | 本地手动模式正在占用动作 |
| 413 | `payload_too_large` | 请求体大于 8192 字节 |
| 503 | `render_unavailable` | 渲染命令队列已满、已关闭或等待超时 |
| 503 | `request_capacity` | 未过期的去重记录达到上限 |
| 503 | `control_unavailable` | 控制服务处理失败 |

### MCP 专用错误码

| `code` | 含义 |
| --- | --- |
| `request_expired` | 此 `requestId` 已超过 MCP 安全确认期限，服务拒绝再次发送同一动作 |
| `write_uncertain` | 上次获取租约的结果未确认，服务暂缓其他动作请求 |

## 验证范围

```powershell
cd bridge
npm ci
npm run build
npm test
cd ..
.\gradlew.bat core:test desktop:classes core:controlMcpSmoke
```

`core:controlMcpSmoke` 启动两个真实 Java HTTP v2 服务，使用独立渲染命令队列及隔离发现目录，通过真实 Node stdio MCP 握手测试控制。Java 测试中的动画目标使用测试 Spine 数据。要针对已启动的桌宠窗口测试，可在 `bridge/` 执行 `npm run smoke -- --expect-pets=2`，脚本会实际修改动作、朝向和阶段。

### v1 验证记录

- Node fixture 在不同轮次分别通过 17 项和 20 项测试。这两个计数仅涵盖各轮 fixture 测试。
- 真实模型上的 Java HTTP 脚本、stdio MCP smoke 和 AIRI 状态 smoke 在最终 v1 轮次分别重跑并通过。验证读取真实 Spine 动作状态。视觉验收和真实 AIRI 音频事件同步仍待验证。
- AIRI 的历史状态输入及安装版 MCP 验收记录见 [独立 AIRI 适配](../integrations/airi/README.md)。

## 协议范围

本协议覆盖桌宠动作、阶段、朝向和有限租约。自动发现仅适用于本机进程，局域网连接可使用静态单宠模式。CORS、桌面坐标与移动速度、持久化租约及 AIRI 音频宿主接线均在本协议范围之外。
