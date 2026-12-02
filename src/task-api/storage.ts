/** 只读扫描可信任务根中的 UUID 目录，供列表与离线保留策略共用。 */
import { lstat, opendir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPath, isObject, taskStatuses } from './inputs.js';
import type { TaskRecord } from './jobs.js';

export const taskIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export interface TaskState { record: TaskRecord; cleanupPending?: boolean; stopPending?: boolean; }

/** 损坏记录仅输出无内容的告警，不泄露任务提示或凭据。 */
export async function* taskStates(root: string): AsyncGenerator<TaskState | undefined> {
  let directory;
  try { directory = await opendir(root); } catch (error) { if (isMissingPath(error)) return; throw error; }
  for await (const entry of directory) {
    if (!entry.isDirectory() || !taskIdPattern.test(entry.name)) continue;
    try {
      const path = join(root, entry.name, 'state.json');
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error('Invalid task state file');
      const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (!isObject(raw) || !isObject(raw.record)) throw new Error('Invalid task state');
      const record = raw.record;
      if (record.id !== entry.name
          || !taskStatuses.some(status => status === record.status) || typeof record.profile !== 'string'
          || typeof record.created_at !== 'string' || !Number.isFinite(Date.parse(record.created_at))
          || (raw.cleanupPending !== undefined && typeof raw.cleanupPending !== 'boolean')
          || (raw.stopPending !== undefined && typeof raw.stopPending !== 'boolean')) throw new Error('Invalid task state');
      yield raw as unknown as TaskState;
    } catch (error) {
      if (!isMissingPath(error)) process.stderr.write(JSON.stringify({ level: 'warn', event: 'task_state_corrupt', task_id: entry.name }) + '\n');
      yield undefined;
    }
  }
}
