import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const expected = process.argv.find(arg => arg.startsWith('--expect-pets='))?.split('=')[1];
const client = new Client({ name: 'arkpets-control-smoke', version: '2.0.0' });
const transport = new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))], env: { ...process.env }, stderr: 'inherit' });
const send = (name, args = {}) => client.callTool({ name, arguments: args });
const call = async (name, args) => {
  const result = await send(name, args);
  assert.equal(result.isError ?? false, false, result.content[0]?.text);
  assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
  return result.structuredContent;
};

async function smoke(petId) {
  const args = { petId };
  const initial = await call('get_state', args);
  assert.equal(initial.instanceId, petId);
  assert.ok(Number.isInteger(initial.stage));
  const phases = await call('list_stages', args);
  assert.equal(phases.currentStage, initial.stage);
  assert.equal(phases.currentStageName, initial.stageName);
  const { actions } = await call('list_actions', args);
  const action = actions.find(item => item.type === 'idle' && item.modes.includes('hold'));
  assert.ok(action, '当前阶段缺少支持 hold 的 idle 动作');
  const command = { ...args, requestId: randomUUID(), action: action.id, mode: 'hold', leaseMs: 5000 };
  try {
    const receipt = await call('set_action', command);
    assert.equal(receipt.status, 'pending');
    let observed;
    const deadline = Date.now() + 4000;
    do {
      observed = await call('get_state', args);
      if (observed.status === 'applied') break;
      await delay(30);
    } while (Date.now() < deadline);
    assert.equal(observed.status, 'applied');
    assert.equal(observed.currentAction, action.id);
    assert.equal(observed.priority, 'explicit');
    assert.deepEqual(await call('set_action', command), { ...receipt, status: 'applied' });
    assert.equal((await call('renew_control', { ...args, leaseMs: 5000 })).leaseId, receipt.leaseId);
    const replacement = { ...command, requestId: randomUUID() };
    assert.equal((await call('set_action', replacement)).leaseId, receipt.leaseId);
    assert.equal((await call('set_action', command)).status, 'superseded');
    const facing = initial.facing === 'left' ? 'right' : 'left';
    assert.deepEqual(await call('set_facing', { ...args, facing }), { facing });
    assert.equal((await call('get_state', args)).facing, facing);
    const next = phases.stages.find(stage => !stage.current) ?? phases.stages[0];
    const changed = await call('set_stage', { ...args, stage: next.name });
    assert.equal(changed.currentStage, next.id);
    assert.deepEqual(changed.actions, (await call('list_actions', args)).actions);
    assert.equal((await call('get_state', args)).mode, 'auto');
    await call('set_stage', { ...args, stage: initial.stage });
    await call('set_facing', { ...args, facing: initial.facing });
    await call('set_action', { ...command, requestId: randomUUID() });
    assert.deepEqual(await call('release_control', args), { released: true });
    assert.equal((await call('get_state', args)).mode, 'auto');
  } finally {
    await call('release_control', args).catch(() => undefined);
  }
}

try {
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 9);
  const { pets } = await call('list_pets');
  assert.ok(pets.length > 0, '当前没有在线桌宠');
  if (expected !== undefined) assert.equal(pets.length, Number(expected));
  assert.equal(new Set(pets.map(pet => pet.petId)).size, pets.length);
  if (pets.length === 1) assert.equal((await call('get_state')).instanceId, pets[0].petId);
  else {
    const result = await send('get_state');
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'ambiguous_target');
    assert.deepEqual(result.structuredContent.error.details.candidates, pets);
  }
  await Promise.all(pets.map(pet => smoke(pet.petId)));
  console.log(`Java HTTP 与 stdio MCP 联调通过，已验证 ${pets.length} 个桌宠实例。`);
} finally {
  await client.close();
}
