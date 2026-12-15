import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Controller, ControlClient, ControlError, commandSchema } from './control.js';
import { startAdapter } from './adapter.js';

// Archived v1 bootstrap for the AIRI state transport and its fixtures.
async function main() {
  const token = process.env.ARKPETS_CONTROL_TOKEN ?? '';
  const controller = new Controller(new ControlClient(process.env.ARKPETS_CONTROL_URL ?? 'http://127.0.0.1:8766', token));
  const server = new McpServer({ name: 'arkpets-bridge', version: '0.1.0' });
  const invoke = async (fn: () => Promise<unknown>) => {
    try { return { content: [{ type: 'text' as const, text: JSON.stringify(await fn()) }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: { code: error instanceof ControlError ? error.code : 'bridge_error', message: error instanceof ControlError ? error.message : '桥接器调用失败' } }) }] }; }
  };
  server.registerTool('get_state', { description: '查询桌宠当前状态。', inputSchema: {} }, () => invoke(() => controller.client.state()));
  server.registerTool('list_actions', { description: '列出当前阶段可用动作。', inputSchema: {} }, () => invoke(() => controller.client.actions()));
  server.registerTool('set_action', { description: '在有限租约内指定动作。', inputSchema: commandSchema.shape }, args => invoke(() => controller.setAction(args)));
  server.registerTool('release_control', { description: '释放当前租约并清除状态输入。', inputSchema: {} }, () => invoke(() => controller.release()));
  const enabled = process.env.ARKPETS_BRIDGE_ENABLE === '1';
  const port = Number(process.env.ARKPETS_BRIDGE_PORT ?? 8767);
  if (enabled && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('ARKPETS_BRIDGE_PORT 无效');
  const adapter = enabled ? await startAdapter(controller, token, port) : undefined;
  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void controller.tick().catch(error => console.error(`状态同步失败：${error instanceof ControlError ? error.code : 'bridge_error'}`)).finally(() => { ticking = false; });
  }, 250);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    adapter?.close();
    await controller.close().catch(() => console.error('释放失败，租约将到期'));
    await server.close();
  };
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
  process.stdin.once('end', () => void close());
  await server.connect(new StdioServerTransport());
}
main().catch(error => { console.error(error instanceof Error ? error.message : '启动失败'); process.exitCode = 1; });
