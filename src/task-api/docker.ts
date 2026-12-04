/** 在宿主机启动 DSH 一次性镜像，并通过固定容器名恢复查询。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { posix, win32 } from 'node:path';
import { isPathSegment, TaskApiError } from './inputs.js';

/** 控制器目录与 daemon 挂载源的对应关系；每类目录只选择 bind 或命名卷。 */
export interface TaskMountMapping {
  containerRoot?: string;
  hostRoot?: string;
  jobsVolume?: string;
  containerProfilesDir?: string;
  hostProfilesDir?: string;
  profilesVolume?: string;
}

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

function mountRelativePath(containerRoot: string, source: string): string[] {
  const paths = /\\|^[A-Za-z]:/.test(containerRoot) ? win32 : posix;
  const relative = paths.relative(paths.resolve(containerRoot), paths.resolve(source));
  if (!relative || paths.isAbsolute(relative) || relative.startsWith('..')
      || source.split(/[\\/]/).includes('..')) throw new TaskApiError(500, 'Invalid task mount path: expected a child of the container root');
  const segments = relative.split(paths.sep);
  if (segments.some(segment => !isPathSegment(segment) || /[,\\]/.test(segment))) throw new TaskApiError(500, 'Invalid task mount path segment');
  return segments;
}

function mappedMount(source: string, target: string, readOnly: boolean, containerRoot?: string, hostRoot?: string, volume?: string): string {
  if (hostRoot !== undefined || volume !== undefined) {
    if (containerRoot === undefined) throw new TaskApiError(500, 'Missing container mount root');
    const segments = mountRelativePath(containerRoot, source);
    if (volume !== undefined) {
      return ['type=volume', 'source=' + volume, 'volume-subpath=' + segments.join('/'), 'target=' + target,
        ...(readOnly ? ['readonly'] : [])].join(',');
    }
    if (hostRoot !== undefined) source = /\\|^[A-Za-z]:[\\/]/.test(hostRoot) ? win32.join(hostRoot, ...segments) : posix.join(hostRoot, ...segments);
  }
  return mount(source, target, readOnly);
}

function validateMountMapping(mapping: TaskMountMapping): void {
  for (const [root, host, volume, rootEnv, hostEnv, volumeEnv] of [
    [mapping.containerRoot, mapping.hostRoot, mapping.jobsVolume, 'DIAGENT_TASK_API_ROOT', 'DIAGENT_TASK_HOST_ROOT', 'DIAGENT_TASK_JOBS_VOLUME'],
    [mapping.containerProfilesDir, mapping.hostProfilesDir, mapping.profilesVolume, 'DIAGENT_TASK_PROFILES_DIR', 'DIAGENT_TASK_HOST_PROFILES_DIR', 'DIAGENT_TASK_PROFILES_VOLUME'],
  ]) {
    if (host !== undefined && volume !== undefined) throw new TaskApiError(500, `${hostEnv} conflicts with ${volumeEnv}`);
    if (host === undefined && volume === undefined) continue;
    if (!root || !(/\\|^[A-Za-z]:/.test(root) ? win32 : posix).isAbsolute(root) || /\p{Cc}/u.test(root)) {
      throw new TaskApiError(500, `${rootEnv} must be an absolute container path for mount mapping`);
    }
    if (volume !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(volume)) {
      throw new TaskApiError(500, `Invalid ${volumeEnv}`);
    }
    if (host !== undefined && (!host.trim() || host.startsWith('-') || /\p{Cc}/u.test(host)
        || host.split(/[\\/]/).includes('..') || !(/\\|^[A-Za-z]:/.test(host) ? win32 : posix).isAbsolute(host))) {
      throw new TaskApiError(500, `Invalid ${hostEnv}: expected an absolute host path without traversal`);
    }
  }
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
export function buildDockerRunArgs(image: string, network: string | undefined, defaults: TaskResourceLimits, task: TaskLaunch, mapping: TaskMountMapping = {}): string[] {
  validateMountMapping(mapping);
  if (task.resumeSession !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.resumeSession)) throw new TaskApiError(500, 'Invalid task resume session');
  validateTaskImage(image);
  if (task.image !== undefined) validateTaskImage(task.image);
  validateTaskResources(defaults);
  if (task.resources) validateTaskResources(task.resources);
  const resources = { ...defaults, ...task.resources };
  if (task.networkEnabled && !network) throw new TaskApiError(500, 'MCP tasks require DIAGENT_TASK_DOCKER_NETWORK');
  return ['run', '--detach', '--pull=never', '--name', containerName(task.id),
    '--mount', mappedMount(task.workspace, '/workspace', false, mapping.containerRoot, mapping.hostRoot, mapping.jobsVolume),
    '--mount', mappedMount(task.profile, '/profile', true, mapping.containerProfilesDir, mapping.hostProfilesDir, mapping.profilesVolume),
    '--mount', mappedMount(task.config, '/run/diagent/task.json', true, mapping.containerRoot, mapping.hostRoot, mapping.jobsVolume),
    '--mount', mappedMount(task.protocolDir, '/run/diagent/protocol', false, mapping.containerRoot, mapping.hostRoot, mapping.jobsVolume),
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
export function createTaskDocker(image: string, network?: string, defaults: TaskResourceLimits = {}, mapping: TaskMountMapping = {}): TaskDocker {
  validateTaskImage(image);
  validateTaskResources(defaults);
  validateMountMapping(mapping);
  return {
    image,
    async inspectImageId(reference) {
      validateTaskImage(reference);
      const id = (await docker(['inspect', '--type', 'image', '--format', '{{.Id}}', reference])).trim();
      if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw new TaskApiError(500, 'Invalid Docker image ID');
      return id;
    },
    async start(task) {
      await docker(buildDockerRunArgs(image, network, defaults, task, mapping));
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
