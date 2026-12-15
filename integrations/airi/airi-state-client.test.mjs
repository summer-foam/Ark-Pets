import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createAiriStateClient } from './airi-state-client.mjs';

const token = 'test-secret-never-print';
async function fixture(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/state`;
}
function safeFailure(error) {
  assert.equal(error.message.includes(token), false);
  assert.equal(error.stack.includes(token), false);
  assert.equal(error.cause, undefined);
  return true;
}

test('posts all states and repeated heartbeats using the bridge contract', async (t) => {
  const received = [];
  const url = await fixture(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ method: req.method, path: req.url, auth: req.headers.authorization,
      contentType: req.headers['content-type'], body: JSON.parse(body) });
    res.end(JSON.stringify({ accepted: true, state: JSON.parse(body).state }));
  });
  const send = createAiriStateClient({ url, token });
  for (const state of ['thinking', 'voicing', 'voicing', 'silent']) await send({ state });
  assert.deepEqual(received, ['thinking', 'voicing', 'voicing', 'silent'].map(state => ({
    method: 'POST', path: '/state', auth: `Bearer ${token}`,
    contentType: 'application/json', body: { state },
  })));
});

test('rejects remote, credentialed, or mismatched endpoints before sending', () => {
  for (const url of ['https://127.0.0.1/state', 'http://localhost/state',
    'http://192.168.1.1/state', 'http://[::1]/state', 'http://127.0.0.1/',
    `http://user:${token}@127.0.0.1/state`, `http://127.0.0.1/state?token=${token}`,
    'http://127.0.0.1/state#fragment', token]) {
    assert.throws(() => createAiriStateClient({ url, token }), safeFailure);
  }
});

test('validates configuration and state without leaking supplied values', async () => {
  const url = 'http://127.0.0.1:8767/state';
  for (const timeoutMs of [0, -1, 1.5, Infinity, 30001])
    assert.throws(() => createAiriStateClient({ url, token, timeoutMs }));
  for (const invalidToken of ['', `${token}\r\nInjected: yes`])
    assert.throws(() => createAiriStateClient({ url, token: invalidToken }), safeFailure);
  await assert.rejects(createAiriStateClient({ url, token })({ state: token }), safeFailure);
});

test('rejects non-2xx and bad acknowledgements without exposing response bodies', async (t) => {
  for (const [status, body] of [[401, token], [503, token], [200, token],
    [200, JSON.stringify({ accepted: false, state: 'silent' })],
    [200, JSON.stringify({ accepted: true, state: 'voicing' })]]) {
    const url = await fixture(t, (_req, res) => { res.writeHead(status); res.end(body); });
    await assert.rejects(createAiriStateClient({ url, token })({ state: 'silent' }), safeFailure);
  }
});

test('does not follow redirects or forward credentials to the target', async (t) => {
  let targetRequests = 0;
  const target = await fixture(t, (_req, res) => { targetRequests++; res.end(); });
  const url = await fixture(t, (_req, res) => { res.writeHead(307, { Location: target }); res.end(); });
  await assert.rejects(createAiriStateClient({ url, token })({ state: 'silent' }), safeFailure);
  assert.equal(targetRequests, 0);
});

test('times out while waiting for headers or an unfinished response body', async (t) => {
  for (const sendHeaders of [false, true]) {
    const url = await fixture(t, (_req, res) => {
      if (sendHeaders) { res.writeHead(200); res.write('{"accepted":'); }
    });
    await assert.rejects(createAiriStateClient({ url, token, timeoutMs: 100 })({ state: 'voicing' }),
      error => { safeFailure(error); assert.match(error.message, /timed out/); return true; });
  }
});

test('sanitizes a network failure', async (t) => {
  const url = await fixture(t, req => req.socket.destroy());
  await assert.rejects(createAiriStateClient({ url, token })({ state: 'silent' }), safeFailure);
});
