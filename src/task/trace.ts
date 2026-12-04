/** 独立轨迹文件的事件投影、凭据遮盖和容量边界，不改变进度协议。 */
import { appendFile, writeFile } from 'node:fs/promises';
import { pluginRecordOf, type SessionEvent } from '@deepseek-ai/dsh-session';
import { taskTraceDeltaRecord } from '../dsh/plugins/task-trace-stream.js';
import { TaskConfigError } from './config.js';

export type TraceLevel = 'off' | 'standard' | 'full';
export interface TraceEventInfo { sessionId: string; isRoot: boolean; event: SessionEvent; }

/** 仅保留可能构成凭据前缀的尾部，跨片段最多延迟 key.length - 1 个字符。 */
function redactDelta(text: string, key: string): { text: string; tail: string } {
  if (!key || key === 'not-needed') return { text, tail: '' };
  const redacted = text.replaceAll(key, '[redacted]');
  let overlap = Math.min(key.length - 1, redacted.length);
  while (overlap > 0 && !redacted.endsWith(key.slice(0, overlap))) overlap--;
  return { text: redacted.slice(0, redacted.length - overlap), tail: redacted.slice(redacted.length - overlap) };
}

/** 容器默认关闭轨迹；非法值即使未提供协议目录也必须拒绝。 */
export function traceSettings(env: NodeJS.ProcessEnv): { level: TraceLevel; streamTokens: boolean } {
  const level = env.DIAGENT_TASK_TRACE_LEVEL ?? 'off';
  const tokens = env.DIAGENT_TASK_TRACE_STREAM_TOKENS ?? 'false';
  if (!['off', 'standard', 'full'].includes(level) || !['true', 'false'].includes(tokens)
      || (tokens === 'true' && level === 'off')) throw new TaskConfigError('Invalid task trace configuration');
  return { level: level as TraceLevel, streamTokens: tokens === 'true' };
}

/** 每实例拥有一份顺序写入的轨迹；容量耗尽只终止轨迹记录。 */
export class TaskTrace {
  #seq = 0;
  #bytes = 0;
  #truncated = false;
  #failed = false;
  #pending: Promise<void> = Promise.resolve();
  readonly #calls = new Map<string, { at: number; tool: string }>();
  readonly #overlap = new Map<string, { sessionId: string; isRoot: boolean; kind: string; tail: string }>();
  constructor(private readonly file: string, readonly level: TraceLevel, private readonly key: string) {}

  async open(sessionId: string, streamTokens: boolean): Promise<void> {
    try { await writeFile(this.file, ''); }
    catch { this.disable(); return; }
    await this.write(sessionId, true, 'started', { trace_level: this.level, stream_tokens: streamTokens });
  }

  /** 轨迹是旁路输出，写入失败只禁用当前轨迹并报告一次诊断。 */
  private disable(): void {
    this.#failed = true;
    this.#calls.clear();
    this.#overlap.clear();
    console.error('[error] Task trace disabled after write failure');
  }

  /** 在消息/轮次边界释放未构成完整凭据的尾部，防止跨请求误拼接。 */
  private async flush(sessionId?: string): Promise<void> {
    for (const [id, item] of this.#overlap) {
      if (sessionId !== undefined && item.sessionId !== sessionId) continue;
      this.#overlap.delete(id);
      await this.write(item.sessionId, item.isRoot, 'assistant_delta', { kind: item.kind, text: item.tail });
    }
  }

  /** 原始流按内容块隔离重叠尾部，工具参数增量也遵守同一遮盖规则。 */
  private redactStream(stream: unknown[]): unknown[] {
    if (!this.key || this.key === 'not-needed') return stream;
    const tails = new Map<string, { tail: string; append: (tail: string) => void }>();
    const visit = (chunk: unknown): unknown => {
      if (!chunk || typeof chunk !== 'object') return chunk;
      const row = { ...chunk } as Record<string, unknown>;
      if (row.type === 'chunk') row.chunk = visit(row.chunk);
      for (const [field, channel] of [['text', 'text'], ['argumentsDelta', 'args'], ['texts', 'text'], ['args', 'args']]) {
        const id = String(row.type ?? channel).replace(/-(?:chunks|delta)$/, '') + ':' + String(row.index ?? 0) + ':' + channel;
        const consume = (text: string, assign: (value: string) => void) => {
          const value = redactDelta((tails.get(id)?.tail ?? '') + text, this.key);
          assign(value.text);
          tails.set(id, { tail: value.tail, append: tail => assign(value.text + tail) });
        };
        const value = row[field];
        if (typeof value === 'string') consume(value, text => { row[field] = text; });
        else if (Array.isArray(value)) {
          const parts = [...value];
          row[field] = parts;
          parts.forEach((part, index) => {
            if (typeof part === 'string') consume(part, text => { parts[index] = text; });
          });
        }
      }
      return row;
    };
    const rows = stream.map(visit);
    for (const { append, tail } of tails.values()) append(tail);
    return rows;
  }

  /** 遮盖先于截断，避免把部分凭据留在截断边缘。 */
  private sanitize(value: unknown): unknown {
    if (typeof value === 'string') {
      const text = this.key && this.key !== 'not-needed' ? value.replaceAll(this.key, '[redacted]') : value;
      const limit = (this.level === 'full' ? 256 : 16) * 1024;
      return text.length > limit ? text.slice(0, limit).toWellFormed() + '\n...[truncated]' : text;
    }
    if (Array.isArray(value)) return value.map(item => this.sanitize(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      this.key && this.key !== 'not-needed' ? key.replaceAll(this.key, '[redacted]') : key, this.sanitize(item),
    ]));
    return value;
  }

  write(sessionId: string, isRoot: boolean, type: string, data: unknown): Promise<void> {
    if (type === 'finished' && this.#overlap.size) return this.flush().then(() => this.write(sessionId, isRoot, type, data));
    const pending = this.#pending.then(async () => {
      if (this.#truncated || this.#failed) return;
      const record = { version: 1, seq: this.#seq + 1, at: Date.now(), session_id: sessionId, is_root: isRoot, type, data };
      let line = JSON.stringify(this.sanitize(record)) + '\n';
      const cap = (this.level === 'full' ? 128 : 64) * 1024 * 1024;
      // 为唯一的截断记录保留空间，总字节数始终不超过上限。
      if (this.#bytes + Buffer.byteLength(line) > cap - 1024) {
        line = JSON.stringify(this.sanitize({ ...record, type: 'trace_truncated', data: { reason: 'size_limit' } })) + '\n';
        this.#truncated = true;
      }
      try { await appendFile(this.file, line); }
      catch { this.disable(); return; }
      this.#seq += 1;
      this.#bytes += Buffer.byteLength(line);
    });
    this.#pending = pending;
    return pending;
  }

  /** 将会话树事件映射为稳定的公共轨迹格式，调用 ID 按会话隔离。 */
  async observe({ sessionId, isRoot, event }: TraceEventInfo): Promise<void> {
    if (this.#truncated || this.#failed) return;
    const emit = (type: string, data: unknown) => this.write(sessionId, isRoot, type, data);
    const plugin = pluginRecordOf(event);
    if (plugin?.type === taskTraceDeltaRecord) {
      const delta = plugin.data;
      if (delta && typeof delta === 'object' && 'kind' in delta && 'text' in delta && (delta.kind === 'text' || delta.kind === 'reasoning') && typeof delta.text === 'string' && delta.text) {
        const id = sessionId + ':' + delta.kind;
        const value = redactDelta((this.#overlap.get(id)?.tail ?? '') + delta.text, this.key);
        if (value.tail) this.#overlap.set(id, { sessionId, isRoot, kind: delta.kind, tail: value.tail });
        else this.#overlap.delete(id);
        if (value.text) await emit('assistant_delta', { ...delta, text: value.text });
      }
      return;
    }
    if (['assistant/message', 'assistant/attempt', 'step/end', 'turn/end'].includes(event.type)) await this.flush(sessionId);
    switch (event.type) {
      case 'turn/start': return emit('turn_started', event.data);
      case 'turn/end': return emit('turn_ended', event.data);
      case 'step/start': return emit('step_started', event.data);
      case 'step/end': return emit('step_finished', event.data);
      case 'assistant/message': {
        const { turn, step, message, usage, interrupted, stream } = event.data;
        return emit('assistant_message', { turn, step,
          text: message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''),
          reasoning: message.content.flatMap(block => block.type === 'reasoning' ? [block.text] : []).join(''),
          tool_calls: message.content.flatMap(block => block.type === 'tool-call' ? [{ id: block.id, name: block.name, arguments: block.arguments }] : []),
          usage, interrupted, ...(this.level === 'full' ? { stream: this.redactStream(stream) } : {}),
        });
      }
      case 'assistant/attempt': return emit('assistant_attempt', { turn: event.data.turn, step: event.data.step,
        chunks_count: event.data.stream.length, ...(this.level === 'full' ? { stream: this.redactStream(event.data.stream) } : {}) });
      case 'tool/call': {
        const { turn, step, callId, name, arguments: args } = event.data;
        this.#calls.set(sessionId + ':' + callId, { at: Date.now(), tool: name });
        return emit('tool_call', { turn, step, call_id: callId, tool: name, arguments: args });
      }
      case 'tool/result': {
        if (event.surfaceOp && event.surfaceOp !== 'append') return;
        const { turn, step, message, error, meta } = event.data;
        const id = sessionId + ':' + message.toolCallId;
        const call = this.#calls.get(id);
        this.#calls.delete(id);
        return emit('tool_result', { turn, step, call_id: message.toolCallId, tool: call?.tool,
          success: !message.isError, duration_ms: call ? Date.now() - call.at : undefined,
          output: message.content, error, ...(this.level === 'full' ? { meta } : {}) });
      }
      case 'user/message': return emit('user_message', event.data);
      case 'system/message': if (this.level === 'full') return emit('system_message', event.data);
    }
  }
}
