import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Controller, ControlError } from './control.js';

const inputSchema = z.object({ state: z.enum(['thinking', 'voicing', 'silent']) }).strict();
export async function startAdapter(controller: Controller, token: string, port: number) {
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      reply(401, { error: { code: 'unauthorized', message: '认证失败' } }); req.resume(); return;
    }
    if (req.method !== 'POST' || req.url !== '/state') { reply(404, { error: { code: 'not_found', message: '未知路径' } }); req.resume(); return; }
    try {
      let body = '';
      let bytes = 0;
      req.setTimeout(2000, () => req.destroy());
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) { reply(413, { error: { code: 'too_large', message: '请求过大' } }); return; }
        body += chunk.toString('utf8');
      }
      const input = inputSchema.parse(JSON.parse(body));
      await controller.input(input.state);
      reply(200, { accepted: true, state: input.state });
    } catch (error) {
      const status = error instanceof ControlError ? error.status : 400;
      reply(status, { error: { code: error instanceof ControlError ? error.code : 'invalid_input', message: error instanceof ControlError ? error.message : '状态必须为 thinking、voicing 或 silent' } });
    }
  });
  server.requestTimeout = 3000;
  server.headersTimeout = 3000;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return server;
}
