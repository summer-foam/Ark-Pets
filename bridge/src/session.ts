import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ControlClient, ControlError } from './client.js';
import { ControlDiscovery, publicPet } from './discovery.js';
import {
  acceptedSchema, actionsSchema, facingSchema, releaseSchema, renewSchema, stageResultSchema,
  stagesSchema, stateSchema, type Command,
} from './protocol.js';

const receiptTtl = 60_000;
const responseBudget = 8000;
type ActionBody = Command & { requestId: string; leaseId?: string };
type Receipt = { body: ActionBody; started: number; forgetAt: number; uncertain: boolean };
const lostLease = (error: unknown) => error instanceof ControlError && error.status === 409 &&
  ['lease_conflict', 'lease_expired', 'lease_preempted'].includes(error.code);
const uncertainWrite = (error: unknown) => !(error instanceof ControlError) || error.code === 'control_unavailable';

export class PetSession {
  private tail: Promise<unknown> = Promise.resolve();
  private leaseId?: string;
  private readonly receipts = new Map<string, Receipt>();
  private uncertainAcquisition?: Receipt;

  constructor(private client: ControlClient, private now = () => performance.now()) {}

  updateClient(client: ControlClient) { this.client = client; }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  state() { return this.serial(async () => stateSchema.parse(await this.client.request('/state'))); }
  actions() { return this.serial(async () => actionsSchema.parse(await this.client.request('/actions'))); }
  stages() { return this.serial(async () => stagesSchema.parse(await this.client.request('/stages'))); }

  setAction(command: Command) {
    const requestId = command.requestId ?? randomUUID();
    return this.serial(async () => {
      const now = this.now();
      for (const [id, receipt] of this.receipts) if (receipt.forgetAt <= now) this.receipts.delete(id);
      const previous = this.receipts.get(requestId);
      if (previous && (previous.body.action !== command.action || previous.body.mode !== command.mode ||
          previous.body.leaseMs !== command.leaseMs)) throw new ControlError(409, 'request_conflict');
      if (previous && now >= previous.started + (previous.uncertain ? command.leaseMs : receiptTtl)) {
        throw new ControlError(409, 'request_expired', '不确定写入的确认期限已结束', { requestId });
      }
      if (this.uncertainAcquisition && this.uncertainAcquisition !== previous &&
          now < this.uncertainAcquisition.forgetAt - receiptTtl + this.uncertainAcquisition.body.leaseMs) {
        throw new ControlError(503, 'write_uncertain', '等待未确认的租约结束', { requestId: this.uncertainAcquisition.body.requestId });
      }
      if (!previous && this.receipts.size >= 4096) throw new ControlError(503, 'request_capacity');
      const receipt = previous ?? { body: { ...command, requestId, leaseId: this.leaseId },
        started: now, forgetAt: now + receiptTtl, uncertain: false };
      const attempt = async () => {
        const result = acceptedSchema.parse(await this.client.request('/action', receipt.body));
        if (result.requestId !== requestId) throw new Error('Unexpected request receipt');
        return result;
      };
      try {
        let result;
        try { result = await attempt(); }
        catch (error) {
          if (!uncertainWrite(error) || this.now() >= receipt.started + command.leaseMs) throw error;
          receipt.uncertain = true;
          result = await attempt();
        }
        this.leaseId = result.leaseId;
        if (this.uncertainAcquisition === receipt) this.uncertainAcquisition = undefined;
        if (!previous || receipt.uncertain) receipt.forgetAt = this.now() + receiptTtl + responseBudget;
        receipt.uncertain = false;
        this.receipts.set(requestId, receipt);
        return result;
      } catch (error) {
        if (lostLease(error) && receipt.body.leaseId === this.leaseId) this.leaseId = undefined;
        if (uncertainWrite(error) || receipt.uncertain) {
          receipt.uncertain = true;
          receipt.forgetAt = this.now() + receiptTtl + responseBudget;
          this.receipts.set(requestId, receipt);
          if (!receipt.body.leaseId && !this.leaseId) this.uncertainAcquisition = receipt;
        }
        if (uncertainWrite(error)) throw new ControlError(503, 'control_unavailable', undefined, { requestId });
        throw error;
      }
    });
  }

  private async write<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); }
    catch (error) {
      if (lostLease(error)) this.leaseId = undefined;
      throw error;
    }
  }

  renew(leaseMs: number) {
    return this.serial(() => this.write(async () => {
      if (!this.leaseId) throw new ControlError(409, 'lease_conflict');
      return renewSchema.parse(await this.client.request('/control/renew', { leaseId: this.leaseId, leaseMs }));
    }));
  }

  release() {
    return this.serial(() => this.write(async () => {
      if (!this.leaseId) return { released: true as const };
      const result = releaseSchema.parse(await this.client.request('/control/release', { leaseId: this.leaseId }));
      this.leaseId = undefined;
      return result;
    }));
  }

  setStage(stage: string | number) {
    return this.serial(() => this.write(async () => {
      const result = stageResultSchema.parse(await this.client.request('/stage', { stage, leaseId: this.leaseId }));
      this.leaseId = undefined;
      return result;
    }));
  }

  setFacing(facing: 'left' | 'right') {
    return this.serial(() => this.write(async () => facingSchema.parse(
      await this.client.request('/facing', { facing, leaseId: this.leaseId }))));
  }
}

export class PetRouter {
  private readonly sessions = new Map<string, PetSession>();
  private closing = false;

  constructor(private discovery = new ControlDiscovery()) {}

  private async refresh() {
    if (this.closing) throw new ControlError(503, 'control_unavailable');
    const previous = new Map(this.sessions);
    const { endpoints, unverified } = await this.discovery.scan();
    if (this.closing) throw new ControlError(503, 'control_unavailable');
    if (unverified !== 'all') {
      const live = new Set(endpoints.map(endpoint => endpoint.identity.instanceId));
      for (const [id, session] of previous) {
        if (!live.has(id) && !unverified.has(id) && this.sessions.get(id) === session) this.sessions.delete(id);
      }
    }
    return endpoints;
  }

  async list() { return { pets: (await this.refresh()).map(publicPet) }; }

  async route(petId?: string) {
    if (this.closing) throw new ControlError(503, 'control_unavailable');
    const endpoints = petId === undefined ? await this.refresh() : undefined;
    if (endpoints && endpoints.length > 1) throw new ControlError(409, 'ambiguous_target', '有多只桌宠，请指定 petId',
      { candidates: endpoints.map(publicPet) });
    const result = petId === undefined ? undefined : await this.discovery.find(petId);
    if (this.closing) throw new ControlError(503, 'control_unavailable');
    if (petId !== undefined && result?.status === 'offline') this.sessions.delete(petId);
    const endpoint = result?.status === 'online' ? result.endpoint : endpoints?.[0];
    if (!endpoint) throw new ControlError(404, 'pet_not_found', '找不到在线桌宠');
    const id = endpoint.identity.instanceId;
    const session = this.sessions.get(id) ?? new PetSession(endpoint.client);
    session.updateClient(endpoint.client);
    this.sessions.set(id, session);
    return session;
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([...this.sessions.values()].map(session => session.release()));
    this.sessions.clear();
  }
}
