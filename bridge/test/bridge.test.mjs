import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ControlClient } from '../dist/client.js';
import { ControlDiscovery } from '../dist/discovery.js';
import { fixture } from './fixture.mjs';

const command = { requestId: 'single-command', action: 'Idle', mode: 'hold', leaseMs: 10000 };

async function setup(t, fixed) {
  const directory = await mkdtemp(fileURLToPath(new URL('../dist/discovery-', import.meta.url)));
  const env = { ...process.env, ARKPETS_CONTROL_DIR: directory };
  delete env.ARKPETS_CONTROL_URL;
  delete env.ARKPETS_CONTROL_TOKEN;
  if (fixed) Object.assign(env, { ARKPETS_CONTROL_URL: fixed.url, ARKPETS_CONTROL_TOKEN: fixed.token });
  const transport = new StdioClientTransport({ command: process.execPath, env,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))], stderr: 'pipe' });
  const client = new Client({ name: 'integration-test', version: '2.0.0' });
  const pets = [];
  if (fixed) pets.push(fixed);
  t.after(async () => {
    await client.close();
    await Promise.allSettled(pets.map(pet => pet.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await client.connect(transport);
  const raw = (name, args = {}) => client.callTool({ name, arguments: args });
  return { client, directory, raw, async call(name, args = {}) {
    const result = await raw(name, args);
    assert.equal(result.isError ?? false, false, result.content[0]?.text);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }, async error(name, args, code) {
    const result = await raw(name, args);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    assert.equal(result.structuredContent.error.code, code);
    return result.structuredContent.error.details;
  }, async add(options) {
    const pet = await fixture(options);
    pets.push(pet);
    await pet.publish(directory);
    return pet;
  } };
}

test('stdio v2 tools, discovery, routing, lease state, stages and facing', async t => {
  const { client, add, call, error } = await setup(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_state', 'list_actions', 'list_pets', 'list_stages',
    'release_control', 'renew_control', 'set_action', 'set_facing', 'set_stage']);
  for (const tool of tools) {
    assert.equal(tool.outputSchema.type, 'object');
    assert.equal(tool.annotations.readOnlyHint, tool.name.startsWith('list_') || tool.name === 'get_state');
    assert.equal(typeof tool.annotations.idempotentHint, 'boolean');
  }
  assert.equal(tools.find(tool => tool.name === 'set_action').annotations.idempotentHint, true);
  assert.deepEqual(await call('list_pets'), { pets: [] });
  await error('get_state', {}, 'pet_not_found');
  const first = await add({ label: '甲' });
  const initial = await call('get_state');
  assert.equal(initial.stage, 0);
  assert.equal(initial.mode, 'auto');
  assert.equal(initial.priority, null);
  assert.equal(initial.instanceId, first.id);
  const second = await add({ label: '乙' });
  const list = (await call('list_pets')).pets;
  assert.deepEqual(new Set(list.map(pet => pet.petId)), new Set([first.id, second.id]));
  assert.ok(list.every(pet => Object.keys(pet).sort().join() === 'label,model,petId,title'));
  assert.deepEqual((await error('get_state', {}, 'ambiguous_target')).candidates, list);
  const a = { petId: first.id }, b = { petId: second.id };
  const receipt = await call('set_action', { ...command, ...a });
  assert.equal(receipt.status, 'pending');
  assert.equal((await call('set_action', { ...command, ...a })).status, 'applied');
  assert.equal(first.applied.length, 1);
  await call('set_action', { ...command, ...a, requestId: 'replacement' });
  assert.equal((await call('set_action', { ...command, ...a })).status, 'superseded');
  await error('set_action', { ...command, ...a, action: 'Interact' }, 'request_conflict');
  assert.equal((await call('get_state', a)).priority, 'explicit');
  assert.equal((await call('get_state', b)).mode, 'auto');
  assert.equal((await call('renew_control', { ...a, leaseMs: 5000 })).leaseId, receipt.leaseId);
  assert.deepEqual(await call('set_facing', { ...a, facing: 'left' }), { facing: 'left' });
  assert.equal((await call('get_state', a)).facing, 'left');
  assert.equal((await call('get_state', b)).facing, 'right');
  assert.equal((await call('list_stages', a)).stages.find(stage => stage.current).name, 'C0');
  await error('set_stage', { ...a, stage: 'bad' }, 'unknown_stage');
  const outsider = new ControlClient(first.url, first.token);
  await assert.rejects(outsider.request('/stage', { stage: 'C1' }), { code: 'lease_conflict' });
  assert.equal((await call('get_state', a)).stage, 0);
  const stage = await call('set_stage', { ...a, stage: 'C1' });
  assert.deepEqual(first.calls.filter(call => call.path === '/stage').at(-1).body,
    { stage: 'C1', leaseId: receipt.leaseId });
  assert.equal(stage.currentStage, 1);
  assert.equal(stage.actions[1].id, 'Sit');
  assert.equal((await call('list_actions', a)).actions[1].id, 'Sit');
  assert.equal((await call('get_state', a)).mode, 'auto');
  assert.equal((await call('get_state', b)).stage, 0);
  second.setManual(true);
  await error('set_action', { ...command, ...b }, 'manual_mode');
  assert.equal((await call('get_state', b)).mode, 'manual');
  assert.deepEqual(await call('release_control', a), { released: true });
});

test('hot-plug, restart, stale files, incompatible versions and live identity checks', async t => {
  const { directory, add, call, error } = await setup(t);
  const pet = await add();
  const write = async (record, { age = true } = {}) => {
    const file = join(directory, `${record.instanceId}.json`);
    await writeFile(file, JSON.stringify(record));
    if (age) { const old = new Date(Date.now() - 10_000); await utimes(file, old, old); }
    return file;
  };
  const zombie = await write({ ...pet.record, instanceId: randomUUID(), pid: 2147483647 });
  const corrupted = await write({ instanceId: randomUUID() });
  const fresh = await write({ ...pet.record, instanceId: randomUUID(), pid: 2147483647 }, { age: false });
  const incompatible = await write({ ...pet.record, instanceId: randomUUID(), protocolVersion: 1 });
  const mismatched = await write({ ...pet.record, instanceId: randomUUID() });
  assert.equal((await call('list_pets')).pets.length, 1);
  for (const file of [zombie, corrupted, mismatched]) await assert.rejects(readFile(file), { code: 'ENOENT' });
  for (const file of [fresh, incompatible]) assert.ok((await readFile(file)).length);
  await pet.close({ leaveRecord: true });
  await error('get_state', { petId: pet.id }, 'pet_not_found');
  const restarted = await add();
  assert.notEqual(restarted.id, pet.id);
  assert.equal((await call('get_state')).instanceId, restarted.id);
  await error('get_state', { petId: pet.id }, 'pet_not_found');
});

test('different pets execute independently and stdin close releases both leases', async t => {
  const { add, call, client } = await setup(t);
  let entered, finish;
  const ready = new Promise(resolve => { entered = resolve; });
  const barrier = new Promise(resolve => { finish = resolve; });
  const first = await add({ before: async path => {
    if (path === '/action') { entered(); await barrier; }
  } });
  const second = await add();
  const slow = call('set_action', { ...command, petId: first.id });
  try {
    await ready;
    assert.equal((await call('set_action', { ...command, petId: second.id })).status, 'pending');
  } finally { finish(); }
  await slow;
  await client.close();
  for (const pet of [first, second]) {
    const state = await new ControlClient(pet.url, pet.token).request('/state');
    assert.equal(state.mode, 'auto');
  }
});

test('discovery uses custom IPv4, defaults legacy records to loopback and rejects invalid hosts', async t => {
  const { add, directory, call } = await setup(t);
  const legacy = await add();
  const custom = await add({ host: '127.0.0.2' });
  assert.equal((await call('get_state', { petId: legacy.id })).instanceId, legacy.id);
  assert.equal((await call('get_state', { petId: custom.id })).instanceId, custom.id);
  const discovery = new ControlDiscovery({ ARKPETS_CONTROL_DIR: directory });
  const file = join(directory, `${custom.id}.json`);
  for (const host of ['0.0.0.0', 'localhost', '127.2', '127.0.0.02', '127.0.0.256', '127.0.0.2\n', null]) {
    await writeFile(file, JSON.stringify({ ...custom.record, host }));
    assert.deepEqual(await discovery.find(custom.id), { status: 'offline' }, String(host));
  }
});

test('static endpoint and transport safeguards', async t => {
  const pet = await fixture({ host: '127.0.0.2' });
  const { call } = await setup(t, pet);
  assert.equal((await call('get_state')).instanceId, pet.id);
  await assert.rejects(new ControlClient(pet.url, 'wrong').request('/info'), { code: 'unauthorized' });
  for (const url of ['http://localhost:8000', 'http://127.1:8000', 'http://127.0.0.1', 'http://0.0.0.0:8000',
    'http://127.0.0.256:8000', 'http://127.0.0.01:8000', 'http://127.0.0.1:0', 'http://127.0.0.1:65536',
    'http://[::1]:8000', 'http://user@127.0.0.1:8000', `${pet.url}/extra`, `${pet.url}?x=1`, `${pet.url}\n`]) {
    assert.throws(() => new ControlClient(url, pet.token));
  }
  for (const url of ['http://192.168.1.25:1', 'http://255.255.255.255:65535', `${pet.url}/`]) {
    assert.doesNotThrow(() => new ControlClient(url, pet.token));
  }
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const streaming = createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: `${pet.url}/info` }); res.end(); return; }
    res.on('close', closed);
    res.write(Buffer.alloc(1024 * 1024));
    res.write('x');
  });
  await new Promise(resolve => streaming.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { streaming.close(resolve); streaming.closeAllConnections(); }));
  const client = new ControlClient(`http://127.0.0.1:${streaming.address().port}`, pet.token, 3000);
  await assert.rejects(client.request('/redirect'), { code: 'control_unavailable' });
  const start = performance.now();
  await assert.rejects(client.request('/stream'), { code: 'control_unavailable' });
  assert.ok(performance.now() - start < 2500, 'Must abort before the response completes or times out');
  await Promise.race([disconnected, delay(500).then(() => assert.fail('Response stream stayed open'))]);
});

test('stdio retries an uncertain action without replaying it or losing its requestId', async t => {
  let drops = 2;
  const { add, call, error } = await setup(t);
  const pet = await add({ dropActionResponse: () => drops-- > 0 });
  const args = { ...command, petId: pet.id };
  const details = await error('set_action', args, 'control_unavailable');
  assert.deepEqual(details, { requestId: command.requestId });
  assert.equal((await call('set_action', args)).status, 'applied');
  assert.equal(pet.applied.length, 1);
  assert.deepEqual(pet.calls.filter(call => call.path === '/action').map(call => call.body), [command, command, command]);
});

for (const failure of ['503', 'timeout']) {
  test(`transient /info ${failure} preserves the lease for renewal and stdin cleanup`, async t => {
    let unavailable = false;
    const { client, add, call, error } = await setup(t);
    const pet = await add({ before: async path => {
      if (path !== '/info' || !unavailable) return;
      if (failure === 'timeout') { await delay(1000); return; }
      return { status: 503, body: { error: { code: 'control_unavailable' } } };
    } });
    const receipt = await call('set_action', { ...command, petId: pet.id });
    unavailable = true;
    assert.deepEqual(await call('list_pets'), { pets: [] });
    await error('get_state', { petId: pet.id }, 'pet_not_found');
    unavailable = false;
    const renewal = await call('renew_control', { petId: pet.id, leaseMs: 10000 });
    assert.equal(renewal.leaseId, receipt.leaseId);
    unavailable = true;
    assert.deepEqual(await call('list_pets'), { pets: [] });
    await client.close();
    assert.equal(pet.calls.find(call => call.path === '/control/release').body.leaseId, receipt.leaseId);
    assert.equal((await new ControlClient(pet.url, pet.token).request('/state')).mode, 'auto');
  });
}

test('confirmed /info rejection drops the old session even when the record is still present', async t => {
  const { add, call, error } = await setup(t);
  let override;
  const pet = await add({ before: path => path === '/info' ? override : undefined });
  for (const [index, invalid] of [
    { status: 401, body: {} },
    { status: 200, body: { protocolVersion: 1 } },
    { status: 200, body: { ...pet.record, instanceId: randomUUID() } },
  ].entries()) {
    const receipt = await call('set_action', { ...command, requestId: `confirmed-${index}`, petId: pet.id });
    override = invalid;
    assert.deepEqual(await call('list_pets'), { pets: [] });
    override = undefined;
    await error('renew_control', { petId: pet.id, leaseMs: 1000 }, 'lease_conflict');
    await new ControlClient(pet.url, pet.token).request('/control/release', { leaseId: receipt.leaseId });
  }
});

test('stage switch clears a stale session lease after Java reports expiry', async t => {
  let time = 0;
  const { add, call, error } = await setup(t);
  const pet = await add({ now: () => time });
  await call('set_action', { ...command, petId: pet.id, leaseMs: 1000 });
  time = 1000;
  await error('set_stage', { petId: pet.id, stage: 'C1' }, 'lease_expired');
  assert.equal((await call('get_state', { petId: pet.id })).stage, 0);
  assert.equal((await call('set_stage', { petId: pet.id, stage: 'C1' })).currentStage, 1);
});
