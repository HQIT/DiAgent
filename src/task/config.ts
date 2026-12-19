/** 将一次性任务文件和部署环境转换为 DSH 执行配置，保留 DiOS 的输入兼容性。 */
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { parse } from 'yaml';
import type { HostToolDescriptor } from '../dsh/plugins/host-tools.js';

type ConfigObject = Record<string, unknown>;
/** DSH 文件工具使用本地工作区，并受任务的路径限制。 */
export const taskMutatingFileTools = ['write', 'edit'];
/** 原生文件工具共享路径守卫，读取工具可以访问额外的只读目录。 */
export const taskFileTools = ['read', 'read_image', 'glob', 'grep', ...taskMutatingFileTools];
/** 只能在已隔离模型凭据的任务中显式启用的工作区工具。 */
export const taskWorkspaceTools = ['shell', ...taskFileTools];

/** 识别任务入口和容器使用的 Streamable HTTP 连接类型。 */
export function isStreamableHttpTransport(value: unknown): boolean {
  return value === 'streamable_http' || value === 'streamable-http' || value === 'http';
}

/** 任务内委托的角色定义。子 Agent 使用任务的模型路由。 */
interface TaskSubagent {
  name: string;
  description: string;
  prompt: string;
  toolIds: string[];
  skillNames: string[];
  skillsDir?: string;
  mcpConfigPath?: string;
}

/** 已校验的任务配置。路径按各字段的约定解析，事件工具开关由部署环境决定。 */
export interface TaskConfig {
  prompt: string;
  systemPrompt: string;
  workspace: string;
  protocolDir?: string;
  outputDir: string;
  resultFile: string;
  logFile: string;
  stepLimit: number;
  onStepLimit?: 'fail' | 'pause';
  compaction?: { auto?: boolean; thresholdRatio?: number; headroomTokens?: number };
  loopGuard?: { enabled?: boolean; warnThreshold?: number; blockThreshold?: number; maxConsecutiveDenies?: number };
  shellGuard?: { enabled?: boolean };
  maxToolRounds?: number;
  maxParallelToolCalls?: number;
  temperature?: number;
  skillsDir: string;
  skillNames: string[];
  toolIds?: string[];
  hostTools?: HostToolDescriptor[];
  extraSkillRoots?: string[];
  readOnlyPaths?: string[];
  appendOutputDirHint?: boolean;
  subagents: TaskSubagent[];
  mcpToolNames: string[];
  /** Only the managed launcher supplies the Worker channel. */
  workerMcp?: { socket: string; session: string };
  mcpConfigPath?: string;
  isDiosEventPublishingEnabled: boolean;
  /** 宿主受管模型通道；socket 与 refresh 均未设置时直接使用 model.baseURL。 */
  managedModelSocket?: string;
  managedModelRefresh?: string;
  model: {
    name: string;
    baseURL: string;
    apiKey: string;
    contextWindow?: number;
    maxTokens?: number;
    inputModalities?: string[];
  };
}

/** 标识任务无法启动的输入错误，由命令入口映射为退出码 2。 */
export class TaskConfigError extends Error {}

/** 宿主工具只能来自受管入口，模型任务文件不能自行开放外部服务权限。 */
function parseHostTools(
  value: unknown, env: NodeJS.ProcessEnv, model: TaskConfig['model'],
  managedModel: boolean, modelSocket: string | undefined,
): HostToolDescriptor[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > 32) throw new TaskConfigError('task.host_tools must be a bounded array');
  if (value.length === 0) return undefined;
  if (env.DIAGENT_TASK_HOST_TOOL_BRIDGE !== 'true' || !managedModel) {
    throw new TaskConfigError('Business tools require the managed host tool bridge');
  }
  // 只有 HTTP 上游需要在此校验；Unix socket 由 DiAgent 的本地转发提供受管端点。
  if (!modelSocket) {
    const endpoint = new URL(model.baseURL);
    if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password) {
      throw new TaskConfigError('Business tools require the managed host tool bridge');
    }
  }
  const reserved = new Set(['skill', 'mcp', 'publish_event', 'office', ...taskWorkspaceTools,
    'office_convert', 'office_render', 'office_recalculate', 'run_code', 'wait_agent', 'send_message',
    'list_agents', 'interrupt_agent', 'spawn_agent', 'fork_agent']);
  const names = new Set<string>();
  return value.map((raw, index) => {
    const field = 'task.host_tools[' + index + ']';
    const row = object(raw, field);
    if (Object.keys(row).some(key => !['name', 'description', 'parameters'].includes(key))) {
      throw new TaskConfigError(field + ' contains unsupported fields');
    }
    const name = requiredText(row.name, field + '.name');
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || reserved.has(name) || names.has(name)) {
      throw new TaskConfigError(field + '.name must be unique and cannot shadow a native tool');
    }
    names.add(name);
    const description = requiredText(row.description, field + '.description');
    const parameters = object(row.parameters, field + '.parameters');
    if (description.length > 4096 || parameters.type !== 'object' || JSON.stringify(parameters).length > 65536) {
      throw new TaskConfigError(field + ' exceeds the supported tool schema limits');
    }
    return { name, description, parameters };
  });
}

/** 解析 task 与 service 共用的 OpenAI 兼容模型配置。 */
export function parseModelConfig(
  models: unknown, modelKey: string, fallbackApiKey?: unknown,
): TaskConfig['model'] {
  const model = object(object(models, 'models.models')[modelKey], 'model ' + modelKey);
  const provider = requiredText(model.provider, 'model.provider').toLowerCase();
  if (provider !== 'openai' && provider !== 'vllm') {
    throw new TaskConfigError('Unsupported model provider for the DSH runner: ' + provider);
  }
  const baseURL = requiredText(model.base_url, 'model.base_url');
  if (!URL.canParse(baseURL) || !['http:', 'https:'].includes(new URL(baseURL).protocol)) {
    throw new TaskConfigError('model.base_url must be an HTTP(S) URL');
  }
  const inputModalities = model.input_modalities == null ? undefined
    : stringList(model.input_modalities, 'model.input_modalities');
  if (inputModalities && (!inputModalities.includes('text') || inputModalities.some(value => value !== 'text' && value !== 'image'))) {
    throw new TaskConfigError('model.input_modalities must include text and may include image');
  }
  return {
    name: requiredText(model.model, 'model.model'),
    baseURL,
    apiKey: text(model.api_key || fallbackApiKey, 'model.api_key', 'not-needed'),
    contextWindow: model.context_length == null ? undefined
      : positiveInteger(model.context_length, 'model.context_length'),
    ...(model.max_tokens == null ? {} : { maxTokens: positiveInteger(model.max_tokens, 'model.max_tokens') }),
    ...(inputModalities ? { inputModalities } : {}),
  };
}

function object(value: unknown, field: string): ConfigObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskConfigError(field + ' must be an object');
  }
  return value as ConfigObject;
}

function optionalObject(value: unknown, field: string): ConfigObject {
  return value == null ? {} : object(value, field);
}

function text(value: unknown, field: string, fallback = ''): string {
  if (value == null) return fallback;
  if (typeof value !== 'string') throw new TaskConfigError(field + ' must be a string');
  return value;
}

function requiredText(value: unknown, field: string): string {
  const result = text(value, field);
  if (!result.trim()) throw new TaskConfigError(field + ' is required');
  return result;
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new TaskConfigError(field + ' must be a positive integer');
  }
  return value;
}

function parseCompaction(value: unknown): TaskConfig['compaction'] {
  if (value === undefined) return undefined;
  const row = object(value, 'task.compaction');
  const { auto, threshold_ratio: thresholdRatio, headroom_tokens: headroomTokens } = row;
  if (Object.keys(row).some(key => !['auto', 'threshold_ratio', 'headroom_tokens'].includes(key))) {
    throw new TaskConfigError('task.compaction contains unsupported fields');
  }
  if (auto !== undefined && typeof auto !== 'boolean') {
    throw new TaskConfigError('task.compaction.auto must be a boolean');
  }
  if (thresholdRatio !== undefined && (typeof thresholdRatio !== 'number'
      || !Number.isFinite(thresholdRatio) || thresholdRatio < 0.1 || thresholdRatio > 0.98)) {
    throw new TaskConfigError('task.compaction.threshold_ratio must be between 0.1 and 0.98');
  }
  if (headroomTokens !== undefined && (typeof headroomTokens !== 'number'
      || !Number.isSafeInteger(headroomTokens) || headroomTokens < 0)) {
    throw new TaskConfigError('task.compaction.headroom_tokens must be a nonnegative safe integer');
  }
  return { auto, thresholdRatio, headroomTokens };
}

function parseLoopGuard(value: unknown): TaskConfig['loopGuard'] {
  if (value === undefined) return undefined;
  const row = object(value, 'task.loop_guard');
  const { enabled, warn_threshold: warnThreshold, block_threshold: blockThreshold,
    max_consecutive_denies: maxConsecutiveDenies } = row;
  if (Object.keys(row).some(key => !['enabled', 'warn_threshold', 'block_threshold', 'max_consecutive_denies'].includes(key))) {
    throw new TaskConfigError('task.loop_guard contains unsupported fields');
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new TaskConfigError('task.loop_guard.enabled must be a boolean');
  }
  if (warnThreshold !== undefined && (typeof warnThreshold !== 'number'
      || !Number.isSafeInteger(warnThreshold) || warnThreshold < 2 || warnThreshold > 127)) {
    throw new TaskConfigError('task.loop_guard.warn_threshold must be an integer between 2 and 127');
  }
  if (blockThreshold !== undefined && (typeof blockThreshold !== 'number'
      || !Number.isSafeInteger(blockThreshold) || blockThreshold < 3 || blockThreshold > 128)) {
    throw new TaskConfigError('task.loop_guard.block_threshold must be an integer between 3 and 128');
  }
  if ((warnThreshold ?? 3) >= (blockThreshold ?? 5)) {
    throw new TaskConfigError('task.loop_guard.warn_threshold must be less than block_threshold');
  }
  if (maxConsecutiveDenies !== undefined && (typeof maxConsecutiveDenies !== 'number'
      || !Number.isSafeInteger(maxConsecutiveDenies) || maxConsecutiveDenies < 1 || maxConsecutiveDenies > 128)) {
    throw new TaskConfigError('task.loop_guard.max_consecutive_denies must be an integer between 1 and 128');
  }
  return { enabled, warnThreshold, blockThreshold, maxConsecutiveDenies };
}

function parseShellGuard(value: unknown): TaskConfig['shellGuard'] {
  if (value === undefined) return undefined;
  const row = object(value, 'task.shell_guard');
  if (Object.keys(row).some(key => key !== 'enabled') || (row.enabled !== undefined && typeof row.enabled !== 'boolean')) {
    throw new TaskConfigError('task.shell_guard only accepts a boolean enabled field');
  }
  return { enabled: row.enabled as boolean | undefined };
}

function stringList(value: unknown, field: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new TaskConfigError(field + ' must be a list of strings');
  }
  return value;
}

function parseSubagents(
  value: unknown, modelKey: string, modelName: string, env: NodeJS.ProcessEnv, managedModel: boolean,
): TaskSubagent[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new TaskConfigError('task.subagents must be a list of objects');
  const names = new Set<string>();
  return value.map((item, index) => {
    const field = `task.subagents[${index}]`;
    const role = object(item, field);
    const name = requiredText(role.name, field + '.name').trim();
    if (!/^[a-z][a-z0-9_-]{0,47}$/.test(name) || names.has(name)) {
      throw new TaskConfigError(field + '.name must be a unique tool-safe identifier');
    }
    names.add(name);
    const model = text(role.model, field + '.model');
    if (model && model !== modelKey && model !== modelName) {
      throw new TaskConfigError(field + '.model must use the task model');
    }
    if (role.task) {
      throw new TaskConfigError(field + ' cannot yet override the delegated task prompt');
    }
    if (role.tools != null) {
      throw new TaskConfigError(field + '.tools is a legacy tool list; use tool_selection.tool_ids for DSH file tools');
    }
    const selection = object(role.tool_selection, field + '.tool_selection');
    if (!Array.isArray(selection.tool_ids) || selection.tool_config != null) {
      throw new TaskConfigError(field + '.tool_selection requires tool_ids and does not accept tool_config');
    }
    const toolIds = [...new Set(stringList(selection.tool_ids, field + '.tool_selection.tool_ids'))];
    if (toolIds.some(id => !['skill', 'mcp', ...taskFileTools].includes(id))) {
      throw new TaskConfigError(field + '.tool_selection can only select skill, mcp, or native file tools');
    }
    if (toolIds.some(id => taskFileTools.includes(id)) && !managedModel) {
      throw new TaskConfigError('Subagent file tools require the managed task model bridge');
    }
    const skillNames = [...new Set(stringList(role.skill_names, field + '.skill_names'))];
    const skillsDir = text(role.skills_dir, field + '.skills_dir') || undefined;
    if (skillNames.some(name => name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))) {
      throw new TaskConfigError(field + '.skill_names must contain valid Skill names');
    }
    if (toolIds.includes('skill') !== (skillNames.length > 0) || (skillsDir && !skillNames.length)) {
      throw new TaskConfigError(field + '.skill requires tool selection and an explicit Skill list');
    }
    const mcpConfigPath = text(role.mcp_config_path, field + '.mcp_config_path') || undefined;
    if (toolIds.includes('mcp') !== Boolean(mcpConfigPath)) {
      throw new TaskConfigError(field + '.mcp requires tool selection and an explicit connection config');
    }
    return {
      name, toolIds, skillNames, skillsDir, mcpConfigPath,
      description: requiredText(role.description, field + '.description'),
      prompt: requiredText(role.prompt ?? role.system_prompt, field + '.prompt'),
    };
  });
}

function fileName(value: unknown, field: string, fallback: string): string {
  const name = requiredText(value ?? fallback, field);
  if (isAbsolute(name) || basename(name) !== name || name === '.' || name === '..') {
    throw new TaskConfigError(field + ' must be a file name within the run directory');
  }
  return name;
}

async function readConfig(path: string): Promise<ConfigObject> {
  const format = extname(path).toLowerCase();
  try {
    const source = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '');
    return object(format === '.yaml' || format === '.yml' ? parse(source) : JSON.parse(source), 'config');
  } catch (error) {
    if (error instanceof TaskConfigError) throw error;
    throw new TaskConfigError('Cannot read or parse task configuration: ' + path);
  }
}

/**
 * 从部署环境中的 `TASK_CONFIG` 读取一次性任务。
 * @throws TaskConfigError 配置不可读、字段无效，或任务要求当前执行器尚未支持的行为。
 */
export async function loadTaskConfig(env: NodeJS.ProcessEnv): Promise<TaskConfig> {
  const configPath = resolve(requiredText(env.TASK_CONFIG, 'TASK_CONFIG'));
  const config = await readConfig(configPath);
  const task = typeof config.task === 'string' ? config : object(config.task, 'task');
  const app = optionalObject(config.app, 'app');
  const output = optionalObject(task.output, 'task.output');
  const trigger = optionalObject(task.trigger, 'task.trigger');
  const mode = env.TRIGGER_MODE ?? trigger.mode ?? 'once';
  if (mode !== 'once') throw new TaskConfigError('The DSH task runner currently supports trigger.mode=once');
  const diosEvents = env.DIAGENT_ENABLE_DIOS_EVENTS
    ?? (env.DIAGENT_TASK_PROTOCOL_DIR || env.DIAGENT_TASK_MODEL_SOCKET ? 'false' : 'true');
  if (diosEvents !== 'true' && diosEvents !== 'false') {
    throw new TaskConfigError('DIAGENT_ENABLE_DIOS_EVENTS must be true or false');
  }
  if (task.thread_id || task.middleware_config != null) {
    throw new TaskConfigError('Task checkpoints and middleware_config require the Python runner');
  }

  const workspace = resolve(text(task.workspace, 'task.workspace', 'workspace'));
  try {
    if (!(await stat(workspace)).isDirectory()) throw new Error('Not a directory');
  } catch {
    throw new TaskConfigError('Workspace is not an accessible directory: ' + workspace);
  }

  const modelsFile = text(app.LLM_MODELS_CONFIG_PATH ?? env.LLM_MODELS_CONFIG_PATH, 'LLM_MODELS_CONFIG_PATH');
  const models = config.models == null && modelsFile
    ? await readConfig(resolve(modelsFile))
    : object(config.models, 'models');
  const modelKey = requiredText(
    text(task.model, 'task.model') || app.LLM_DEFAULT_MODEL || models.default_model || env.LLM_DEFAULT_MODEL,
    'task.model or models.default_model',
  );
  const model = parseModelConfig(
    models.models, modelKey, app.LLM_OPENAI_API_KEY || env.LLM_OPENAI_API_KEY || env.OPENAI_API_KEY,
  );
  const managedModelSocket = text(env.DIAGENT_TASK_MODEL_SOCKET, 'DIAGENT_TASK_MODEL_SOCKET') || undefined;
  const managedModelRefresh = text(env.DIAGENT_TASK_MODEL_REFRESH_PATH, 'DIAGENT_TASK_MODEL_REFRESH_PATH') || undefined;
  if (managedModelSocket && (!isAbsolute(managedModelSocket) || managedModelSocket.includes('\0'))) {
    throw new TaskConfigError('DIAGENT_TASK_MODEL_SOCKET must be an absolute path');
  }
  const managedModel = Boolean(managedModelSocket || managedModelRefresh);
  const subagents = parseSubagents(task.subagents, modelKey, model.name, env, managedModel);
  const hostTools = parseHostTools(task.host_tools, env, model, managedModel, managedModelSocket);
  if (hostTools && subagents.length) throw new TaskConfigError('Host tools cannot be enabled with named subagents');

  const skillsDir = resolve(workspace, text(task.skills_dir, 'task.skills_dir', 'skills'));
  const readOnlyPaths = [...new Set(stringList(task.read_only_paths, 'task.read_only_paths').map(path => {
    if (!path.trim() || path.includes('\0')) throw new TaskConfigError('task.read_only_paths must contain nonempty paths');
    return resolve(workspace, path);
  }))];
  const skillNames = [...new Set(stringList(task.skill_names, 'task.skill_names'))];
  const extraSkillRoots = [...new Set(stringList(task.extra_skill_roots, 'task.extra_skill_roots').map(path => resolve(workspace, path)))];
  if (extraSkillRoots.length > 32 || (extraSkillRoots.length && (env.DIAGENT_TASK_CUSTOM_SKILLS !== 'true' || subagents.length))) {
    throw new TaskConfigError('Extra skill roots require the managed readonly skill snapshot');
  }
  for (const root of extraSkillRoots) {
    try {
      if (!(await stat(root)).isDirectory() || !(await stat(resolve(root, 'SKILL.md'))).isFile()) throw new Error('Not a skill');
    } catch {
      throw new TaskConfigError('Extra skill snapshot is unavailable');
    }
  }
  if (skillNames.some(name => !name || name === '.' || name === '..' || /[\\/:]/.test(name))) {
    throw new TaskConfigError('task.skill_names must contain directory names');
  }

  const selectedTools = stringList(task.tools, 'task.tools');
  let toolIds: string[] | undefined;
  if (Object.hasOwn(task, 'tool_selection')) {
    const selection = object(task.tool_selection, 'task.tool_selection');
    if (!Array.isArray(selection.tool_ids) || selection.tool_config != null) {
      throw new TaskConfigError('task.tool_selection requires tool_ids and does not accept tool_config');
    }
    toolIds = [...new Set(stringList(selection.tool_ids, 'task.tool_selection.tool_ids'))];
    if (toolIds.includes('office')) {
      throw new TaskConfigError('Built-in WASM office tools are retired; use a native LibreOffice image with skill, shell, and file tools');
    }
    if (toolIds.some(id => !['skill', 'mcp', 'publish_event', ...taskWorkspaceTools,
      ...(hostTools ?? []).map(tool => tool.name)].includes(id))) {
      throw new TaskConfigError('task.tool_selection contains an unsupported tool');
    }
    if (toolIds.some(id => taskWorkspaceTools.includes(id)) && !managedModel) {
      throw new TaskConfigError('Shell and file tools require the managed task model bridge');
    }
    if (toolIds.includes('skill') && skillNames.length === 0 && extraSkillRoots.length === 0) {
      throw new TaskConfigError('task.tool_selection skill requires task.skill_names');
    }
    if (toolIds.includes('publish_event') && diosEvents === 'false') {
      throw new TaskConfigError('task.tool_selection publish_event is disabled by deployment');
    }
  }
  if (hostTools?.some(tool => !toolIds?.includes(tool.name))) {
    throw new TaskConfigError('Host tools require an explicit matching task.tool_selection');
  }
  if (extraSkillRoots.length && !toolIds?.includes('skill')) {
    throw new TaskConfigError('Extra skill roots require an explicit skill tool grant');
  }
  const taskMcpPath = text(task.mcp_config_path, 'task.mcp_config_path');
  const defaultMcpPath = text(app.MCP_CONFIG_PATH ?? env.MCP_CONFIG_PATH, 'MCP_CONFIG_PATH');
  // 显式空工具列表或空 MCP 路径表示关闭 MCP。省略时才允许使用部署默认路径。
  const mcpConfigPath = (toolIds !== undefined && !toolIds.includes('mcp'))
    || (Array.isArray(task.tools) && selectedTools.length === 0) || task.mcp_config_path === '' ? undefined
    : taskMcpPath ? resolve(workspace, taskMcpPath)
    : defaultMcpPath ? resolve(defaultMcpPath) : undefined;
  if (toolIds?.includes('mcp') && !mcpConfigPath) {
    throw new TaskConfigError('task.tool_selection mcp requires an enabled MCP configuration');
  }

  if (subagents.some(role => role.mcpConfigPath) && (toolIds === undefined || toolIds.includes('shell'))) {
    throw new TaskConfigError('Subagent MCP requires an explicit parent tool_selection without shell');
  }

  const temperature = task.temperature;
  const onStepLimit = task.on_step_limit;
  if (onStepLimit !== undefined && onStepLimit !== 'fail' && onStepLimit !== 'pause') {
    throw new TaskConfigError('task.on_step_limit must be fail or pause');
  }
  const maxParallelToolCalls = task.max_parallel_tools == null ? undefined
    : positiveInteger(task.max_parallel_tools, 'task.max_parallel_tools');
  if (maxParallelToolCalls !== undefined && maxParallelToolCalls > 128) {
    throw new TaskConfigError('task.max_parallel_tools must be between 1 and 128');
  }
  if (task.append_output_dir_hint != null && typeof task.append_output_dir_hint !== 'boolean') {
    throw new TaskConfigError('task.append_output_dir_hint must be a boolean');
  }
  if (temperature != null && (typeof temperature !== 'number'
    || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new TaskConfigError('task.temperature must be a number between 0 and 2');
  }
  const outputDir = env.OUTPUT_DIR ? resolve(env.OUTPUT_DIR)
    : task.output_dir ? resolve(workspace, requiredText(task.output_dir, 'task.output_dir'))
    : env.DIAGENT_TASK_PROTOCOL_DIR && isAbsolute(env.DIAGENT_TASK_PROTOCOL_DIR) ? resolve(env.DIAGENT_TASK_PROTOCOL_DIR)
    : process.cwd();
  const resultFile = fileName(output.result_file, 'task.output.result_file', 'task_result.txt');
  const logFile = fileName(output.log_file, 'task.output.log_file', 'task.log');
  if (resultFile.toLowerCase() === logFile.toLowerCase()) {
    throw new TaskConfigError('Task result and log must use different files');
  }

  return {
    prompt: requiredText(task.task, 'task.task'),
    systemPrompt: text(task.system_prompt || app.AGENT_SYSTEM_PROMPT || env.AGENT_SYSTEM_PROMPT,
      'task.system_prompt', '你是用户的助理。按用户给定的任务完成工作，并清楚说明结果。'),
    workspace,
    protocolDir: env.DIAGENT_TASK_PROTOCOL_DIR && isAbsolute(env.DIAGENT_TASK_PROTOCOL_DIR)
      ? resolve(env.DIAGENT_TASK_PROTOCOL_DIR) : undefined,
    outputDir,
    resultFile,
    logFile,
    stepLimit: positiveInteger(task.recursion_limit ?? 200, 'task.recursion_limit'),
    onStepLimit,
    compaction: parseCompaction(task.compaction),
    loopGuard: parseLoopGuard(task.loop_guard),
    shellGuard: parseShellGuard(task.shell_guard),
    maxToolRounds: task.max_tool_rounds == null
      ? undefined : positiveInteger(task.max_tool_rounds, 'task.max_tool_rounds'),
    maxParallelToolCalls,
    temperature: temperature ?? undefined,
    skillsDir,
    skillNames,
    toolIds,
    hostTools,
    extraSkillRoots,
    readOnlyPaths,
    appendOutputDirHint: task.append_output_dir_hint ?? true,
    subagents,
    mcpToolNames: selectedTools,
    mcpConfigPath,
    isDiosEventPublishingEnabled: diosEvents === 'true' && (toolIds === undefined || toolIds.includes('publish_event')),
    managedModelSocket,
    managedModelRefresh,
    model,
  };
}
