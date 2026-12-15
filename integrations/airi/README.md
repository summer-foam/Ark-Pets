# AIRI 独立适配

AIRI 的语音状态同步应作为独立客户端接入 Java Control API v2。客户端通过发现记录选定桌宠，读取 `/actions` 确认可用动作，随后向所选桌宠提交 `POST /action`，并显式设置 `priority: "ambient"`。客户端使用自己的 `leaseId` 续约或释放。遇到 `lease_preempted` 时丢弃旧租约，等待新的同步机会。MCP 客户端可使用显式控制接管桌宠，无需 AIRI 与 MCP 共享进程或租约。

这里保留了 v1 PoC 的 AIRI 状态客户端、类型声明及可单独运行的测试。`legacy/` 仅为历史参考归档，保留当时的入口、状态适配器和映射状态机源码，不可直接运行。历史 HTTP `POST /state` 的调用方需要迁移到上述 Java v2 租约接口，才能接入当前版本。

可以独立运行历史 AIRI 传输客户端的单元测试。

```powershell
node --test integrations/airi/airi-state-client.test.mjs
```

- v2 身份、动作与租约契约见 [ArkPets MCP 与外部控制](../../docs/McpPoC.md)。
- 语音事件核查、历史适配与测试记录见 [AIRI 状态桥接 PoC](../../docs/AiriBridgePoC.md)。
- AIRI 安装版 MCP 调用和语音验证记录见 [AIRI 安装版联调记录](../../docs/AiriInstalledIntegration.md)。
