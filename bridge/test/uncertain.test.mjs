import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlClient } from '../dist/client.js';
import { PetSession } from '../dist/session.js';
import { fixture } from './fixture.mjs';

const body = { requestId: 'retry', action: 'Interact', mode: 'once', leaseMs: 1000 };

for (const lostResponses of [1, 2]) {
  test(`recovers from ${lostResponses} lost action responses with the original request`, async t => {
    let drop = lostResponses;
    const pet = await fixture({ dropActionResponse: () => drop-- > 0 });
    t.after(pet.close);
    const session = new PetSession(new ControlClient(pet.url, pet.token));
    if (lostResponses > 1) await assert.rejects(session.setAction(body), { code: 'control_unavailable' });
    const result = await session.setAction(body);
    assert.equal(result.status, 'applied');
    const requests = pet.calls.filter(call => call.path === '/action');
    assert.equal(requests.length, lostResponses + 1);
    for (const request of requests) assert.deepEqual(request.body, body);
    assert.equal(pet.applied.length, 1);
    await session.release();
  });
}

test('uncertain acquisition blocks replacement and never replays after its confirmation deadline', async t => {
  let time = 0;
  const pet = await fixture({ now: () => time, dropActionResponse: () => true });
  t.after(pet.close);
  const session = new PetSession(new ControlClient(pet.url, pet.token), () => time);
  await assert.rejects(session.setAction(body), { code: 'control_unavailable' });
  await assert.rejects(session.setAction({ ...body, requestId: 'other' }), { code: 'write_uncertain' });
  time = 1000;
  await assert.rejects(session.setAction(body), { code: 'request_expired' });
  assert.equal(pet.calls.filter(call => call.path === '/action').length, 2);
  assert.equal(pet.applied.length, 1);
  assert.equal((await session.state()).mode, 'auto');
});

test('foreign ambient lease is preempted through the explicit MCP session', async t => {
  const pet = await fixture();
  t.after(pet.close);
  const client = new ControlClient(pet.url, pet.token);
  const ambient = await client.request('/action', { ...body, requestId: 'ambient', priority: 'ambient' });
  assert.equal((await client.request('/state')).priority, 'ambient');
  const session = new PetSession(client);
  assert.notEqual((await session.setAction(body)).leaseId, ambient.leaseId);
  await assert.rejects(client.request('/control/release', { leaseId: ambient.leaseId }), { code: 'lease_preempted' });
  await assert.rejects(client.request('/stage', { stage: 'C1', leaseId: ambient.leaseId }), { code: 'lease_preempted' });
  await assert.rejects(client.request('/action', { ...body, requestId: 'ambient', priority: 'ambient' }), { code: 'lease_preempted' });
  await session.release();
});
