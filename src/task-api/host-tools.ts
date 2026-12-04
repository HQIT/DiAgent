/** 私有宿主工具策略与耐久调用账本；外部授权不进入容器协议目录。 */
import { taskWorkspaceTools } from '../task/config.js';
import { canonicalJson, isMissingPath, isObject, TaskApiError } from './inputs.js';
import { isGatewayUrl } from './models.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export interface HostToolPolicy {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  webhook_url: string;
  auth_header_name?: string;
  auth_header_env?: string;
  timeout_ms: number;
  max_calls: number;
  side_effect: 'readonly' | 'mutating';
}

/** 校验私有配置并补齐保守默认值；不解析或复制凭据。 */
export function parseHostToolPolicies(value: unknown): HostToolPolicy[] {
  if (value === undefined) return [];
  const fail = (): never => { throw new TaskApiError(500, 'Invalid private host tool policy'); };
  if (!Array.isArray(value) || value.length > 32) return fail();
  const reserved = new Set(['skill', 'mcp', 'publish_event', 'office', ...taskWorkspaceTools,
    'office_convert', 'office_render', 'office_recalculate', 'run_code', 'wait_agent', 'send_message',
    'list_agents', 'interrupt_agent', 'spawn_agent', 'fork_agent']);
  const names = new Set<string>();
  return value.map(row => {
    if (!isObject(row) || Object.keys(row).some(key => !['name', 'description', 'parameters', 'webhook_url',
      'auth_header_name', 'auth_header_env', 'timeout_ms', 'max_calls', 'side_effect'].includes(key))) return fail();
    if (typeof row.name !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(row.name) || names.has(row.name) || reserved.has(row.name)
        || typeof row.description !== 'string' || !row.description.trim() || row.description.length > 4096
        || !isObject(row.parameters) || row.parameters.type !== 'object' || JSON.stringify(row.parameters).length > 65536
        || !isGatewayUrl(row.webhook_url)) return fail();
    names.add(row.name);
    if (row.auth_header_name !== undefined && (typeof row.auth_header_name !== 'string'
        || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/.test(row.auth_header_name)
        || ['host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'cookie'].includes(row.auth_header_name.toLowerCase()))) return fail();
    if (row.auth_header_env !== undefined && (typeof row.auth_header_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.auth_header_env))) return fail();
    const timeout = row.timeout_ms === undefined ? 30_000 : row.timeout_ms;
    const maxCalls = row.max_calls === undefined ? 50 : row.max_calls;
    const sideEffect = row.side_effect === undefined ? 'mutating' : row.side_effect;
    if (!Number.isSafeInteger(timeout) || (timeout as number) < 1000 || (timeout as number) > 300_000
        || !Number.isSafeInteger(maxCalls) || (maxCalls as number) < 1 || (maxCalls as number) > 1000
        || !['readonly', 'mutating'].includes(sideEffect as string)) return fail();
    return { ...row, timeout_ms: timeout, max_calls: maxCalls, side_effect: sideEffect } as HostToolPolicy;
  });
}

export interface LedgerEntry {
  arguments_sha256?: string;
  call_id: string;
  tool: string;
  side_effect: 'readonly' | 'mutating';
  status: 'started' | 'completed';
  started_at: string;
  finished_at?: string;
  http_status?: number;
  body?: Record<string, unknown>;
}
export interface HostToolResult { status: number; body: Record<string, unknown>; }
interface HostToolCallOptions {
  taskId: string;
  policies: HostToolPolicy[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  brokerSignal?: AbortSignal;
}
const callIdPattern = /^[\w.:-]{1,128}$/;
const failure = (status: number, error_code: string, message: string, retryable = false): HostToolResult =>
  ({ status, body: { error_code, message, retryable } });
const cleanText = (value: unknown, limit = 320): string => typeof value === 'string'
  ? value.slice(0, limit).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim() : '';

function isLedgerEntry(id: string, entry: unknown): entry is LedgerEntry {
  if (!isObject(entry) || !callIdPattern.test(id) || entry.call_id !== id
      || Object.keys(entry).some(key => !['call_id', 'tool', 'side_effect', 'status', 'started_at', 'finished_at', 'http_status', 'body', 'arguments_sha256'].includes(key))
      || (entry.arguments_sha256 !== undefined && (typeof entry.arguments_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.arguments_sha256)))
      || typeof entry.tool !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(entry.tool)
      || !['readonly', 'mutating'].includes(entry.side_effect as string)
      || typeof entry.started_at !== 'string' || !Number.isFinite(Date.parse(entry.started_at))) return false;
  if (entry.status === 'started') return !['body', 'http_status', 'finished_at'].some(key => Object.hasOwn(entry, key));
  if (entry.status !== 'completed' || typeof entry.finished_at !== 'string' || !Number.isFinite(Date.parse(entry.finished_at))
      || !Number.isSafeInteger(entry.http_status) || !isObject(entry.body)) return false;
  const body = entry.body;
  if (entry.http_status === 200) return Object.keys(body).length === 1 && typeof body.result === 'string' && Buffer.byteLength(body.result) <= 64 * 1024;
  return (entry.http_status as number) >= 400 && (entry.http_status as number) <= 599
    && Object.keys(body).every(key => ['error_code', 'message', 'hint', 'retryable'].includes(key))
    && typeof body.error_code === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(body.error_code)
    && typeof body.message === 'string' && body.message.length <= 320 && cleanText(body.message) === body.message
    && typeof body.retryable === 'boolean'
    && (body.hint === undefined || typeof body.hint === 'string' && body.hint.length <= 320 && cleanText(body.hint) === body.hint);
}

/** 每任务一个实例；写入队列保护预算与原子替换，同调用在飞期间拒绝重入。 */
export class HostToolLedger {
  readonly #entries = new Map<string, LedgerEntry>();
  readonly #inFlight = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  private constructor(private readonly directory: string) {}

  /** 从宿主私有目录读取账本，拒绝链接、损坏内容和非普通文件。 */
  static async open(directory: string): Promise<HostToolLedger> {
    const ledger = new HostToolLedger(directory);
    const path = join(directory, 'host-tool-ledger.json');
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid host tool ledger file');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const actual = await handle.stat();
        if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== info.ino || actual.dev !== info.dev) throw new Error('Host tool ledger was replaced');
        const raw: unknown = JSON.parse(await handle.readFile('utf8'));
        if (!isObject(raw) || raw.version !== 1 || !isObject(raw.entries)
            || Object.keys(raw).some(key => !['version', 'entries'].includes(key))) throw new Error('Invalid host tool ledger');
        for (const [id, entry] of Object.entries(raw.entries)) {
          if (!isLedgerEntry(id, entry)) throw new Error('Invalid host tool ledger entry');
          ledger.#entries.set(id, entry);
        }
      } finally { await handle.close(); }
    } catch (error) {
      if (!isMissingPath(error)) throw error;
    }
    return ledger;
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#queue.then(operation);
    // 持久化失败后禁止继续转发，避免内存与磁盘状态不一致。
    this.#queue = pending;
    return pending;
  }

  async #persist(): Promise<void> {
    const temp = join(this.directory, 'host-tool-ledger.' + randomUUID() + '.tmp');
    try {
      const handle = await open(temp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 1, entries: Object.fromEntries(this.#entries) }));
        await handle.sync();
      } finally { await handle.close(); }
      await rename(temp, join(this.directory, 'host-tool-ledger.json'));
    } finally { await rm(temp, { force: true }); }
  }

  /** 在耐久登记 started 后单次转发；结果未知的变更调用只允许人工核实。 */
  async call(body: Record<string, unknown>, signal: AbortSignal, options: HostToolCallOptions): Promise<HostToolResult> {
    const { call_id: id, tool, arguments: args } = body;
    const policy = options.policies.find(policy => policy.name === tool);
    if (Object.keys(body).some(key => !['call_id', 'tool', 'arguments'].includes(key))
        || typeof id !== 'string' || !callIdPattern.test(id) || !policy || !isObject(args)) {
      return failure(400, 'invalid_tool_call', 'Expected an approved tool, valid call_id and object arguments');
    }
    const argsHash = createHash('sha256').update(canonicalJson(args)).digest('hex');
    let auth: string | undefined;
    const early = await this.#serialize(async () => {
      const entry = this.#entries.get(id);
      if (entry?.tool !== undefined && entry.tool !== tool) return failure(409, 'call_id_mismatch', 'call_id was already used for another tool');
      if (entry?.arguments_sha256 !== undefined && entry.arguments_sha256 !== argsHash) return failure(409, 'call_id_arguments_mismatch', 'call_id was already used with different arguments');
      if (entry?.status === 'completed') return { status: entry.http_status!, body: entry.body! };
      if (this.#inFlight.has(id)) return failure(409, 'tool_call_in_progress', 'Host tool call is already in progress');
      if (entry?.side_effect === 'mutating') return failure(409, 'tool_outcome_unknown', 'Mutating host tool call outcome is unknown after interruption');
      const count = [...this.#entries.values()].filter(row => row.tool === tool && row.call_id !== id).length;
      if (count >= policy.max_calls) return failure(429, 'host_tool_limit_exceeded', 'Host tool call limit reached');
      if (policy.auth_header_env !== undefined) {
        auth = (options.env ?? process.env)[policy.auth_header_env];
        if (!auth || !/^[\t !-~]+$/.test(auth)) return failure(500, 'host_tool_misconfigured', 'Host tool credential is unavailable');
      }
      if (signal.aborted || options.brokerSignal?.aborted) return failure(499, 'host_tool_aborted', 'Host tool request was cancelled');
      this.#entries.set(id, { call_id: id, tool: policy.name, arguments_sha256: argsHash, side_effect: policy.side_effect, status: 'started', started_at: new Date().toISOString() });
      await this.#persist();
      this.#inFlight.add(id);
      return undefined;
    });
    if (early) return early;
    const timeout = AbortSignal.timeout(policy.timeout_ms);
    const combined = AbortSignal.any([signal, timeout, ...(options.brokerSignal ? [options.brokerSignal] : [])]);
    try {
      let result: HostToolResult;
      try {
        combined.throwIfAborted();
        const response = await (options.fetchImpl ?? fetch)(policy.webhook_url, {
          method: 'POST', redirect: 'error', signal: combined,
          headers: { 'Content-Type': 'application/json', ...(auth ? { [policy.auth_header_name ?? 'Authorization']: auth } : {}) },
          body: JSON.stringify({ task_id: options.taskId, call_id: id, tool, arguments: args }),
        });
        const chunks: Uint8Array[] = [];
        let length = 0;
        if (response.body) {
          const reader = response.body.getReader();
          const abort = () => { void reader.cancel().catch(() => undefined); };
          combined.addEventListener('abort', abort, { once: true });
          try {
            while (true) {
              combined.throwIfAborted();
              const next = await reader.read();
              combined.throwIfAborted();
              if (next.done) break;
              length += next.value.byteLength;
              if (length > 256 * 1024) {
                await reader.cancel();
                return failure(502, 'host_tool_response_too_large', 'Webhook response exceeds size limit');
              }
              chunks.push(next.value);
            }
          } finally { combined.removeEventListener('abort', abort); reader.releaseLock(); }
        }
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        let validJson = true;
        try { parsed = JSON.parse(text); } catch { validJson = false; }
        if (response.status === 200) {
          result = isObject(parsed) && typeof parsed.result === 'string' && Buffer.byteLength(parsed.result) <= 64 * 1024
            ? { status: 200, body: { result: parsed.result } }
            : failure(502, 'invalid_host_tool_response', 'Webhook returned an invalid response payload');
        } else {
          const fields = isObject(parsed) ? parsed : {};
          const code = typeof fields.error_code === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(fields.error_code) ? fields.error_code : 'host_tool_http_error';
          const hint = cleanText(fields.hint) || cleanText(fields.recovery);
          result = failure(response.status >= 400 && response.status <= 599 ? response.status : 502, code,
            cleanText(fields.message) || cleanText(fields.detail) || (!validJson ? cleanText(text) : '') || 'Host tool webhook returned HTTP ' + response.status, fields.retryable === true);
          if (hint) result.body.hint = hint;
        }
      } catch {
        if (signal.aborted || options.brokerSignal?.aborted) return failure(499, 'host_tool_aborted', 'Host tool request was cancelled');
        if (timeout.aborted) return failure(504, 'host_tool_timeout', 'Host tool webhook timed out', policy.side_effect === 'readonly');
        return failure(502, 'host_tool_unreachable', 'Host tool webhook is unavailable', policy.side_effect === 'readonly');
      }
      await this.#serialize(async () => {
        const entry = this.#entries.get(id)!;
        this.#entries.set(id, { ...entry, status: 'completed', finished_at: new Date().toISOString(), http_status: result.status, body: result.body });
        await this.#persist();
      });
      return result;
    } finally { this.#inFlight.delete(id); }
  }
}
