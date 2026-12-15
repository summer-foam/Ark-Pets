import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

// Models the Java HTTP v2 contract. Java rendering is covered separately.
export async function fixture({ now = Date.now, before = async () => {}, dropActionResponse = () => false,
  onAction = () => {}, label = '测试桌宠', host } = {}) {
  const identity = { protocolVersion: 2, instanceId: randomUUID(), pid: process.pid,
    processStartMs: Math.floor(Date.now() - process.uptime() * 1000), label, model: 'fixture',
    title: 'ArkPets fixture', appVersion: '3.13.1' };
  const token = randomUUID();
  const calls = [];
  const applied = [];
  const history = new Map();
  const ended = new Map();
  const files = new Set();
  let stage = 0;
  let facing = 'right';
  let manual = false;
  let control;
  const stages = () => ({ currentStage: stage, currentStageName: `C${stage}`,
    stages: [0, 1].map(id => ({ id, name: `C${id}`, current: stage === id })) });
  const actions = () => [
    { id: 'Idle', type: 'idle', modes: ['once', 'hold'] },
    ...(stage === 0 ? [{ id: 'Interact', type: 'interact', modes: ['once'] }]
      : [{ id: 'Sit', type: 'sit', modes: ['once', 'hold'] }]),
  ];
  const server = createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const error = (status, code) => reply(status, { error: { code, message: code } });
    if (req.headers.authorization !== `Bearer ${token}`) return error(401, 'unauthorized');
    const path = req.url;
    const get = ['/info', '/state', '/actions', '/stages'].includes(path);
    if (!get && !['/action', '/stage', '/facing', '/control/renew', '/control/release'].includes(path)) return error(404, 'not_found');
    if (req.method !== (get ? 'GET' : 'POST')) return error(405, 'method_not_allowed');
    let body = {};
    if (!get) {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8192) return error(413, 'payload_too_large');
        chunks.push(chunk);
      }
      try { body = JSON.parse(Buffer.concat(chunks)); }
      catch { return error(400, 'invalid_json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error(400, 'invalid_json');
    }
    calls.push({ path, body });
    const override = await before(path, body);
    if (override) return reply(override.status, override.body);
    if (control && control.expires <= now()) { ended.set(control.leaseId, 'lease_expired'); control = undefined; }
    if (manual) control = undefined;
    if (path === '/info') return reply(200, identity);
    if (path === '/actions') return reply(200, { actions: actions() });
    if (path === '/stages') return reply(200, stages());
    if (path === '/state') return reply(200, {
      instanceId: identity.instanceId, label, model: identity.model, stage, stageName: `C${stage}`, facing, manual,
      currentAction: control?.action ?? 'Idle', targetAction: control?.action ?? null, mode: manual ? 'manual' : control ? 'external' : 'auto',
      priority: control?.priority ?? null, leaseRemainingMs: control ? control.expires - now() : 0, requestId: control?.requestId ?? null,
      status: control ? 'applied' : 'idle',
    });
    const { leaseId: owner, leaseMs, action, mode, requestId } = body;
    const ownerError = ended.get(owner) ?? (control && owner === control.leaseId ? undefined : 'lease_conflict');
    if (path === '/stage') {
      const next = [0, 1].find(id => body.stage === id || body.stage === `C${id}`);
      if (!Number.isInteger(body.stage) && (typeof body.stage !== 'string' || !body.stage.trim())) return error(400, 'invalid_request');
      if (next === undefined) return error(404, 'unknown_stage');
      if (manual) return error(409, 'manual_mode');
      if ((control || owner) && ownerError) return error(409, ownerError);
      stage = next;
      control = undefined;
      return reply(200, { ...stages(), actions: actions() });
    }
    if (path === '/facing') {
      if (!['left', 'right'].includes(body.facing)) return error(400, 'invalid_facing');
      if ((control || owner) && ownerError) return error(409, ownerError);
      facing = body.facing;
      return reply(200, { facing });
    }
    if (path === '/action' || path === '/control/renew') {
      if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 30000) return error(400, 'invalid_lease');
    }
    if (path === '/action') {
      if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128 ||
          typeof action !== 'string' || !action.trim() || action.length > 256) return error(400, 'invalid_request');
      if (!['once', 'hold'].includes(mode)) return error(400, 'unsupported_mode');
      const priority = Object.hasOwn(body, 'priority') ? body.priority : 'explicit';
      if (!['explicit', 'ambient'].includes(priority)) return error(400, 'invalid_priority');
      if (ended.has(owner)) return error(409, ownerError);
      for (const [id, receipt] of history) if (now() - receipt.time >= 60_000) history.delete(id);
      const signature = JSON.stringify([action, mode, leaseMs, priority]);
      const prior = history.get(requestId);
      if (prior) {
        if (prior.signature !== signature || (owner !== prior.leaseId && owner !== prior.owner))
          return error(409, 'request_conflict');
        if (prior.leaseId !== control?.leaseId) return error(409, ended.get(prior.leaseId) ?? 'request_conflict');
        if (dropActionResponse(body)) return res.destroy();
        return reply(200, { leaseId: prior.leaseId, requestId, status: control.requestId === requestId ? 'applied' : 'superseded' });
      }
      if (manual) return error(409, 'manual_mode');
      const preempt = control?.priority === 'ambient' && priority === 'explicit' && owner === undefined;
      if (!preempt && ((control || owner) && ownerError || control && control.priority !== priority)) return error(409, ownerError ?? 'lease_conflict');
      const clip = actions().find(clip => clip.id === action);
      if (!clip) return error(404, 'unknown_action');
      if (!clip.modes.includes(mode)) return error(400, 'unsupported_mode');
      if (history.size >= 4096) return error(503, 'request_capacity');
      if (preempt) { ended.set(control.leaseId, 'lease_preempted'); control = undefined; }
      const leaseId = control?.leaseId ?? randomUUID();
      control = { leaseId, requestId, action, priority, expires: now() + leaseMs };
      history.set(requestId, { signature, leaseId, owner, time: now() });
      applied.push(body);
      onAction(body);
      if (dropActionResponse(body)) return res.destroy();
      return reply(200, { leaseId, requestId, status: 'pending' });
    }
    if (ownerError) return error(409, ownerError);
    if (path === '/control/renew') {
      control.expires = now() + leaseMs;
      return reply(200, { leaseId: owner, leaseRemainingMs: leaseMs });
    }
    control = undefined;
    return reply(200, { released: true });
  });
  const address = host ?? '127.0.0.1';
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, address, resolve);
  });
  const port = server.address().port;
  return {
    record: { ...identity, host, port, token }, id: identity.instanceId, token, url: `http://${address}:${port}`, calls, applied,
    setManual(value) { manual = value; },
    async publish(directory) {
      const file = join(directory, `${identity.instanceId}.json`);
      await writeFile(`${file}.tmp`, JSON.stringify(this.record));
      await rename(`${file}.tmp`, file);
      files.add(file);
    },
    async close({ leaveRecord = false } = {}) {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      if (!leaveRecord) await Promise.all([...files].map(file => unlink(file).catch(() => undefined)));
    },
  };
}
