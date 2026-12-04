/** 有界 multipart 状态机：只缓存头部、JSON 和分隔符尾部，二进制直接写入私有暂存目录。 */
import { createWriteStream, type WriteStream } from 'node:fs';
import { createHash, type Hash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { isPathSegment, parseTaskInput, TaskApiError, type TaskInput } from './inputs.js';

export interface StagedFile { name: string; path: string; size?: number; sha256?: string; }
export interface MultipartInput { input: TaskInput; files: StagedFile[]; cleanup(): Promise<void>; }
const bad = () => new TaskApiError(400, 'Invalid multipart task submission');

function boundaryOf(contentType: string): string {
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"\r\n]+)"|([^;\s]+))\s*$/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || boundary.length > 70 || !/^[0-9A-Za-z'()+_,.\/:=? -]+$/.test(boundary) || boundary.endsWith(' ')) throw bad();
  return boundary;
}

function partHeaders(buffer: Buffer): { name: string; filename?: string } {
  const headers = new Map<string, string>();
  for (const line of buffer.toString('latin1').split('\r\n')) {
    const index = line.indexOf(':');
    const key = line.slice(0, index).toLowerCase();
    if (index < 1 || headers.has(key)) throw bad();
    headers.set(key, line.slice(index + 1).trim());
  }
  const disposition = headers.get('content-disposition');
  if (!disposition || !/^form-data\s*;/i.test(disposition)) throw bad();
  const parameters = new Map<string, string>();
  let rest = disposition.replace(/^form-data/i, '');
  while (rest) {
    const match = /^\s*;\s*([a-zA-Z0-9_-]+)="([^"\r\n]*)"/.exec(rest);
    if (!match || parameters.has(match[1].toLowerCase())) throw bad();
    parameters.set(match[1].toLowerCase(), match[2]);
    rest = rest.slice(match[0].length);
  }
  const name = parameters.get('name');
  if (!name || [...parameters.keys()].some(key => !['name', 'filename'].includes(key))) throw bad();
  return { name, filename: parameters.get('filename') };
}

/** 解析后由调用者在提交成功或失败时 cleanup；解析错误自行回收所有文件句柄和目录。 */
export async function readMultipart(req: IncomingMessage, root: string, maxUploadBytes: number): Promise<MultipartInput> {
  const boundary = boundaryOf(req.headers['content-type'] ?? '');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'upload-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  const delimiter = Buffer.from('\r\n--' + boundary);
  const initial = Buffer.from('--' + boundary + '\r\n');
  let state: 'initial' | 'headers' | 'body' | 'done' = 'initial';
  let buffered: Buffer = Buffer.alloc(0);
  let bytes = 0;
  let writer: WriteStream | undefined;
  let writerDone: Promise<void> | undefined;
  let fileHash: Hash | undefined;
  let payload: Buffer[] = [];
  let payloadBytes = 0;
  let hasPayload = false;
  let isPayload = false;
  const files: StagedFile[] = [];
  const names = new Set<string>();
  const consume = async (chunk: Buffer) => {
    if (isPayload) {
      payloadBytes += chunk.length;
      if (payloadBytes > 1024 * 1024) throw new TaskApiError(413, 'Multipart payload exceeds 1 MiB');
      payload.push(chunk);
    } else if (chunk.length && writer) {
      fileHash!.update(chunk);
      files.at(-1)!.size! += chunk.length;
      await new Promise<void>((resolve, reject) => writer!.write(chunk, error => error ? reject(error) : resolve()));
    }
  };
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > maxUploadBytes) throw new TaskApiError(413, 'Task upload exceeds configured size limit');
      if (state === 'done') continue;
      buffered = Buffer.concat([buffered, chunk]);
      while (true) {
        if (state === 'initial') {
          if (buffered.length < initial.length) break;
          if (!buffered.subarray(0, initial.length).equals(initial)) throw bad();
          buffered = buffered.subarray(initial.length);
          state = 'headers';
        } else if (state === 'headers') {
          const index = buffered.indexOf('\r\n\r\n');
          if (index < 0) { if (buffered.length > 16 * 1024) throw bad(); break; }
          if (index > 16 * 1024) throw bad();
          const part = partHeaders(buffered.subarray(0, index));
          buffered = buffered.subarray(index + 4);
          isPayload = part.name === 'payload' && part.filename === undefined;
          if (isPayload) {
            if (hasPayload) throw bad();
            hasPayload = true;
          } else {
            const name = part.filename;
            if (!['file', 'files'].includes(part.name) || !name || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)
                || !isPathSegment(name) || name.toLowerCase() === 'output' || names.has(name.toLowerCase()) || files.length >= 64) throw bad();
            names.add(name.toLowerCase());
            const file = { name, path: join(directory, name), size: 0 };
            fileHash = createHash('sha256');
            files.push(file);
            writer = createWriteStream(file.path, { flags: 'wx', mode: 0o600 });
            writerDone = finished(writer);
            // 错误由写回调或 finished 传播，预先绑定避免异步打开失败形成未处理拒绝。
            void writerDone.catch(() => undefined);
          }
          state = 'body';
        } else if (state === 'body') {
          const index = buffered.indexOf(delimiter);
          if (index < 0) {
            const length = Math.max(0, buffered.length - delimiter.length - 2);
            await consume(buffered.subarray(0, length));
            buffered = Buffer.from(buffered.subarray(length));
            break;
          }
          if (buffered.length < index + delimiter.length + 2) {
            await consume(buffered.subarray(0, index));
            buffered = Buffer.from(buffered.subarray(index));
            break;
          }
          const suffix = buffered.subarray(index + delimiter.length, index + delimiter.length + 2).toString('latin1');
          if (suffix !== '--' && suffix !== '\r\n') {
            await consume(buffered.subarray(0, index + 2));
            buffered = buffered.subarray(index + 2);
            continue;
          }
          await consume(buffered.subarray(0, index));
          if (writer) { writer.end(); await writerDone; files.at(-1)!.sha256 = fileHash!.digest('hex'); writer = undefined; writerDone = undefined; }
          buffered = buffered.subarray(index + delimiter.length + 2);
          state = suffix === '--' ? 'done' : 'headers';
          if (state === 'done') { buffered = Buffer.alloc(0); break; }
        } else break;
      }
    }
    if (state !== 'done' || !hasPayload) throw bad();
    let json: unknown;
    try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(payload))); }
    catch { throw new TaskApiError(400, 'Expected a UTF-8 JSON payload'); }
    payload = [];
    const input = parseTaskInput(json);
    if (Object.keys(input.files).some(name => names.has(name.toLowerCase()))) throw new TaskApiError(400, 'Duplicate input filename');
    return { input, files, cleanup };
  } catch (error) {
    if (writer) { writer.destroy(); await writerDone?.catch(() => undefined); }
    await cleanup();
    req.resume();
    throw error;
  }
}
