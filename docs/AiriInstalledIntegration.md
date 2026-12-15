# AIRI 安装版联调记录

> 本文记录 v1 PoC 的实现与验证。v2 的 AIRI 接入方向见 [独立 AIRI 适配](../integrations/airi/README.md)。

日期：2026-10-27。目标：本机 AIRI 0.12.0 与本 worktree 的 ArkPets MCP PoC。

## 实际通过

- AIRI 从用户目录 mcp.json 启动 arkpets-poc stdio 子进程，运行状态为 running。
- 通过 AIRI 自身 renderer → Electron MCP 管理器发现四个工具，查询真实阿米娅模型的六个动作。
- 通过 AIRI MCP 管理器调用 Sit/hold，实际状态为 external、Sit、applied；释放后恢复 auto、Relax。
- 使用 AIRI 已配置的 auto/deepseek-v4-flash 模型，在聊天界面发送联调请求。模型实际执行 builtIn_mcpListTools、list_actions、set_action 和 get_state。请求 airi-sit-hold-001，Sit/hold/3000ms，查询返回 applied，剩余租约 1434ms。

安装包路径为本机 LocalAppData/Programs/airi，用户目录为 Roaming/ai.moeru.airi。安装包 package.json 确认版本 0.12.0。ASAR SHA-256：c1730fed9969602a3c20f35e45ca7caece337acc72b7999b0a11bb588a7be78f。REA 身份证据：ev_772be3e2058416763a9a3c5a52c7a07d64b92eb962d537bf84a0083fd841dad6；该证据仅选择 package.json，不能单独证明功能执行。功能结论来自实际 AIRI runtime 调用及聊天测试。

## 未通过/未执行范围

真实语音联动未执行：speech store 的 activeSpeechProvider 为 speech-noop，configured=false，语音模型/声音未选定。Web Speech 可用声音列表为空。没有擅自配置付费语音服务或下载大型语音模型。

已安装版本包含内部 speech playback 总线，但本轮未注入语音状态适配器，也没有声称已完成发声、句间停顿、打断、TTS 失败验证。仍需选定并配置可用语音提供方，再完成 M3。

## 临时操作

联调前备份 mcp.json，添加 arkpets-poc。为可重复调用启用临时本机 CDP 9223；未修改 app.asar。测试产生一条可辨认的聊天请求及模型回复，保留在 AIRI 聊天历史中。

测试后恢复原 mcp.json，关闭测试桌宠及调试版 AIRI，正常重启 AIRI，删除临时测试 token。重新联调需再次启动桌宠并配置 MCP；持久使用步骤见 McpPoC.md。
