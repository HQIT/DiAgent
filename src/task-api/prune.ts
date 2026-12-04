/** 离线回收已停止的过期任务与失效提交索引；与控制器共用根目录锁。 */
import { lstat, opendir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isMissingPath, isObject } from './inputs.js';
import { TaskRootLock } from './root-lock.js';
import { taskIdPattern, taskStates } from './storage.js';

interface PruneOptions { maxAgeMs: number; includePaused?: boolean; dryRun?: boolean; now?: number; }
interface PruneSummary { deleted: string[]; skipped: number; idempotencyDeleted: number; }

/** 只回收有合法结束时间且无待停止/回收标志的终态；dryRun 返回预计删除清单。 */
export async function pruneTerminalTasks(root: string, options: PruneOptions): Promise<PruneSummary> {
  const now = options.now ?? Date.now();
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0 || !Number.isFinite(now)) throw new Error('Invalid retention age or time');
  root = resolve(root);
  const lock = new TaskRootLock(root);
  await lock.acquire();
  try {
    const summary: PruneSummary = { deleted: [], skipped: 0, idempotencyDeleted: 0 };
    for await (const stored of taskStates(root)) {
      const record = stored?.record;
      const finished = typeof record?.finished_at === 'string' ? Date.parse(record.finished_at) : NaN;
      if (!stored || !record || stored.cleanupPending === true || stored.stopPending === true
          || !['completed', 'failed', 'cancelled', ...(options.includePaused ? ['paused'] : [])].includes(record.status)
          || !Number.isFinite(finished) || now - finished < options.maxAgeMs) { summary.skipped++; continue; }
      if (!options.dryRun) await rm(join(root, record.id), { recursive: true, force: true });
      summary.deleted.push(record.id);
    }
    summary.deleted.sort();
    summary.idempotencyDeleted = await pruneIndexes(root, new Set(summary.deleted), options.dryRun === true);
    return summary;
  } finally { await lock.release(); }
}

async function pruneIndexes(root: string, deleted: Set<string>, dryRun: boolean): Promise<number> {
  const path = join(root, '.idempotency');
  let directory;
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error('Invalid submission index directory');
    directory = await opendir(path);
  } catch (error) { if (isMissingPath(error)) return 0; throw error; }
  let count = 0;
  for await (const entry of directory) {
    if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
    const file = join(path, entry.name);
    let raw: unknown;
    try { raw = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (!isMissingPath(error)) process.stderr.write(JSON.stringify({ level: 'warn', event: 'submission_index_corrupt' }) + '\n');
      continue;
    }
    if (!isObject(raw) || raw.version !== 1
        || typeof raw.key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(raw.key)
        || typeof raw.task_id !== 'string' || !taskIdPattern.test(raw.task_id)
        || typeof raw.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(raw.fingerprint)
        || typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at))) continue;
    let stale = deleted.has(raw.task_id);
    if (!stale) {
      try { await lstat(join(root, raw.task_id)); }
      catch (error) { if (isMissingPath(error)) stale = true; else throw error; }
    }
    if (!stale) continue;
    if (!dryRun) await rm(file);
    count++;
  }
  return count;
}

if (import.meta.main) {
  let root = process.env.DIAGENT_TASK_API_ROOT || 'diagent-jobs';
  let hours: number | undefined;
  let includePaused = false;
  let dryRun = false;
  const seen = new Set<string>();
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (seen.has(flag)) throw new Error('Duplicate retention option');
    seen.add(flag);
    if (flag === '--include-paused') includePaused = true;
    else if (flag === '--dry-run') dryRun = true;
    else if (flag === '--root' || flag === '--max-age-hours') {
      const value = args[++index];
      if (!value || !value.trim() || value.startsWith('--')) throw new Error('Missing retention option value');
      if (flag === '--root') root = value;
      else hours = Number(value);
    } else throw new Error('Unknown retention option');
  }
  if (hours === undefined || !Number.isFinite(hours) || hours < 0 || !Number.isFinite(hours * 3_600_000)) throw new Error('Expected --max-age-hours with a non-negative finite number');
  process.stdout.write(JSON.stringify(await pruneTerminalTasks(root, { maxAgeMs: hours * 3_600_000, includePaused, dryRun })) + '\n');
}
