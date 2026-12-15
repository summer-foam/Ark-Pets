# ArkPets MCP Server

`bridge/` 提供 stdio MCP 服务，通过 ArkPets Java HTTP v2 控制已启用外部控制的桌宠。需要 Node.js 22 或更新版本。

```powershell
cd bridge
npm ci
npm run build
npm test
```

在支持 `mcpServers` 的客户端中使用以下配置，替换 `args` 中的本机路径。

```json
{
  "mcpServers": {
    "arkpets": {
      "command": "node",
      "args": ["C:/path/to/ArkPets/bridge/dist/index.js"]
    }
  }
}
```

客户端应直接启动 Node 入口。stdout 用于 MCP 消息，诊断信息写入 stderr。默认扫描 `%LOCALAPPDATA%\ArkPets\control`，其他平台回退到 `~/.arkpets/control`。如在桌宠一端设置了 `ARKPETS_CONTROL_DIR`，请给 MCP 服务设置同一个目录。

桥接端读取发现文件中的 IPv4 `host` 和实际 `port`，旧记录缺少 `host` 时使用 `127.0.0.1`。桌宠默认使用 `control_host: "127.0.0.1"` 和 `control_port: 0`，分别可由 `ARKPETS_CONTROL_HOST` 和 `ARKPETS_CONTROL_PORT` 覆盖。端口 `0` 由系统自动分配，固定端口被占用时也会自动分配。桌宠监听 `0.0.0.0` 时，本机发现文件发布 `127.0.0.1`。

静态单宠连接可设置 `ARKPETS_CONTROL_URL=http://<IPv4>:<port>` 和对应的 `ARKPETS_CONTROL_TOKEN`。URL 必须使用可连接的四段 IPv4 地址和 `1`–`65535` 的端口。桌宠监听 `0.0.0.0` 时，局域网客户端可使用桌宠所在机器的网卡 IPv4。监听非回环地址时，请仅在可信网络使用，并妥善保管 token。HTTP 会明文传输 Bearer Token。

| 工具 | 参数和行为 |
| --- | --- |
| `list_pets` | 无参数。列出 `petId`、标签、模型和窗口标题 |
| `get_state` | 查询动作、阶段、朝向和租约状态 |
| `list_actions` | 列出当前阶段动作 ID 和模式 |
| `set_action` | `action`、`mode`（`once` 或 `hold`）、`leaseMs`（1000–30000）、可选 `requestId` |
| `renew_control` | `leaseMs`（1000–30000）。续订本会话的租约 |
| `release_control` | 释放本会话的租约 |
| `list_stages` | 列出阶段及当前阶段 |
| `set_stage` | `stage` 为阶段整数 ID 或名称。返回新阶段和动作列表 |
| `set_facing` | `facing` 为 `left` 或 `right` |

除 `list_pets` 外，工具都接受可选的 `petId`。只有一只在线桌宠时可以省略，多只时错误的 `details.candidates` 列出可选对象。每只桌宠的操作按会话独立排队。成功和工具级错误均通过 `structuredContent` 返回，并提供同内容的 JSON 文本。HTTP 响应按流读取，上限 1 MiB。

对可重试的动作，调用前生成唯一 `requestId`。遇到响应丢失时，服务在确认期限内用原请求重试一次，调用方也可以用原 `requestId` 和参数再次确认。响应为 `pending` 时用 `get_state` 查询是否已经播放。服务在 stdin 结束、SIGINT 或 SIGTERM 时并发释放已知租约。MCP 显式动作使用 `explicit` 优先级，Java 可接受独立客户端的 `ambient` 动作。

| MCP 专用错误码 | 含义 |
| --- | --- |
| `request_expired` | 此 `requestId` 已超过安全确认期限，服务拒绝再次发送同一动作 |
| `write_uncertain` | 上次获取租约的结果未确认，服务暂缓其他动作请求 |

`npm run smoke` 可测试已在线的本地桌宠。`npm run smoke -- --expect-pets=2` 可验证双宠路由。自动化双实例联调和完整 HTTP 契约见 [ArkPets MCP 与外部控制](../docs/McpPoC.md)。
