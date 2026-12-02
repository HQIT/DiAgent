/** 以独占文件约束任务根的进程所有权；存活状态不确定时拒绝接管。 */
import { lstat, mkdir, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPath, isObject } from './inputs.js';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** 实例持有打开句柄，以文件身份防止关闭时删除其他实例的锁。 */
export class TaskRootLock {
  #handle?: FileHandle;
  #acquiring?: Promise<void>;
  #startedAt?: string;
  constructor(private readonly root: string) {}

  /** 活跃 PID、无效锁或接管竞争均拒绝；仅 ESRCH 允许清理旧锁。 */
  acquire(): Promise<void> {
    if (this.#handle) return Promise.resolve();
    this.#acquiring ??= this.#acquire().finally(() => { this.#acquiring = undefined; });
    return this.#acquiring;
  }

  async #ownerIsDead(path: string): Promise<boolean> {
    const owner: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isObject(owner) || !Number.isSafeInteger(owner.pid) || (owner.pid as number) < 1) throw new Error('Invalid control plane root lock');
    const pid = owner.pid as number;
    try { process.kill(pid, 0); }
    catch (error) {
      if (hasCode(error, 'ESRCH')) return true;
      if (!hasCode(error, 'EPERM')) throw error;
    }
    throw new Error('Another control plane instance holds this task root (pid ' + pid + ')');
  }

  async #acquire(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, '.controller.lock');
    let handle: FileHandle;
    try { handle = await open(path, 'wx', 0o600); }
    catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      const stale = await lstat(path, { bigint: true });
      await this.#ownerIsDead(path);
      let recovery: FileHandle;
      try { recovery = await open(path + '.recovery', 'wx', 0o600); }
      catch (error) {
        if (hasCode(error, 'EEXIST')) throw new Error('Task root lock recovery is in progress or interrupted; verify the previous controller has stopped before removing .controller.lock.recovery');
        throw error;
      }
      try {
        await recovery.writeFile(JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }));
        // 接管者串行复核与删除，不能把刚获锁的另一个实例当作旧锁删除。
        const current = await lstat(path, { bigint: true });
        if (current.ino !== stale.ino || current.dev !== stale.dev) throw new Error('Task root lock changed during recovery');
        await this.#ownerIsDead(path);
        await rm(path);
        // 只重试一次；独占创建失败后不能再次删除竞争者的锁。
        handle = await open(path, 'wx', 0o600);
      } finally { await recovery.close(); await rm(path + '.recovery'); }
    }
    const startedAt = new Date().toISOString();
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, started_at: startedAt })); }
    catch (error) { await handle.close(); await rm(path, { force: true }); throw error; }
    this.#handle = handle;
    this.#startedAt = startedAt;
  }

  /** 只释放本实例仍持有的 inode，重复关闭安全。 */
  async release(): Promise<void> {
    await this.#acquiring?.catch(() => undefined);
    const handle = this.#handle;
    if (!handle) return;
    this.#handle = undefined;
    try {
      const path = join(this.root, '.controller.lock');
      const actual = await lstat(path, { bigint: true });
      const held = await handle.stat({ bigint: true });
      if (!actual.isFile() || actual.ino !== held.ino || actual.dev !== held.dev) return;
      const owner: unknown = JSON.parse(await readFile(path, 'utf8'));
      if (isObject(owner) && owner.pid === process.pid && owner.started_at === this.#startedAt) await rm(path);
    } catch (error) { if (!isMissingPath(error)) throw error; }
    finally { await handle.close(); }
  }
}
