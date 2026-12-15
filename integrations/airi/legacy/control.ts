import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const commandSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  action: z.string().min(1).max(256),
  mode: z.enum(['once', 'hold']),
  leaseMs: z.number().int().min(1000).max(30000),
}).strict();
export type Command = z.infer<typeof commandSchema>;
export type InputState = 'thinking' | 'voicing' | 'silent';
const actionsSchema = z.object({ actions: z.array(z.object({
  id: z.string(), type: z.string(), modes: z.array(z.enum(['once', 'hold'])),
})) });
const acceptedSchema = z.object({ leaseId: z.string(), requestId: z.string(), status: z.enum(['pending', 'applied']) });

export class ControlError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const lostLease = (error: unknown) => error instanceof ControlError && error.status === 409 &&
  ['lease_conflict', 'lease_expired'].includes(error.code);
const uncertainWrite = (error: unknown) => !(error instanceof ControlError) || error.status >= 500;
type ActionRequest = Command & { requestId: string; leaseId?: string };

export class ControlClient {
  constructor(private base: string, private token: string, private timeoutMs = 2000) {
    const url = new URL(base);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('ARKPETS_CONTROL_URL 必须是 http://127.0.0.1:<port>');
    }
    if (!token.trim()) throw new Error('必须设置 ARKPETS_CONTROL_TOKEN');
  }
  async request(path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.base), {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error',
      });
      const text = await response.text();
      if (text.length > 1024 * 1024) throw new Error('response too large');
      const data = JSON.parse(text);
      if (!response.ok) throw new ControlError(response.status, String(data.error?.code ?? 'http_error'), String(data.error?.message ?? '控制请求失败'));
      return data;
    } catch (error) {
      if (error instanceof ControlError) throw error;
      throw new ControlError(503, 'control_unavailable', '控制服务不可用、响应无效或请求超时');
    }
  }
  state() { return this.request('/state'); }
  async actions() { return actionsSchema.parse(await this.request('/actions')); }
}

/** Serializes lease changes so state input and explicit commands cannot race. */
export class Controller {
  private queue: Promise<unknown> = Promise.resolve();
  private leaseId?: string;
  private explicitUntil = 0;
  private latest?: InputState;
  private lastInput = -Infinity;
  private edge = 0;
  private appliedEdge = -1;
  private renewedAt = -Infinity;
  private stopped = false;
  private pendingState?: { edge: number; body: ActionRequest; deadline: number; settleUntil: number; uncertain?: boolean };
  private blockedEdge = -1;
  private quarantineUntil = 0;
  private uncertainExplicit = new Map<string, { signature: string; body: ActionRequest; deadline: number }>();
  private cache = new Map<string, { signature: string; result: unknown }>();
  constructor(public client: ControlClient, private now = Date.now, private inputTimeoutMs = 3500) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
  setAction(raw: Command) {
    const parsed = commandSchema.parse(raw);
    const command = { ...parsed, requestId: parsed.requestId ?? randomUUID() };
    return this.serial(async () => {
      const signature = JSON.stringify([command.action, command.mode, command.leaseMs]);
      const prior = this.cache.get(command.requestId);
      if (prior) {
        if (prior.signature !== signature) throw new ControlError(409, 'duplicate_request', '相同 requestId 不可用于不同内容');
        return prior.result;
      }
      const pending = this.uncertainExplicit.get(command.requestId);
      if (pending && pending.signature !== signature) throw new ControlError(409, 'request_conflict', '相同 requestId 不可用于不同内容');
      if (pending && this.now() >= pending.deadline) throw new ControlError(409, 'request_expired', '不确定请求确认期限已结束；请使用新 requestId');
      if (!pending && this.now() < this.quarantineUntil) throw new ControlError(503, 'write_uncertain', '等待未确认租约到期');
      const deadline = pending?.deadline ?? this.now() + command.leaseMs;
      const body = pending?.body ?? { ...command, ...(this.leaseId ? { leaseId: this.leaseId } : {}) };
      if (this.pendingState) {
        if (!this.leaseId) throw new ControlError(503, 'write_uncertain', '状态请求尚未确认，请稍后重试');
        this.pendingState = undefined;
      }
      let result;
      try {
        result = acceptedSchema.parse(await this.client.request('/action', body));
      } catch (error) {
        if (uncertainWrite(error)) {
          this.uncertainExplicit.set(command.requestId, { signature, body, deadline });
          if (this.uncertainExplicit.size > 256) this.uncertainExplicit.delete(this.uncertainExplicit.keys().next().value!);
          this.explicitUntil = Math.max(this.explicitUntil, deadline);
          this.appliedEdge = -1;
          if (!this.leaseId) this.quarantineUntil = Math.max(this.quarantineUntil, this.now() + command.leaseMs);
        } else if (lostLease(error)) {
          this.leaseId = undefined;
          this.explicitUntil = 0;
          this.appliedEdge = -1;
        }
        throw error;
      }
      this.leaseId = result.leaseId;
      this.quarantineUntil = 0;
      this.uncertainExplicit.delete(command.requestId);
      this.explicitUntil = deadline;
      this.appliedEdge = -1;
      this.cache.set(command.requestId, { signature, result });
      if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
      return result;
    });
  }
  private async dropLease() {
    if (!this.leaseId) return;
    const leaseId = this.leaseId;
    try { await this.client.request('/control/release', { leaseId }); }
    catch (error) { if (!lostLease(error)) throw error; }
    this.leaseId = undefined;
    this.appliedEdge = -1;
  }
  release() {
    return this.serial(async () => {
      await this.dropLease();
      if (this.pendingState && !this.pendingState.body.leaseId) this.quarantineUntil = Math.max(this.quarantineUntil, this.pendingState.settleUntil);
      this.pendingState = undefined;
      this.explicitUntil = 0;
      // A release also clears state input; a subsequent heartbeat can resume it.
      this.latest = undefined;
      this.lastInput = -Infinity;
      return { released: true };
    });
  }
  input(state: InputState) {
    // Capture freshness on arrival, independent of command completion and edges.
    this.lastInput = this.now();
    if (state !== this.latest) { this.latest = state; this.edge++; }
    return this.tick();
  }
  tick() {
    return this.serial(async () => {
      if (this.stopped || this.now() < this.explicitUntil || this.now() < this.quarantineUntil) return;
      if (this.explicitUntil) { await this.dropLease(); this.explicitUntil = 0; }
      if (!this.latest || this.now() - this.lastInput >= this.inputTimeoutMs) {
        if (this.pendingState && !this.leaseId) this.quarantineUntil = this.pendingState.settleUntil;
        this.pendingState = undefined;
        await this.dropLease(); return;
      }
      try {
        if (this.pendingState && (this.now() >= this.pendingState.deadline || this.pendingState.edge !== this.edge)) {
          const abandoned = this.pendingState;
          this.pendingState = undefined;
          this.blockedEdge = abandoned.edge;
          if (this.leaseId) await this.dropLease();
          else this.quarantineUntil = abandoned.settleUntil;
          if (this.now() < this.quarantineUntil) return;
        }
        if (this.blockedEdge === this.edge) return;
        if (this.appliedEdge !== this.edge || !this.leaseId) {
          const edge = this.edge;
          const state = this.latest;
          if (!this.pendingState) {
          const { actions } = await this.client.actions();
          const type = state === 'voicing' ? 'interact' : 'idle';
          const mode = state === 'voicing' ? 'once' : 'hold';
          const action = actions.find(a => a.type === type && a.modes.includes(mode));
          if (!action) throw new ControlError(404, 'mapping_unavailable', `当前阶段不支持 ${type} ${mode}，无法映射 ${state}`);
          if (this.now() - this.lastInput >= this.inputTimeoutMs || edge !== this.edge) return;
          this.pendingState = { edge, deadline: this.now() + 5000, settleUntil: this.now() + 5000, body: {
            requestId: randomUUID(), action: action.id, mode, leaseMs: 5000,
            ...(this.leaseId ? { leaseId: this.leaseId } : {}),
          } };
          }
          const pending = this.pendingState;
          let result;
          try { result = acceptedSchema.parse(await this.client.request('/action', pending.body)); }
          finally { pending.settleUntil = this.now() + 5000; }
          this.leaseId = result.leaseId;
          this.appliedEdge = pending.edge;
          this.pendingState = undefined;
          this.renewedAt = this.now();
        } else if (this.now() - this.renewedAt >= 1000) {
          await this.client.request('/control/renew', { leaseId: this.leaseId, leaseMs: 5000 });
          this.renewedAt = this.now();
        }
      } catch (error) {
        if (uncertainWrite(error) && this.pendingState) this.pendingState.uncertain = true;
        if (!uncertainWrite(error) && this.pendingState) {
          // An initial ownership rejection did not execute this edge. A rejection
          // after a lost response cannot establish whether an earlier attempt played.
          if (!lostLease(error) || this.pendingState.uncertain) {
            this.blockedEdge = this.pendingState.edge;
            if (!this.leaseId) this.quarantineUntil = this.pendingState.settleUntil;
          }
          this.pendingState = undefined;
        }
        if (lostLease(error)) { this.leaseId = undefined; this.appliedEdge = -1; }
        throw error;
      }
    });
  }
  async close() {
    this.stopped = true;
    await this.release();
  }
}
