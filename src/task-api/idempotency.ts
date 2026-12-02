/** 私有提交索引只持久化请求指纹；上游模型凭据不得写入磁盘。 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, isMissingPath, isObject, TaskApiError, type TaskInput } from './inputs.js';
import type { StagedFile } from './multipart.js';

export interface SubmissionEntry { version: 1; key: string; task_id: string; fingerprint: string; created_at: string; }

/** 归一化 JSON 与上传字节共同决定请求身份；暂存路径不参与指纹。 */
export async function requestFingerprint(input: TaskInput, files: StagedFile[]): Promise<string> {
  const uploads = [];
  for (const file of files) {
    let size = file.size;
    let sha256 = file.sha256;
    if (size === undefined || sha256 === undefined) {
      const hash = createHash('sha256');
      size = 0;
      for await (const chunk of createReadStream(file.path)) { size += chunk.length; hash.update(chunk); }
      sha256 = hash.digest('hex');
    }
    uploads.push({ name: file.name, size, sha256 });
  }
  uploads.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return createHash('sha256').update(canonicalJson({ input, uploads })).digest('hex');
}

function indexPath(root: string, key: string): string {
  return join(root, '.idempotency', createHash('sha256').update(key).digest('hex') + '.json');
}

/** 索引损坏时拒绝创建，避免重复启动已有副作用任务。 */
export async function readSubmission(root: string, key: string): Promise<SubmissionEntry | undefined> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(indexPath(root, key), 'utf8')); }
  catch (error) { if (isMissingPath(error)) return undefined; throw new TaskApiError(500, 'Invalid submission index'); }
  if (!isObject(raw) || raw.version !== 1 || raw.key !== key || typeof raw.task_id !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(raw.task_id)
      || typeof raw.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(raw.fingerprint)
      || typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at))) throw new TaskApiError(500, 'Invalid submission index');
  return raw as unknown as SubmissionEntry;
}

/** 必须在提交队列内紧随任务状态保存调用，成功后才允许启动容器。 */
export async function saveSubmission(root: string, entry: SubmissionEntry): Promise<void> {
  const path = indexPath(root, entry.key);
  await mkdir(join(root, '.idempotency'), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(entry)); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}
