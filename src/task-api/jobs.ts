/** 编排任务协议、模型授权、并发槽位与持久化回收；状态目录由单进程独占。 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateTaskResources, type ContainerState, type TaskDocker, type TaskResourceLimits } from './docker.js';
import { isMissingPath, isObject, TaskApiError, type TaskInput } from './inputs.js';
import { loadTaskProfile } from './profiles.js';
import { openTaskBroker, type TaskBroker, type TaskUsage } from './broker.js';
import type { StagedFile } from './multipart.js';
import type { ModelPool } from './models.js';

export interface TaskRecord {
  trace_level?: import('../task/trace.js').TraceLevel;
  trace_stream_tokens?: boolean;
  id: string;
  profile: string;
  status: 'starting' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  created_at: string;
  finished_at?: string;
  exit_code?: number;
  steps?: number;
  summary?: string;
  error_code?: string;
  error?: string;
  checkpoint_ref?: string;
  usage?: TaskUsage;
}
interface StoredJob { record: TaskRecord; usesBroker?: boolean; cleanupPending?: boolean; stopPending?: boolean; }
export interface TaskJobsOptions {
  modelPool?: ModelPool;
  maxConcurrency?: number;
  defaultResources?: TaskResourceLimits;
  brokerFactory?: typeof openTaskBroker;
  /** 每任务在短根目录下独占协议目录，保持 socket 与协议的挂载一致。 */
  brokerSocketDir?: string;
  enableBroker?: boolean;
}

/** 暂停结束当前容器段，允许读产物并释放槽位。 */
export function isTerminal(job: TaskRecord): boolean {
  return ['paused', 'completed', 'failed', 'cancelled'].includes(job.status);
}

/** 提交串行预留并发槽位，状态查询按任务合并。 */
export class TaskJobs {
  readonly #busy = new Map<string, Promise<TaskRecord>>();
  readonly #active = new Set<string>();
  readonly #brokers = new Map<string, TaskBroker>();
  readonly #usesBroker = new Set<string>();
  readonly #needsStop = new Set<string>();
  readonly #launching = new Set<string>();
  readonly #launchWait = new Map<string, Promise<void>>();
  readonly #launchFinished = new Map<string, () => void>();
  readonly #root: string;
  readonly #profiles: string;
  readonly maxConcurrency: number;
  #submissions: Promise<unknown> = Promise.resolve();
  #sweep?: NodeJS.Timeout;
  #sweeping = false;
  #closed = false;

  constructor(root: string, profiles: string, private readonly docker: TaskDocker, private readonly options: TaskJobsOptions = {}) {
    this.#root = resolve(root);
    this.#profiles = resolve(profiles);
    this.maxConcurrency = options.maxConcurrency ?? 8;
    if (!Number.isSafeInteger(this.maxConcurrency) || this.maxConcurrency < 1) throw new TaskApiError(500, 'Invalid task max concurrency');
    validateTaskResources(options.defaultResources ?? {});
  }

  activeCount(): number { return this.#active.size; }

  /** 返回已验证 ID 对应的产物目录。 */
  output(id: string): string { return join(this.#root, id, 'workspace', 'output'); }

  #protocolDir(id: string): string {
    return this.options.brokerSocketDir && this.#usesBroker.has(id)
      ? join(resolve(this.options.brokerSocketDir), id) : join(this.#root, id, 'control');
  }

  /** 任务覆盖与上游密钥只在当前调用内解析，不进入 state.json。 */
  submit(input: TaskInput, files: StagedFile[] = []): Promise<TaskRecord> {
    const pending = this.#submissions.then(() => this.#submit(input, files));
    this.#submissions = pending.catch(() => { /* 单次提交失败不阻塞后续提交。 */ });
    return pending;
  }

  async #submit(input: TaskInput, files: StagedFile[] = []): Promise<TaskRecord> {
    if (this.#closed) throw new TaskApiError(503, 'Task controller is closed');
    if (this.#active.size >= this.maxConcurrency) await this.#refreshActive();
    if (this.#active.size >= this.maxConcurrency) throw new TaskApiError(429, 'Task concurrency limit reached');
    const profile = join(this.#profiles, input.profile);
    const loaded = await loadTaskProfile(profile, input.prompt, { modelPool: this.options.modelPool, model: input.model, overrides: input, defaultTimeoutMs: this.options.defaultResources?.timeoutMs });
    if (loaded.usesBroker && this.options.enableBroker === false) throw new TaskApiError(500, 'Task model broker is disabled');
    const id = randomUUID();
    if (loaded.usesBroker) this.#usesBroker.add(id);
    const dir = join(this.#root, id);
    const workspace = join(dir, 'workspace');
    const config = join(dir, 'task.json');
    const protocolDir = this.#protocolDir(id);
    let persisted = false;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await mkdir(workspace);
      await mkdir(join(dir, 'control'), { mode: 0o700 });
      if (protocolDir !== join(dir, 'control')) await mkdir(protocolDir, { recursive: true, mode: 0o700 });
      if (loaded.upstreamModel) {
        const broker = await (this.options.brokerFactory ?? openTaskBroker)({ socketPath: join(protocolDir, 'model.sock'), upstream: loaded.upstreamModel });
        this.#brokers.set(id, broker);
        loaded.taskConfig.models.models[loaded.taskConfig.models.default_model].api_key = broker.localGrant;
      }
      for (const [name, content] of Object.entries(input.files)) await writeFile(join(workspace, name), content, { flag: 'wx' });
      for (const file of files) await rename(file.path, join(workspace, file.name));
      await writeFile(config, JSON.stringify(loaded.taskConfig), { mode: 0o600, flag: 'wx' });
      const record: TaskRecord = { id, profile: input.profile, status: 'starting', trace_level: loaded.traceLevel, trace_stream_tokens: loaded.traceStreamTokens, created_at: new Date().toISOString() };
      await this.#save(record);
      persisted = true;
      this.#active.add(id);
      this.#launching.add(id);
      this.#launchWait.set(id, new Promise(resolve => this.#launchFinished.set(id, resolve)));
      this.#updateSweep();
      const resources: TaskResourceLimits = { ...this.options.defaultResources };
      const limits = loaded.resources;
      if (limits?.memory !== undefined) resources.memory = limits.memory;
      if (limits?.cpus !== undefined) resources.cpus = limits.cpus;
      if (limits?.pids_limit !== undefined) resources.pidsLimit = limits.pids_limit;
      if (limits?.timeout_ms !== undefined) resources.timeoutMs = limits.timeout_ms;
      try {
        await this.docker.start({ id, workspace, profile, config, protocolDir,
          ...(loaded.usesBroker ? { modelSocket: '/run/diagent/protocol/model.sock' } : {}),
          traceLevel: loaded.traceLevel, traceStreamTokens: loaded.traceStreamTokens, image: loaded.image, networkEnabled: loaded.hasMcpServers, resources });
      } catch (error) {
        // 已开始的轮询先在启动保护下返回，随后由同一个锁接管失败回收。
        await this.#busy.get(id);
        // Docker 可能已经创建容器，daemon 恢复后继续查询，避免重复启动。
        const pending = (error instanceof TaskApiError
          ? this.#finish(record, undefined, { error: error.message })
          : this.#observe(record, 'Docker did not start the task container')).finally(() => { if (this.#busy.get(id) === pending) this.#busy.delete(id); });
        this.#busy.set(id, pending);
        this.#endLaunch(id);
        const result = await pending;
        if (error instanceof TaskApiError) throw error;
        return result;
      }
      const running = await this.#save({ ...record, status: 'running' });
      this.#endLaunch(id);
      return running;
    } catch (error) {
      this.#endLaunch(id);
      if (!persisted) {
        await this.#brokers.get(id)?.close();
        this.#brokers.delete(id);
        this.#usesBroker.delete(id);
        await rm(dir, { recursive: true, force: true });
        if (protocolDir !== join(dir, 'control')) await rm(protocolDir, { recursive: true, force: true });
      }
      throw error;
    }
  }

  #endLaunch(id: string): void {
    this.#launching.delete(id);
    this.#launchFinished.get(id)?.();
    this.#launchFinished.delete(id);
    this.#launchWait.delete(id);
  }

  /** 取消等启动完成后排队；授权立即撤销，终态先落盘再尝试停止容器。 */
  async cancel(id: string): Promise<TaskRecord> {
    await this.#launchWait.get(id);
    const previous = this.#busy.get(id);
    const pending = (async () => {
      await previous?.catch(() => undefined); // 前序查询失败不改变取消的独立语义。
      let stored: StoredJob;
      try { stored = JSON.parse(await readFile(join(this.#root, id, 'state.json'), 'utf8')); }
      catch (error) { if (isMissingPath(error)) throw new TaskApiError(404, 'Task not found'); throw error; }
      if (isTerminal(stored.record)) return stored.record;
      if (stored.usesBroker) this.#usesBroker.add(id);
      const broker = this.#brokers.get(id);
      broker?.revoke();
      const usage = broker?.snapshotUsage() ?? stored.record.usage;
      await broker?.close();
      this.#brokers.delete(id);
      const record: TaskRecord = { ...stored.record, status: 'cancelled', finished_at: new Date().toISOString(),
        error_code: 'cancelled', error: 'Task cancelled by caller', ...(usage ? { usage } : {}) };
      this.#needsStop.add(id);
      this.#active.add(id);
      await this.#save(record, true);
      this.#updateSweep();
      await this.#cleanup(record);
      return record;
    })().finally(() => { if (this.#busy.get(id) === pending) this.#busy.delete(id); });
    this.#busy.set(id, pending);
    return pending;
  }

  /** 返回已存在任务的协议目录，兼容短 socket 根目录。 */
  protocolDir(id: string): string { return this.#protocolDir(id); }

  /** 并行查询共享一次状态刷新与容器回收。 */
  get(id: string): Promise<TaskRecord> {
    let pending = this.#busy.get(id);
    if (!pending) {
      pending = this.#refresh(id).finally(() => { if (this.#busy.get(id) === pending) this.#busy.delete(id); });
      this.#busy.set(id, pending);
    }
    return pending;
  }

  async #refresh(id: string): Promise<TaskRecord> {
    let stored: StoredJob;
    try { stored = JSON.parse(await readFile(join(this.#root, id, 'state.json'), 'utf8')); } catch (error) {
      if (isMissingPath(error)) throw new TaskApiError(404, 'Task not found');
      throw error;
    }
    if (stored.usesBroker) this.#usesBroker.add(id);
    if (stored.stopPending) this.#needsStop.add(id);
    if (this.#launching.has(id)) return stored.record;
    if (!isTerminal(stored.record)) return this.#observe(stored.record, 'Task container is missing', true);
    if (stored.cleanupPending) await this.#cleanup(stored.record);
    return stored.record;
  }

  async #observe(record: TaskRecord, missingMessage: string, requireDocker = false): Promise<TaskRecord> {
    let state: ContainerState | undefined;
    try { state = await this.docker.inspect(record.id); } catch {
      if (!requireDocker) return record;
      throw new TaskApiError(503, 'Docker state is temporarily unavailable');
    }
    if (!state || ['exited', 'dead', 'created'].includes(state.status)) {
      return this.#finish(record, state, !state ? { error: missingMessage }
        : state.status === 'created' ? { error: 'Docker did not start the task container' } : {});
    }
    if (this.#usesBroker.has(record.id) && !this.#brokers.has(record.id)) {
      return this.#finish(record, state, { error_code: 'control_plane_restarted', error: 'Control plane restarted while task broker was active' });
    }
    this.#active.add(record.id);
    this.#updateSweep();
    return record.status === 'starting' ? this.#save({ ...record, status: 'running' }) : record;
  }

  async #result(id: string): Promise<Record<string, unknown>> {
    try {
      const file = join(this.#protocolDir(id), 'result.json');
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) return { status: 'failed', error_code: 'invalid_task_result' };
      const result: unknown = JSON.parse(await readFile(file, 'utf8'));
      return isObject(result) ? result : { status: 'failed', error_code: 'invalid_task_result' };
    } catch (error) {
      if (isMissingPath(error)) return {};
      if (error instanceof SyntaxError) return { status: 'failed', error_code: 'invalid_task_result' };
      throw error;
    }
  }

  async #finish(record: TaskRecord, state: ContainerState | undefined, failure: Partial<TaskRecord>): Promise<TaskRecord> {
    const result = await this.#result(record.id);
    const exitCode = state?.status === 'created' ? undefined : state?.exitCode;
    const succeeded = !failure.error && exitCode === 0;
    const status = succeeded && result.status === 'paused' ? 'paused'
      : succeeded && result.status !== 'failed' ? 'completed' : 'failed';
    const fields: Partial<TaskRecord> = {};
    if (Number.isSafeInteger(result.steps) && (result.steps as number) >= 0) fields.steps = result.steps as number;
    for (const key of ['summary', 'error_code', 'error', 'checkpoint_ref'] as const) {
      if (typeof result[key] === 'string') fields[key] = result[key].slice(0, key === 'summary' ? 4096 : 1024);
    }
    if (isObject(result.usage)) {
      const u = result.usage;
      if (['model_requests', 'prompt_tokens', 'completion_tokens', 'total_tokens']
          .every(key => Number.isSafeInteger(u[key]) && (u[key] as number) >= 0)) {
        fields.usage = { model_requests: u.model_requests as number, prompt_tokens: u.prompt_tokens as number,
          completion_tokens: u.completion_tokens as number, total_tokens: u.total_tokens as number };
      }
    }
    const broker = this.#brokers.get(record.id);
    if (broker) {
      broker.revoke();
      fields.usage = broker.snapshotUsage();
      await broker.close();
      this.#brokers.delete(record.id);
    }
    const final: TaskRecord = { ...record, ...fields, status, finished_at: new Date().toISOString(),
      ...(exitCode === undefined ? {} : { exit_code: exitCode }), ...failure };
    // 占槽依据宿主确认的容器状态，不信任 result.json 自报的错误码。
    if (failure.error_code === 'control_plane_restarted' && state) this.#needsStop.add(record.id);
    await this.#save(final, !!state);
    if (this.#needsStop.has(record.id)) this.#active.add(record.id);
    else this.#active.delete(record.id);
    this.#updateSweep();
    if (state) await this.#cleanup(final);
    return final;
  }

  async #cleanup(record: TaskRecord): Promise<void> {
    const orphan = this.#needsStop.has(record.id);
    if (orphan) {
      this.#active.add(record.id);
      this.#updateSweep();
    }
    try {
      if (orphan && this.docker.stop) {
        await this.docker.stop(record.id, 5);
        this.#needsStop.delete(record.id);
        this.#active.delete(record.id);
        this.#updateSweep();
        await this.#save(record, true);
      }
      await this.docker.remove(record.id);
    } catch {
      // 持久化 cleanupPending，在下一次查询或启动对账时重试。
      return;
    }
    if (orphan) {
      this.#needsStop.delete(record.id);
      this.#active.delete(record.id);
      this.#updateSweep();
    }
    await this.#save(record);
  }

  async #save(record: TaskRecord, cleanupPending = false): Promise<TaskRecord> {
    const dir = join(this.#root, record.id);
    const temp = join(dir, randomUUID() + '.tmp');
    await writeFile(temp, JSON.stringify({ record, cleanupPending, stopPending: this.#needsStop.has(record.id), usesBroker: this.#usesBroker.has(record.id) }), { mode: 0o600, flag: 'wx' });
    await rename(temp, join(dir, 'state.json'));
    return record;
  }

  async #refreshActive(): Promise<void> {
    await Promise.all([...this.#active].map(async id => {
      try { await this.get(id); } catch (error) {
        if (!(error instanceof TaskApiError) || error.status !== 503) throw error;
        // Docker 暂时不可用时保留槽位，不能超额启动。
      }
    }));
  }

  #updateSweep(): void {
    if (this.#closed || this.#active.size === 0) {
      clearInterval(this.#sweep);
      this.#sweep = undefined;
    } else if (!this.#sweep) {
      this.#sweep = setInterval(() => {
        if (this.#sweeping) return;
        this.#sweeping = true;
        void this.#refreshActive().catch(() => process.emitWarning('Task state sweep failed'))
          .finally(() => { this.#sweeping = false; });
      }, 2000);
      this.#sweep.unref();
    }
  }

  /** 监听 HTTP 前恢复未结束任务，并重试持久化的容器清理。 */
  async reconcile(): Promise<void> {
    let entries;
    try { entries = await readdir(this.#root, { withFileTypes: true }); } catch (error) {
      if (isMissingPath(error)) return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.name)) continue;
      try { await this.get(entry.name); } catch (error) {
        if (error instanceof TaskApiError && error.status === 404) continue;
        throw error;
      }
    }
  }

  /** 停止扫描并撤销模型授权；容器由下次启动对账处理。 */
  async close(): Promise<void> {
    this.#closed = true;
    this.#updateSweep();
    await this.#submissions;
    await Promise.all([...this.#busy.values()].map(pending => pending.catch(() => undefined)));
    await Promise.all([...this.#brokers.values()].map(broker => broker.close()));
    this.#brokers.clear();
  }
}
