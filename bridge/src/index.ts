import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ControlError } from './client.js';
import { PetRouter } from './session.js';
import {
  acceptedSchema, actionsSchema, commandSchema, facingSchema, leaseMs, petSchema, releaseSchema,
  renewSchema, selector, stageResultSchema, stageSelector, stagesSchema, stateSchema,
} from './protocol.js';

const failureSchema = z.object({ error: z.object({
  code: z.string(), message: z.string(), details: z.unknown().optional(),
}) });

function jsonObject(schema: z.ZodObject) {
  const { $schema, ...json } = z.toJSONSchema(schema);
  return json;
}

// The SDK client validates any structured response, including tool errors.
function output<S extends z.ZodRawShape>(success: z.ZodObject<S>) {
  return success.partial().extend(failureSchema.shape).partial().meta({
    oneOf: [jsonObject(success), jsonObject(failureSchema)],
  });
}

async function invoke(fn: () => Promise<Record<string, unknown>>) {
  const content = (data: Record<string, unknown>) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data,
  });
  try { return content(await fn()); }
  catch (error) {
    const failure = error instanceof ControlError ? error : new ControlError(503, 'control_unavailable');
    return { isError: true, ...content({ error: { code: failure.code, message: failure.message,
      ...(failure.details === undefined ? {} : { details: failure.details }) } }) };
  }
}

async function main() {
  const router = new PetRouter();
  const server = new McpServer({ name: 'arkpets', version: '0.2.0' });
  const readOnly = { readOnlyHint: true, idempotentHint: true };
  const write = { readOnlyHint: false, idempotentHint: false };
  const idempotent = { readOnlyHint: false, idempotentHint: true };

  server.registerTool('list_pets', {
    description: '列出在线桌宠和各自的 petId。', inputSchema: {}, outputSchema: output(z.object({ pets: z.array(petSchema) })), annotations: readOnly,
  }, () => invoke(() => router.list()));
  server.registerTool('get_state', {
    description: '查询桌宠当前阶段、动作和控制租约。', inputSchema: selector, outputSchema: output(stateSchema), annotations: readOnly,
  }, ({ petId }) => invoke(async () => (await router.route(petId)).state()));
  server.registerTool('list_actions', {
    description: '列出当前阶段的可用动作标识和支持的模式。', inputSchema: selector, outputSchema: output(actionsSchema), annotations: readOnly,
  }, ({ petId }) => invoke(async () => (await router.route(petId)).actions()));
  server.registerTool('set_action', {
    description: '发起一次动作或持续动作。重试时使用相同的 requestId 和参数。',
    inputSchema: { ...selector, ...commandSchema.shape }, outputSchema: output(acceptedSchema), annotations: idempotent,
  }, ({ petId, ...command }) => invoke(async () => (await router.route(petId)).setAction(command)));
  server.registerTool('renew_control', {
    description: '从当前时刻延长本会话的动作租约。',
    inputSchema: { ...selector, leaseMs }, outputSchema: output(renewSchema), annotations: write,
  }, ({ petId, leaseMs }) => invoke(async () => (await router.route(petId)).renew(leaseMs)));
  server.registerTool('release_control', {
    description: '释放本会话持有的动作租约。', inputSchema: selector, outputSchema: output(releaseSchema), annotations: idempotent,
  }, ({ petId }) => invoke(async () => (await router.route(petId)).release()));
  server.registerTool('list_stages', {
    description: '列出模型的阶段名称和编号。', inputSchema: selector, outputSchema: output(stagesSchema), annotations: readOnly,
  }, ({ petId }) => invoke(async () => (await router.route(petId)).stages()));
  server.registerTool('set_stage', {
    description: '按名称或编号切换阶段，释放控制租约并获取该阶段的动作。',
    inputSchema: { ...selector, stage: stageSelector }, outputSchema: output(stageResultSchema), annotations: write,
  }, ({ petId, stage }) => invoke(async () => (await router.route(petId)).setStage(stage)));
  server.registerTool('set_facing', {
    description: '设置桌宠朝左或朝右。', inputSchema: { ...selector, ...facingSchema.shape }, outputSchema: output(facingSchema), annotations: idempotent,
  }, ({ petId, facing }) => invoke(async () => (await router.route(petId)).setFacing(facing)));

  let closing: Promise<void> | undefined;
  const close = () => { closing ??= router.close().finally(() => server.close()); };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  process.stdin.once('end', close);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  server.server.onclose = close;
}
main().catch(error => {
  console.error(error instanceof Error ? error.message : 'MCP 服务启动失败');
  process.exitCode = 1;
});
