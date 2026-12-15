import { open, readdir, lstat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ControlClient, ControlError } from './client.js';
import { discoverySchema, identitySchema, type Identity, type Pet } from './protocol.js';

export type Endpoint = { identity: Identity; client: ControlClient };
type Probe = { status: 'online'; endpoint: Endpoint } | { status: 'offline' } | { status: 'unavailable' };
type Scan = { endpoints: Endpoint[]; unverified: ReadonlySet<string> | 'all' };
const offline = { status: 'offline' } as const;
const unavailable = { status: 'unavailable' } as const;
const maxFileBytes = 16 * 1024;
const cleanupGraceMs = 5000;
const candidate = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function publicPet({ identity }: Endpoint): Pet {
  return { petId: identity.instanceId, label: identity.label, model: identity.model, title: identity.title };
}

export class ControlDiscovery {
  private readonly fixed?: ControlClient;
  private readonly directory: string;
  private scanning?: Promise<Scan>;

  constructor(env = process.env) {
    this.directory = env.ARKPETS_CONTROL_DIR?.trim() || (process.platform === 'win32' && env.LOCALAPPDATA
      ? join(env.LOCALAPPDATA, 'ArkPets', 'control') : join(homedir(), '.arkpets', 'control'));
    if (env.ARKPETS_CONTROL_URL !== undefined) {
      this.fixed = new ControlClient(env.ARKPETS_CONTROL_URL ?? '', env.ARKPETS_CONTROL_TOKEN ?? '');
    }
  }

  scan(): Promise<Scan> {
    this.scanning ??= this.read().finally(() => { this.scanning = undefined; });
    return this.scanning;
  }

  async find(petId: string): Promise<Probe> {
    if (this.fixed) {
      const { endpoints, unverified } = await this.scan();
      const endpoint = endpoints.find(item => item.identity.instanceId === petId);
      if (endpoint) return { status: 'online', endpoint };
      return unverified === 'all' ? unavailable : offline;
    }
    const name = `${petId}.json`;
    return candidate.test(name) && petId.length === 36 ? this.inspect(name) : offline;
  }

  private async read(): Promise<Scan> {
    const endpoints: Endpoint[] = [];
    const unverified = new Set<string>();
    if (this.fixed) {
      const result = await this.probe(this.fixed);
      if (result.status === 'online') endpoints.push(result.endpoint);
      return { endpoints, unverified: result.status === 'unavailable' ? 'all' : unverified };
    }
    const files = await readdir(this.directory).catch(error => {
      if (errorCode(error) === 'ENOENT') return [];
      throw error;
    });
    const records = files.filter(name => candidate.test(name)).sort();
    for (let i = 0; i < records.length; i += 16) {
      const names = records.slice(i, i + 16);
      const batch = await Promise.all(names.map(async name => {
        const result = await this.inspect(name);
        if (result.status === 'online') return result.endpoint;
        if (result.status === 'unavailable') unverified.add(name.slice(0, -5));
      }));
      endpoints.push(...batch.filter(endpoint => endpoint !== undefined));
    }
    return { endpoints, unverified };
  }

  private async inspect(name: string): Promise<Probe> {
    const path = join(this.directory, name);
    try {
      const initial = await lstat(path);
      if (!initial.isFile()) return offline;
      const clean = async (): Promise<void> => {
        if (Date.now() - initial.mtimeMs < cleanupGraceMs) return;
        const latest = await lstat(path);
        if (latest.isFile() && latest.ino === initial.ino && latest.dev === initial.dev &&
            latest.size === initial.size && latest.mtimeMs === initial.mtimeMs && latest.ctimeMs === initial.ctimeMs) {
          await unlink(path);
        }
      };
      const discard = async () => {
        await clean().catch(() => undefined);
        return offline;
      };
      if (initial.size > maxFileBytes) return discard();
      const file = await open(path, 'r');
      let data: unknown;
      try {
        const current = await file.stat();
        if (current.ino !== initial.ino || current.dev !== initial.dev) return unavailable;
        const buffer = Buffer.alloc(maxFileBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length <= maxFileBytes) {
          try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))); }
          catch { /* Invalid JSON is handled by the schema check. */ }
        }
      } finally { await file.close(); }
      if (typeof data === 'object' && data !== null && 'protocolVersion' in data &&
          Number.isInteger(data.protocolVersion) && data.protocolVersion !== 2) return offline;
      const entry = discoverySchema.safeParse(data);
      if (!entry.success || `${entry.data.instanceId}.json` !== name) return discard();
      try { process.kill(entry.data.pid, 0); }
      catch (error) {
        if (errorCode(error) === 'ESRCH') return discard();
        if (errorCode(error) !== 'EPERM') return unavailable;
      }
      const client = new ControlClient(`http://${entry.data.host}:${entry.data.port}`, entry.data.token);
      const result = await this.probe(client);
      if (result.status !== 'online') return result;
      const live = result.endpoint.identity;
      if (live.instanceId !== entry.data.instanceId || live.pid !== entry.data.pid ||
          (live.processStartMs !== null && entry.data.processStartMs !== null && live.processStartMs !== entry.data.processStartMs)) {
        return discard();
      }
      return result;
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? offline : unavailable;
    }
  }

  private async probe(client: ControlClient): Promise<Probe> {
    try {
      const info = await client.request('/info', undefined, 750);
      if (typeof info === 'object' && info !== null && 'protocolVersion' in info &&
          Number.isInteger(info.protocolVersion) && info.protocolVersion !== 2) return offline;
      return { status: 'online', endpoint: { client, identity: identitySchema.parse(info) } };
    } catch (error) {
      return error instanceof ControlError && error.status === 401 ? offline : unavailable;
    }
  }
}
