/** 在宿主机启动 DSH 一次性镜像，并通过固定容器名恢复查询。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskApiError } from './inputs.js';

export interface TaskResourceLimits {
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
  timeoutMs?: number;
}

export interface TaskLaunch {
  hostToolsEnabled?: boolean;
  pauseOnLimit?: boolean;
  resumeSession?: string;
  traceLevel?: import('../task/trace.js').TraceLevel;
  traceStreamTokens?: boolean;
  id: string;
  workspace: string;
  profile: string;
  config: string;
  protocolDir: string;
  modelSocket?: string;
  image?: string;
  networkEnabled?: boolean;
  resources?: TaskResourceLimits;
}

export interface ContainerState {
  status: string;
  exitCode?: number;
}

/** 宿主机按任务 ID 操作容器。查询无法连接 Docker 时抛异常，容器不存在时返回 undefined。 */
export interface TaskDocker {
  readonly image?: string;
  inspectImageId?(image: string): Promise<string>;
  start(task: TaskLaunch): Promise<void>;
  inspect(id: string): Promise<ContainerState | undefined>;
  remove(id: string): Promise<void>;
  stop?(id: string, timeoutSeconds?: number): Promise<void>;
}

const exec = promisify(execFile);

function containerName(id: string): string {
  return 'diagent-api-' + id;
}

function mount(source: string, target: string, readOnly = false): string {
  // Docker CLI 将 --mount 解析为 CSV。整个 source 字段必须作为一个 CSV 值转义。
  return ['type=bind', '"source=' + source.replaceAll('"', '""') + '"', 'target=' + target,
    ...(readOnly ? ['readonly'] : [])].join(',');
}

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec('docker', args, { timeout: 30_000, windowsHide: true });
  return stdout;
}

function isMissingContainer(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 1
    && 'stderr' in error && typeof error.stderr === 'string'
    && /^(?:Error(?: response from daemon)?: )?No such (?:container|object):/im.test(error.stderr);
}

/** 校验部署镜像，避免镜像位置被解释为命令选项。 */
export function validateTaskImage(image: unknown): asserts image is string {
  if (typeof image !== 'string' || !image || image.startsWith('-') || /[\s\p{Cc}]/u.test(image)) {
    throw new TaskApiError(500, 'Invalid task image');
  }
}

/** 资源限制在 CLI 和私有策略两处入口共享同一校验。 */
export function validateTaskResources(resources: TaskResourceLimits): void {
  const { memory, cpus, pidsLimit, timeoutMs } = resources;
  if ((memory !== undefined && (typeof memory !== 'string' || !/^\d+(?:\.\d+)?[kmgKMG]?$/.test(memory) || parseFloat(memory) <= 0))
      || (cpus !== undefined && (!Number.isFinite(cpus) || cpus <= 0 || cpus > 128))
      || (pidsLimit !== undefined && (!Number.isSafeInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 65536))
      || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 2_147_483_647))) {
    throw new TaskApiError(500, 'Invalid task resource limits');
  }
}

/** 生成可独立验证的 Docker 参数；网络只按 MCP 配置显式开放。 */
export function buildDockerRunArgs(image: string, network: string | undefined, defaults: TaskResourceLimits, task: TaskLaunch): string[] {
  if (task.resumeSession !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.resumeSession)) throw new TaskApiError(500, 'Invalid task resume session');
  validateTaskImage(image);
  if (task.image !== undefined) validateTaskImage(task.image);
  validateTaskResources(defaults);
  if (task.resources) validateTaskResources(task.resources);
  const resources = { ...defaults, ...task.resources };
  if (task.networkEnabled && !network) throw new TaskApiError(500, 'MCP tasks require DIAGENT_TASK_DOCKER_NETWORK');
  return ['run', '--detach', '--pull=never', '--name', containerName(task.id),
    '--mount', mount(task.workspace, '/workspace'),
    '--mount', mount(task.profile, '/profile', true),
    '--mount', mount(task.config, '/run/diagent/task.json', true),
    '--mount', mount(task.protocolDir, '/run/diagent/protocol'),
    '--env', 'TASK_CONFIG=/run/diagent/task.json',
    '--env', 'OUTPUT_DIR=/workspace/output',
    '--env', 'TRIGGER_MODE=once',
    '--env', 'DIAGENT_ENABLE_DIOS_EVENTS=false',
    '--env', 'DIAGENT_TASK_PROTOCOL_DIR=/run/diagent/protocol',
    ...(task.hostToolsEnabled ? ['--env', 'DIAGENT_TASK_HOST_TOOL_BRIDGE=true'] : []),
    ...(task.pauseOnLimit ? ['--env', 'DIAGENT_TASK_PAUSE_ON_LIMIT=true'] : []),
    ...(task.resumeSession ? ['--env', 'DIAGENT_TASK_RESUME_SESSION=' + task.resumeSession] : []),
    ...(task.traceLevel === undefined ? [] : ['--env', 'DIAGENT_TASK_TRACE_LEVEL=' + task.traceLevel]),
    ...(task.traceStreamTokens === undefined ? [] : ['--env', 'DIAGENT_TASK_TRACE_STREAM_TOKENS=' + task.traceStreamTokens]),
    ...(task.modelSocket ? ['--env', 'DIAGENT_TASK_MODEL_SOCKET=' + task.modelSocket] : []),
    ...(resources.timeoutMs ? ['--env', 'DIAGENT_TASK_TIMEOUT_MS=' + resources.timeoutMs] : []),
    '--network', task.networkEnabled ? network! : 'none',
    '--security-opt', 'no-new-privileges',
    '--memory', resources.memory ?? '2g', '--cpus', String(resources.cpus ?? 2),
    '--pids-limit', String(resources.pidsLimit ?? 256), task.image ?? image];
}

/** 镜像、资源和 MCP 网络由部署策略提供，调用方不能注入 Docker 选项。 */
export function createTaskDocker(image: string, network?: string, defaults: TaskResourceLimits = {}): TaskDocker {
  validateTaskImage(image);
  validateTaskResources(defaults);
  return {
    image,
    async inspectImageId(reference) {
      validateTaskImage(reference);
      const id = (await docker(['inspect', '--type', 'image', '--format', '{{.Id}}', reference])).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new TaskApiError(500, 'Invalid Docker image ID');
      return id;
    },
    async start(task) {
      await docker(buildDockerRunArgs(image, network, defaults, task));
    },
    async inspect(id) {
      try {
        const state = JSON.parse(await docker(['inspect', '--type', 'container', '--format', '{{json .State}}', containerName(id)]));
        return { status: state.Status, exitCode: state.ExitCode };
      } catch (error) {
        if (isMissingContainer(error)) return undefined;
        throw error;
      }
    },
    async stop(id, timeoutSeconds = 5) {
      try {
        await docker(['stop', '-t', String(timeoutSeconds), containerName(id)]);
      } catch (error) {
        if (!isMissingContainer(error)) throw error;
      }
    },
    async remove(id) {
      try {
        await docker(['rm', containerName(id)]);
      } catch (error) {
        if (!isMissingContainer(error)) throw error;
      }
    },
  };
}
