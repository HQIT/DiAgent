/** 以独占文件约束任务根的进程所有权；存活状态不确定时拒绝接管。 */
import { chmod, lstat, mkdir, open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { connect, createServer, type Server } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { isMissingPath, isObject } from './inputs.js';

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** 实例持有打开句柄，以文件身份防止关闭时删除其他实例的锁。 */
export class TaskRootLock {
  #handle?: FileHandle;
  #acquiring?: Promise<void>;
  #startedAt?: string;
  #probe?: Server;
  constructor(private readonly root: string) {}

  #socketPath(name = '.controller.lock.sock'): string {
    return process.platform === 'win32'
      ? '\\\\.\\pipe\\diagent-lock-' + createHash('sha256').update(resolve(this.root).toLowerCase()).digest('hex')
      : join(resolve(this.root), name);
  }

  /** socket 跨 PID namespace 判断存活；旧格式锁保守检查 PID。 */
  acquire(): Promise<void> {
    if (this.#handle) return Promise.resolve();
    this.#acquiring ??= this.#acquire().finally(() => { this.#acquiring = undefined; });
    return this.#acquiring;
  }

  async #ownerIsDead(path: string): Promise<string | undefined> {
    const owner: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isObject(owner) || !Number.isSafeInteger(owner.pid) || (owner.pid as number) < 1) throw new Error('Invalid control plane root lock');
    const pid = owner.pid as number;
    let socket = typeof owner.socket === 'string' && owner.socket ? owner.socket : undefined;
    // 共享卷在各容器中的挂载点可能不同，探测路径必须从本地根目录解析。
    if (socket && process.platform !== 'win32') {
      const name = basename(socket);
      if (name !== '.controller.lock.sock' && !/^\.ctl-[a-f0-9]{12}\.sock$/.test(name)) throw new Error('Invalid control plane probe socket');
      socket = this.#socketPath(name);
    }
    if (!socket && process.platform !== 'win32') {
      try { if ((await lstat(this.#socketPath())).isSocket()) socket = this.#socketPath(); }
      catch (error) { if (!isMissingPath(error)) throw error; }
    }
    if (socket) {
      const dead = await new Promise<boolean>((accept, reject) => {
        const client = connect(socket);
        client.once('connect', () => { client.destroy(); accept(false); });
        client.once('error', error => {
          client.destroy();
          if (hasCode(error, 'ECONNREFUSED') || hasCode(error, 'ENOENT')) accept(true);
          else reject(error);
        });
        client.setTimeout(1000, () => { client.destroy(); reject(new Error('Task root liveness probe timed out')); });
      });
      if (dead) return socket;
      throw new Error('Another control plane instance holds this task root (pid ' + pid + ')');
    }
    try { process.kill(pid, 0); }
    catch (error) {
      if (hasCode(error, 'ESRCH')) return undefined;
      if (!hasCode(error, 'EPERM')) throw error;
    }
    throw new Error('Another control plane instance holds this task root (pid ' + pid + ')');
  }

  async #acquire(): Promise<void> {
    // 每个持有者独占路径，避免旧 server.close 自动 unlink 后继实例的探针。
    const socket = this.#socketPath('.ctl-' + randomBytes(6).toString('hex') + '.sock');
    if (process.platform !== 'win32' && Buffer.byteLength(socket) > 104) throw new Error('Task root lock socket exceeds AF_UNIX limit; use a shorter task root');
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
        const staleSocket = await this.#ownerIsDead(path);
        if (staleSocket && process.platform !== 'win32') await rm(staleSocket, { force: true });
        await rm(path);
        // 只重试一次；独占创建失败后不能再次删除竞争者的锁。
        handle = await open(path, 'wx', 0o600);
      } finally { await recovery.close(); await rm(path + '.recovery'); }
    }
    const startedAt = new Date().toISOString();
    const probe = createServer(client => client.destroy());
    try {
      await new Promise<void>((accept, reject) => { probe.once('error', reject); probe.listen(socket, accept); });
      probe.unref();
      if (process.platform !== 'win32') await chmod(socket, 0o600);
      const linux = process.platform === 'linux' ? {
        boot_id: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
        // comm 字段可能含空格或括号，后续字段从最后一个右括号开始计数。
        proc_start: await readFile('/proc/self/stat', 'utf8').then(stat => stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]),
      } : {};
      await handle.writeFile(JSON.stringify({ pid: process.pid, started_at: startedAt, hostname: hostname(), socket: process.platform === 'win32' ? socket : basename(socket), ...linux }));
    } catch (error) {
      if (probe.listening) await new Promise<void>(accept => probe.close(() => accept()));
      await handle.close(); await rm(path, { force: true }); throw error;
    }
    this.#handle = handle;
    this.#startedAt = startedAt;
    this.#probe = probe;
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
    finally {
      const probe = this.#probe;
      this.#probe = undefined;
      if (probe) await new Promise<void>((accept, reject) => probe.close(error => error ? reject(error) : accept()));
      await handle.close();
    }
  }
}
