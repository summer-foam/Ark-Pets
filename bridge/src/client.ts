import { isControlHost } from './protocol.js';

const responseLimit = 1024 * 1024;
const messages: Readonly<Record<string, string>> = {
  invalid_request: '请求参数无效', invalid_json: '请求体必须为 JSON 对象', invalid_lease: '租约参数无效',
  unsupported_mode: '动作模式不受支持', invalid_facing: '朝向参数无效', invalid_priority: '优先级无效',
  unauthorized: '缺少有效的控制凭据', not_found: '控制路径不存在', unknown_action: '当前阶段不存在此动作',
  unknown_stage: '指定阶段不存在', method_not_allowed: '请求方法不受支持', lease_conflict: '租约归属不匹配',
  lease_expired: '租约已过期', lease_preempted: '租约已被抢占', request_conflict: '请求内容或租约归属不匹配',
  manual_mode: '手动模式正在控制动作', payload_too_large: '请求体超过 8192 字节',
  render_unavailable: '渲染线程暂不可用', request_capacity: '请求去重记录暂满', control_unavailable: '控制服务不可用、响应无效或超时',
};
export class ControlError extends Error {
  constructor(public status: number, public code: string, message = messages[code], public details?: unknown) {
    super(message);
  }
}

export class ControlClient {
  private readonly base: string;
  constructor(base: string, private readonly token: string, private readonly timeoutMs = 2000) {
    const match = /^http:\/\/([0-9.]+):([1-9][0-9]{0,4})\/?$/.exec(base);
    if (!match || match[0] !== base || !isControlHost(match[1] ?? '') || Number(match[2]) > 65535)
      throw new Error('ARKPETS_CONTROL_URL 必须为 http://<IPv4>:<端口>，IPv4 不可为 0.0.0.0，端口须为 1–65535');
    if (!/^[!-~]{1,512}$/.test(token) || /\s/.test(token)) throw new Error('ARKPETS_CONTROL_TOKEN 格式无效');
    this.base = base.replace(/\/$/, '');
  }

  async request(path: `/${string}`, body?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    try {
      const response = await fetch(this.base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined);
        throw new ControlError(401, 'unauthorized');
      }
      if (!response.body) throw new Error('empty response');
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > responseLimit) throw new Error('response limit');
          chunks.push(value);
        }
      } finally {
        void reader.cancel().catch(() => undefined);
      }
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
      if (!response.ok) {
        const code = data?.error?.code;
        if (typeof code === 'string' && Object.hasOwn(messages, code)) throw new ControlError(response.status, code);
        throw new Error('unknown control error');
      }
      return data;
    } catch (error) {
      if (error instanceof ControlError) throw error;
      throw new ControlError(503, 'control_unavailable');
    }
  }
}
