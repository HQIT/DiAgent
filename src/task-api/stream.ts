/** 用字节游标尾读普通单链接 NDJSON，统一轨迹快照与可恢复 SSE。 */
import { once } from 'node:events';
import { constants, watch, type FSWatcher } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isMissingPath, isObject, TaskApiError } from './inputs.js';
import { isTerminal, type TaskJobs } from './jobs.js';

/** 游标只接受非负安全整数；同时提供两种游标时取较大值。 */
export function eventCursor(query: URLSearchParams, header?: string | string[]): number {
  const values = [...query.getAll('after_seq'), ...(header === undefined ? [] : Array.isArray(header) ? header : [header])];
  let cursor = 0;
  for (const value of values) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new TaskApiError(400, 'Invalid event cursor');
    cursor = Math.max(cursor, Number(value));
  }
  return cursor;
}

async function openLog(path: string): Promise<FileHandle | undefined> {
  try {
    if (!(await lstat(dirname(path), { bigint: true })).isDirectory()) throw new TaskApiError(500, 'Invalid task event directory');
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new TaskApiError(500, 'Invalid task event file');
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== info.ino || opened.dev !== info.dev) {
      await file.close();
      throw new TaskApiError(500, 'Task event file changed while opening');
    }
    return file;
  } catch (error) { if (isMissingPath(error)) return undefined; throw error; }
}

class NdjsonTail {
  #offset = 0;
  #remaining = '';
  #decoder = new StringDecoder('utf8');
  #identity?: string;
  constructor(private readonly path: string) {}

  async drain(consume: (line: string, event: Record<string, unknown>) => Promise<void>, signal: AbortSignal): Promise<void> {
    const file = await openLog(this.path);
    if (!file) return;
    try {
      const info = await file.stat({ bigint: true });
      const identity = info.dev + ':' + info.ino;
      if ((this.#identity !== undefined && identity !== this.#identity) || info.size < this.#offset) throw new TaskApiError(500, 'Task event file was replaced or truncated');
      if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new TaskApiError(500, 'Task event file exceeds safe cursor range');
      const size = Number(info.size);
      this.#identity = identity;
      const buffer = Buffer.alloc(64 * 1024);
      while (this.#offset < size && !signal.aborted) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - this.#offset), this.#offset);
        if (!bytesRead) break;
        this.#offset += bytesRead;
        this.#remaining += this.#decoder.write(buffer.subarray(0, bytesRead));
        let newline: number;
        while ((newline = this.#remaining.indexOf('\n')) >= 0 && !signal.aborted) {
          const line = this.#remaining.slice(0, newline).replace(/\r$/, '');
          this.#remaining = this.#remaining.slice(newline + 1);
          let event: unknown;
          try { event = JSON.parse(line); } catch { continue; /* 不完整记录只在换行后判定；非法记录不阻断其他事件。 */ }
          if (isObject(event) && Number.isSafeInteger(event.seq) && (event.seq as number) >= 0
              && typeof event.type === 'string' && /^[a-z_][a-z0-9_]*$/.test(event.type)) await consume(line, event);
        }
        // 协议写入上限为 128 MiB，超出该值的单行不可能由正常执行器产生。
        if (this.#remaining.length > 128 * 1024 * 1024) throw new TaskApiError(500, 'Task event line exceeds protocol limit');
      }
    } finally { await file.close(); }
  }
}

async function write(res: ServerResponse, text: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!res.write(text)) await once(res, 'drain', { signal });
}

/** 快照只读取打开时已追加的完整行；尚未生成文件时返回空响应。 */
export async function traceSnapshot(res: ServerResponse, path: string, after: number, id: string, download: boolean): Promise<void> {
  const probe = await openLog(path);
  await probe?.close();
  if (res.destroyed) return;
  const stop = new AbortController();
  const close = () => stop.abort();
  res.once('close', close);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
    ...(download ? { 'Content-Disposition': 'attachment; filename="trace-' + id + '.ndjson"' } : {}) });
  try {
    await new NdjsonTail(path).drain(async (line, event) => { if ((event.seq as number) > after) await write(res, line + '\n', stop.signal); }, stop.signal);
    res.end();
  } finally { res.removeListener('close', close); }
}

/** 使用目录监听唤醒并保留轮询兜底；关闭连接会取消等待和背压写入。 */
export async function streamEvents(req: IncomingMessage, res: ServerResponse, jobs: TaskJobs, id: string, path: string, after: number, keepaliveMs: number, serverSignal: AbortSignal): Promise<void> {
  const probe = await openLog(path);
  await probe?.close();
  if (res.destroyed) return;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, serverSignal]);
  const close = () => stop.abort();
  req.once('close', close);
  res.once('close', close);
  let watcher: FSWatcher | undefined;
  let wake: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const notify = () => wake?.();
  const cleanup = () => {
    watcher?.close();
    clearTimeout(timer);
    clearInterval(heartbeatTimer);
    notify();
    if (!res.writableEnded) res.end();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  try {
    try { watcher = watch(dirname(path), notify); watcher.on('error', () => { watcher?.close(); }); }
    catch { /* 目录可能尚未创建或平台不支持 watch；定时轮询继续提供进度。 */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const tail = new NdjsonTail(path);
    let lastSent = after;
    let sawFinished = false;
    heartbeatTimer = setInterval(() => {
      if (!signal.aborted && !res.writableNeedDrain && !res.destroyed) res.write(': keepalive\n\n');
    }, keepaliveMs);
    let refreshed = 0;
    const consume = async (line: string, event: Record<string, unknown>) => {
      if ((event.seq as number) <= lastSent) return;
      if (event.type === 'finished') sawFinished = true;
      await write(res, 'id: ' + event.seq + '\nevent: ' + event.type + '\ndata: ' + line + '\n\n', signal);
      lastSent = event.seq as number;
    };
    while (!signal.aborted) {
      await tail.drain(consume, signal);
      if (Date.now() - refreshed >= 500) {
        refreshed = Date.now();
        const job = await jobs.get(id);
        if (isTerminal(job)) {
          await tail.drain(consume, signal);
          if (!sawFinished) await write(res, 'event: task_end\ndata: ' + JSON.stringify({ status: job.status, error_code: job.error_code, exit_code: job.exit_code }) + '\n\n', signal);
          break;
        }
      }
      await new Promise<void>(resolve => {
        wake = resolve;
        timer = setTimeout(resolve, 200);
        if (signal.aborted) resolve();
      });
      clearTimeout(timer);
      wake = undefined;
    }
    res.end();
  } finally {
    watcher?.close();
    clearTimeout(timer);
    clearInterval(heartbeatTimer);
    signal.removeEventListener('abort', cleanup);
    req.removeListener('close', close);
    res.removeListener('close', close);
  }
}
