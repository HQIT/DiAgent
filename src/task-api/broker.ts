/** 每任务独占的模型通道；本地授权撤销会立即中断全部上游推理。 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { chmod, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { isObject, TaskApiError } from './inputs.js';
import type { ResolvedUpstreamModel } from './models.js';

export interface TaskUsage {
  model_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface TaskBroker {
  readonly socketPath: string;
  readonly localGrant: string;
  snapshotUsage(): TaskUsage;
  revoke(): void;
  close(): Promise<void>;
}

function tokenUsage(value: unknown): Omit<TaskUsage, 'model_requests'> | undefined {
  if (!isObject(value) || !isObject(value.usage)) return undefined;
  const { prompt_tokens, completion_tokens, total_tokens } = value.usage;
  if (![prompt_tokens, completion_tokens, total_tokens].every(v => Number.isSafeInteger(v) && (v as number) >= 0)) return undefined;
  return { prompt_tokens: prompt_tokens as number, completion_tokens: completion_tokens as number, total_tokens: total_tokens as number };
}

/** 错误先有界收集再脱敏，避免跨分块凭据穿透；超限时只返回固定错误。 */
async function sanitizedErrorBody(result: Response, apiKey?: string): Promise<string> {
  const limit = 64 * 1024;
  const fallback = JSON.stringify({ error: 'Upstream model request failed' });
  const reader = result.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) { await reader.cancel(); return fallback; }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  let text = Buffer.concat(chunks).toString('utf8');
  if (apiKey) {
    const secrets = new Set([apiKey, encodeURIComponent(apiKey), JSON.stringify(apiKey).slice(1, -1),
      Buffer.from(apiKey).toString('base64'), Buffer.from(apiKey).toString('base64url')]);
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join('[REDACTED]');
  }
  return Buffer.byteLength(text) <= limit ? text : fallback;
}

/** 监听私有 socket；文件路径超过 AF_UNIX 上限时要求部署方缩短状态根目录。 */
export async function openTaskBroker(options: {
  socketPath: string;
  upstream: ResolvedUpstreamModel;
  fetchImpl?: typeof fetch;
  hostToolHandler?: (reqBody: Record<string, unknown>, signal: AbortSignal) => Promise<{ status: number; body: Record<string, unknown> }>;
}): Promise<TaskBroker> {
  const { socketPath, upstream, fetchImpl = fetch } = options;
  const namedPipe = process.platform === 'win32' && socketPath.startsWith('\\\\.\\pipe\\');
  if (!namedPipe && Buffer.byteLength(socketPath) > 104) {
    throw new TaskApiError(500, 'Model socket path exceeds AF_UNIX limit; use a shorter task root or brokerSocketDir');
  }
  if (!namedPipe) await rm(socketPath, { force: true });
  const localGrant = randomUUID();
  const expected = Buffer.from('Bearer ' + localGrant);
  const usage: TaskUsage = { model_requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const controllers = new Set<AbortController>();
  const handlers = new Set<Promise<void>>();
  let revoked = false;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const hostCall = request.url === '/tools/call' && !!options.hostToolHandler;
    if (request.method !== 'POST' || (!hostCall && request.url !== '/v1/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (revoked || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      response.writeHead(401).end();
      return;
    }
    const controller = new AbortController();
    controllers.add(controller);
    response.once('close', () => controller.abort());
    let latest: ReturnType<typeof tokenUsage>;
    const inspect = (text: string) => {
      try {
        const next = tokenUsage(JSON.parse(text));
        if (next) {
          usage.prompt_tokens += next.prompt_tokens - (latest?.prompt_tokens ?? 0);
          usage.completion_tokens += next.completion_tokens - (latest?.completion_tokens ?? 0);
          usage.total_tokens += next.total_tokens - (latest?.total_tokens ?? 0);
          latest = next;
        }
      } catch {
        // SSE 心跳、[DONE] 及非 JSON 错误响应不含可计量 usage。
      }
    };
    try {
      const limit = hostCall ? 256 * 1024 : (upstream.inputModalities?.includes('image') ? 32 : 16) * 1024 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) {
          request.resume();
          response.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!isObject(parsed)) throw new Error('Expected object');
        body = parsed;
      } catch {
        if (hostCall) response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          error_code: 'invalid_tool_call', message: 'Expected a UTF-8 JSON tool call object', retryable: false,
        }));
        else response.writeHead(400).end();
        return;
      }
      if (revoked) { response.writeHead(401).end(); return; }
      if (hostCall) {
        const result = await options.hostToolHandler!(body, controller.signal);
        if (!response.destroyed) response.writeHead(result.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result.body));
        return;
      }
      // 容器只获准使用本任务选定的模型，不能借同一密钥切换上游模型。
      body.model = upstream.model;
      if (body.stream === true) body.stream_options = { ...(isObject(body.stream_options) ? body.stream_options : {}), include_usage: true };
      if (revoked) { response.writeHead(401).end(); return; }
      usage.model_requests += 1;
      const result = await fetchImpl(upstream.baseURL.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST', body: JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60 * 1000)]),
        headers: { 'Content-Type': 'application/json',
          ...(upstream.apiKey && upstream.apiKey !== 'not-needed' ? { Authorization: 'Bearer ' + upstream.apiKey } : {}) },
      });
      const contentType = result.headers.get('content-type') ?? 'application/json';
      if (!result.ok) {
        const text = await sanitizedErrorBody(result, upstream.apiKey);
        response.writeHead(result.status, { 'Content-Type': contentType }).end(text);
        return;
      }
      const sse = contentType.includes('text/event-stream');
      const json = contentType.includes('application/json');
      const decoder = new TextDecoder();
      let buffered = '';
      let oversizedLine = false;
      let jsonBytes = 0;
      let oversizedJson = false;
      const tap = (text: string) => {
        buffered += text;
        if (!sse) return;
        let newline: number;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline).replace(/\r$/, '');
          buffered = buffered.slice(newline + 1);
          if (!oversizedLine && line.startsWith('data:')) inspect(line.slice(5).trim());
          oversizedLine = false;
        }
        // 限制旁路解析占用，响应字节仍立即转发。
        if (buffered.length > 1024 * 1024) { buffered = ''; oversizedLine = true; }
      };
      response.writeHead(result.status, { 'Content-Type': contentType });
      if (!result.body) { response.end(); return; }
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          if (json) {
            jsonBytes += chunk.length;
            if (jsonBytes > 32 * 1024 * 1024) {
              oversizedJson = true;
              buffered = '';
            }
          }
          if (sse || (json && !oversizedJson)) tap(decoder.decode(chunk, { stream: true }));
          callback(null, chunk);
        },
        flush(callback) {
          if (sse || (json && !oversizedJson)) tap(decoder.decode());
          if (sse && buffered.startsWith('data:') && !oversizedLine) inspect(buffered.slice(5).trim());
          if (json && !oversizedJson) inspect(buffered);
          callback();
        },
      });
      await pipeline(Readable.fromWeb(result.body as unknown as NodeReadableStream), meter, response);
    } finally {
      controllers.delete(controller);
    }
  }

  const server = createServer((request, response) => {
    const pending = handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    }).finally(() => handlers.delete(pending));
    handlers.add(pending);
  });
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    if (process.platform !== 'win32') await chmod(socketPath, 0o600);
  } catch (error) {
    server.close();
    if (!namedPipe) await rm(socketPath, { force: true });
    const code = (error as NodeJS.ErrnoException).code;
    throw new TaskApiError(500, ['EINVAL', 'ENAMETOOLONG'].includes(code ?? '')
      ? 'Cannot bind model socket: AF_UNIX path is too long' : 'Cannot bind private model socket');
  }
  let closing: Promise<void> | undefined;
  const revoke = () => {
    revoked = true;
    for (const controller of controllers) controller.abort();
  };
  return {
    socketPath, localGrant, snapshotUsage: () => ({ ...usage }), revoke,
    close() {
      closing ??= (async () => {
        revoke();
        await new Promise<void>((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
        // 新容器段只能在旧 handler 的账本 fsync/rename 全部结束后启动。
        await Promise.allSettled([...handlers]);
        if (!namedPipe) await rm(socketPath, { force: true });
      })();
      return closing;
    },
  };
}
