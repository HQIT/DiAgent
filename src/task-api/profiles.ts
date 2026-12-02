/** 从部署目录装配独立任务使用的模型网关、MCP 和 Skills。 */
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isStreamableHttpTransport, taskWorkspaceTools } from '../task/config.js';
import type { TraceLevel } from '../task/trace.js';
import type { TaskOverrides } from './inputs.js';
import { isMissingPath, isObject, isPathSegment, TaskApiError } from './inputs.js';
import { randomUUID } from 'node:crypto';
import { validateTaskImage, validateTaskResources } from './docker.js';
import { isGatewayUrl, modelAliasPattern, parseModelOverride, type ModelPool, type ResolvedUpstreamModel } from './models.js';
import { parseHostToolPolicies, type HostToolPolicy } from './host-tools.js';

export interface ProfileResources {
  memory?: string;
  cpus?: number;
  pids_limit?: number;
  timeout_ms?: number;
}

interface ProfileControl {
  allow_pause_on_limit?: boolean;
  host_tools?: HostToolPolicy[];
  max_trace_level?: TraceLevel;
  default_trace_level?: TraceLevel;
  allow_trace_stream_tokens?: boolean;
  default_trace_stream_tokens?: boolean;
  max_recursion_limit?: number;
  max_tool_rounds?: number;
  image?: string;
  default_model?: string;
  allowed_models?: string[];
  allow_model_override?: boolean;
  resources?: ProfileResources;
}

export interface LoadedTaskProfile {
  modelSource: { kind: 'pool' | 'inline'; alias: string } | { kind: 'override' };
  pauseOnLimit: boolean;
  hostTools: HostToolPolicy[];
  taskConfig: { task: Record<string, unknown>; models: { default_model: string; models: Record<string, Record<string, unknown>> } };
  upstreamModel?: ResolvedUpstreamModel;
  image?: string;
  resources?: ProfileResources;
  hasMcpServers: boolean;
  usesBroker: boolean;
  traceLevel: TraceLevel;
  traceStreamTokens: boolean;
}

async function readControl(profile: string): Promise<ProfileControl> {
  try {
    await lstat(join(profile, 'control.json'));
    throw new TaskApiError(500, 'Private control.json must be outside the mounted profile');
  } catch (error) {
    if (!isMissingPath(error)) throw error;
  }
  let raw: unknown;
  try {
    const path = profile + '.control.json';
    if (!(await lstat(path)).isFile()) throw new TaskApiError(500, 'Invalid private profile policy');
    raw = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (isMissingPath(error)) return {};
    throw new TaskApiError(500, 'Cannot read private profile policy');
  }
  const fail = () => { throw new TaskApiError(500, 'Invalid private profile policy'); };
  if (!isObject(raw) || Object.keys(raw).some(key => !['allow_pause_on_limit', 'host_tools', 'image', 'default_model', 'allowed_models', 'allow_model_override', 'resources', 'max_trace_level', 'default_trace_level', 'allow_trace_stream_tokens', 'default_trace_stream_tokens', 'max_recursion_limit', 'max_tool_rounds'].includes(key))) return fail();
  if (raw.allow_pause_on_limit !== undefined && typeof raw.allow_pause_on_limit !== 'boolean') return fail();
  raw.host_tools = parseHostToolPolicies(raw.host_tools);
  if (raw.image !== undefined) validateTaskImage(raw.image);
  if (raw.default_model !== undefined && (typeof raw.default_model !== 'string' || !modelAliasPattern.test(raw.default_model))) return fail();
  if (raw.allowed_models !== undefined && (!Array.isArray(raw.allowed_models)
      || raw.allowed_models.some(alias => typeof alias !== 'string' || !modelAliasPattern.test(alias)))) return fail();
  if (raw.allow_model_override !== undefined && typeof raw.allow_model_override !== 'boolean') return fail();
  if (raw.resources !== undefined) {
    if (!isObject(raw.resources) || Object.keys(raw.resources).some(key => !['memory', 'cpus', 'pids_limit', 'timeout_ms'].includes(key))) return fail();
    const resources = raw.resources as ProfileResources;
    validateTaskResources({ memory: resources.memory, cpus: resources.cpus, pidsLimit: resources.pids_limit, timeoutMs: resources.timeout_ms });
  }
  for (const key of ['max_trace_level', 'default_trace_level'] as const) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !['off', 'standard', 'full'].includes(raw[key]))) return fail();
  }
  for (const key of ['allow_trace_stream_tokens', 'default_trace_stream_tokens'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') return fail();
  }
  for (const key of ['max_recursion_limit', 'max_tool_rounds'] as const) {
    if (raw[key] !== undefined && (!Number.isSafeInteger(raw[key]) || (raw[key] as number) < 1)) return fail();
  }
  const result = raw as ProfileControl;
  if (traceRank(result.default_trace_level ?? 'standard') > traceRank(result.max_trace_level ?? 'full')) return fail();
  return result;
}

function profilePath(value: unknown): string {
  if (typeof value !== 'string') throw new TaskApiError(500, 'Invalid deployed profile asset path');
  const relative = value.replace(/^\/profile\//, '');
  if (!relative.split('/').every(isPathSegment)) {
    throw new TaskApiError(500, 'Profile assets must be under /profile');
  }
  return relative;
}

function gatewayUrl(value: unknown): boolean {
  return isGatewayUrl(value);
}

async function readMcpProfile(profile: string, relative: string): Promise<unknown> {
  let path = profile;
  for (const segment of relative.split('/')) {
    if (!(await lstat(path)).isDirectory()) throw new TaskApiError(500, 'Invalid profile MCP path');
    path = join(path, segment);
  }
  if (!(await lstat(path)).isFile()) throw new TaskApiError(500, 'Invalid profile MCP path');
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

async function mcpAssetPath(profile: string, path: unknown, network: { enabled: boolean }): Promise<string> {
  if (path === '' || path == null) return '';
  const relative = profilePath(path);
  let servers: unknown;
  try {
    servers = await readMcpProfile(profile, relative);
  } catch (error) {
    if (isMissingPath(error) || error instanceof SyntaxError) {
      throw new TaskApiError(500, 'Cannot read deployed MCP profile as JSON');
    }
    throw error;
  }
  if (!isObject(servers) || Object.values(servers).some(server => !isObject(server)
    || !isStreamableHttpTransport(server.transport) || !gatewayUrl(server.url) || server.headers != null)) {
    throw new TaskApiError(500, 'Configure Streamable HTTP MCP gateway URLs without credentials, headers or query parameters');
  }
  if (Object.keys(servers).length > 0) network.enabled = true;
  return '/profile/' + relative;
}

async function subagentAssets(profile: string, subagents: unknown, network: { enabled: boolean }): Promise<Record<string, unknown>[]> {
  if (!Array.isArray(subagents) || subagents.some(role => !isObject(role))) {
    throw new TaskApiError(500, 'Invalid deployed task profile subagents');
  }
  return Promise.all(subagents.map(async role => ({
    ...role,
    ...(role.skills_dir == null ? {} : { skills_dir: '/profile/' + profilePath(role.skills_dir) }),
    ...(role.mcp_config_path == null ? {} : { mcp_config_path: await mcpAssetPath(profile, isObject(role.tool_selection) && Array.isArray(role.tool_selection.tool_ids)
      && !role.tool_selection.tool_ids.includes('mcp') ? undefined : role.mcp_config_path, network) }),
  })));
}

/** 模型和 MCP 使用部署网关。任务可读的配置和附件只包含非机密内容。 */
export async function loadTaskProfile(profile: string, prompt: string, options: {
  modelPool?: ModelPool; model?: string | Record<string, unknown>; localGrant?: string;
  overrides?: TaskOverrides; defaultTimeoutMs?: number;
  resumeModel?: { kind: 'pool' | 'inline'; alias: string };
} = {}): Promise<LoadedTaskProfile> {
  const path = join(profile, 'agent-task.json');
  let template: unknown;
  try {
    if (!(await lstat(profile)).isDirectory() || !(await lstat(path)).isFile()) {
      throw new TaskApiError(404, 'Task profile not found');
    }
    template = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (isMissingPath(error)) throw new TaskApiError(404, 'Task profile not found');
    if (error instanceof SyntaxError) throw new TaskApiError(500, 'Invalid deployed task profile JSON');
    throw error;
  }

  const control = await readControl(profile);
  if (!isObject(template) || !isObject(template.task) || template.app !== undefined) {
    throw new TaskApiError(500, 'Expected task in the deployed task profile');
  }
  if (template.models !== undefined && (!isObject(template.models) || !isObject(template.models.models))) {
    throw new TaskApiError(500, 'Invalid inline models in deployed task profile');
  }
  const inline = isObject(template.models) && isObject(template.models.models) ? template.models : undefined;
  for (const model of Object.values(inline?.models ?? {})) {
    if (!isObject(model) || Object.hasOwn(model, 'api_key') || !gatewayUrl(model.base_url)) {
      throw new TaskApiError(500, 'Configure a model gateway URL without credentials or query parameters');
    }
  }

  const task = { ...template.task };
  const explicitTools = isObject(task.tool_selection) && Array.isArray(task.tool_selection.tool_ids) || options.overrides?.tool_ids !== undefined;
  if (Object.hasOwn(task, 'host_tools')) throw new TaskApiError(500, 'Configure host_tools in the private profile policy, not agent-task.json');
  const policies = control.host_tools ?? [];
  if (policies.length && Array.isArray(task.subagents) && task.subagents.length) throw new TaskApiError(500, 'Host tools cannot be enabled with named subagents');
  if (policies.length) {
    const selected = isObject(task.tool_selection) ? task.tool_selection.tool_ids : undefined;
    if (selected !== undefined && (!Array.isArray(selected) || selected.some(id => typeof id !== 'string'))) throw new TaskApiError(500, 'Invalid deployed tool selection');
    task.tool_selection = { tool_ids: [...new Set([...(Array.isArray(selected) ? selected : ['shell', 'read', 'read_image', 'glob', 'grep', 'write', 'edit',
      ...(Array.isArray(task.skill_names) && task.skill_names.length ? ['skill'] : []), ...(task.mcp_config_path ? ['mcp'] : [])]), ...policies.map(tool => tool.name)])] };
  }
  const trace = applyOverrides(task, control, options.overrides ?? {}, options.defaultTimeoutMs);
  const effectiveIds = isObject(task.tool_selection) && Array.isArray(task.tool_selection.tool_ids) ? task.tool_selection.tool_ids : [];
  const hostTools = policies.filter(tool => effectiveIds.includes(tool.name));
  const resolve = (alias: string, status: number): ResolvedUpstreamModel => {
    if (!options.modelPool?.has(alias)) throw new TaskApiError(status, 'Unknown model alias');
    return options.modelPool.resolve(alias);
  };
  let upstreamModel: ResolvedUpstreamModel | undefined;
  let alias: string;
  let modelSource: LoadedTaskProfile['modelSource'];
  if (isObject(options.model)) {
    if (control.allow_model_override !== true) throw new TaskApiError(403, 'Model override is not allowed by this profile');
    upstreamModel = parseModelOverride(options.model);
    alias = upstreamModel.alias;
    modelSource = { kind: 'override' };
  } else if (options.model === undefined && options.resumeModel?.kind === 'inline') {
    alias = options.resumeModel.alias;
    if (control.allowed_models && !control.allowed_models.includes(alias)) throw new TaskApiError(403, 'Model alias is not allowed by this profile');
    const model = inline && isObject(inline.models) ? inline.models[alias] : undefined;
    try { upstreamModel = { ...parseModelOverride(model), alias }; } catch { throw new TaskApiError(500, 'Invalid inline model configuration'); }
    modelSource = { kind: 'inline', alias };
  } else if (options.model === undefined && options.resumeModel?.kind === 'pool') {
    alias = options.resumeModel.alias;
    if (control.allowed_models && !control.allowed_models.includes(alias)) throw new TaskApiError(403, 'Model alias is not allowed by this profile');
    upstreamModel = resolve(alias, 400);
    modelSource = { kind: 'pool', alias };
  } else if (typeof options.model === 'string') {
    alias = options.model;
    if (control.allowed_models && !control.allowed_models.includes(alias)) throw new TaskApiError(403, 'Model alias is not allowed by this profile');
    upstreamModel = resolve(alias, 400);
    modelSource = { kind: 'pool', alias };
  } else if (control.default_model) {
    alias = control.default_model;
    upstreamModel = resolve(alias, 500);
    modelSource = { kind: 'pool', alias };
  } else if (inline) {
    if (typeof inline.default_model !== 'string' || !isObject(inline.models) || !isObject(inline.models[inline.default_model])) {
      throw new TaskApiError(500, 'Invalid inline default model');
    }
    alias = inline.default_model;
    modelSource = { kind: options.modelPool?.has(alias) ? 'pool' : 'inline', alias };
    if (options.modelPool?.has(alias)) upstreamModel = resolve(alias, 500);
    else {
      const model = inline.models[alias];
      // 旧测试部署只含网关地址；缺少模型名时保留无 broker 的兼容配置。
      if (isObject(model) && model.model !== undefined) {
        try { upstreamModel = { ...parseModelOverride(model), alias }; } catch {
          throw new TaskApiError(500, 'Invalid inline model configuration');
        }
      }
    }
  } else if (options.modelPool?.defaultModel) {
    alias = options.modelPool.defaultModel;
    upstreamModel = resolve(alias, 500);
    modelSource = { kind: 'pool', alias };
  } else throw new TaskApiError(500, 'No model configured for task profile');
  const models = upstreamModel ? { default_model: alias, models: { [alias]: {
    provider: upstreamModel.provider, model: upstreamModel.model, base_url: 'http://127.0.0.1/v1', api_key: options.localGrant ?? randomUUID(),
    ...(upstreamModel.contextWindow === undefined ? {} : { context_length: upstreamModel.contextWindow }),
    ...(upstreamModel.maxTokens === undefined ? {} : { max_tokens: upstreamModel.maxTokens }),
    ...(upstreamModel.inputModalities === undefined ? {} : { input_modalities: upstreamModel.inputModalities }),
  } } } : { default_model: alias, models: inline!.models as Record<string, Record<string, unknown>> };
  const selected = isObject(task.tool_selection) ? task.tool_selection.tool_ids : undefined;
  const roles = [task, ...(Array.isArray(task.subagents) ? task.subagents.filter(isObject) : [])];
  if (roles.some(role => isObject(role.tool_selection) && Array.isArray(role.tool_selection.tool_ids)
      && role.tool_selection.tool_ids.includes('office'))) {
    throw new TaskApiError(500, 'Built-in WASM office tools are retired; use a native LibreOffice image with skill, shell, and file tools');
  }
  const skills = profilePath(task.skills_dir ?? 'skills');
  const network = { enabled: false };
  const mcp = await mcpAssetPath(profile, Array.isArray((task.tool_selection as { tool_ids?: unknown } | undefined)?.tool_ids)
    && !(task.tool_selection as { tool_ids: string[] }).tool_ids.includes('mcp') ? undefined : task.mcp_config_path, network);
  const subagents = task.subagents == null ? undefined : await subagentAssets(profile, task.subagents, network);
  for (const role of subagents ?? []) {
    if (role.model !== undefined) role.model = alias;
  }
  if (subagents?.some(role => role.mcp_config_path)) {
    if (!Array.isArray(selected) || selected.includes('shell')) {
      throw new TaskApiError(500, 'Subagent MCP requires an explicit parent tool_selection without shell');
    }
  }

  if (hostTools.length && !upstreamModel) throw new TaskApiError(500, 'Host tools require a task model broker');
  const pauseOnLimit = options.overrides?.pause_on_limit === true;
  if (pauseOnLimit) {
    if (control.allow_pause_on_limit !== true) throw new TaskApiError(403, 'Checkpoint pause is not allowed by this profile');
    if (!explicitTools || !isObject(task.tool_selection) || !Array.isArray(task.tool_selection.tool_ids)) throw new TaskApiError(400, 'Checkpointed tasks require explicit local tool_selection');
    const local = new Set([...taskWorkspaceTools, 'skill', ...hostTools.map(tool => tool.name)]);
    if (effectiveIds.some(id => !local.has(id)) || subagents?.length || network.enabled || !upstreamModel) {
      throw new TaskApiError(400, 'Checkpointed tasks require local tools and a task model broker');
    }
  }
  return {
    ...trace, modelSource, pauseOnLimit, hostTools, upstreamModel, usesBroker: !!upstreamModel, image: control.image, resources: { ...control.resources, ...(options.overrides?.timeout_ms === undefined ? {} : { timeout_ms: options.overrides.timeout_ms }) }, hasMcpServers: network.enabled,
    taskConfig: { models, task: {
      ...task, task: prompt, workspace: '/workspace',
      ...(hostTools.length ? { host_tools: hostTools.map(({ name, description, parameters }) => ({ name, description, parameters })) } : {}),
      ...(task.model === undefined ? {} : { model: alias }),
      skills_dir: '/profile/' + skills,
      mcp_config_path: mcp,
      ...(subagents ? { subagents } : {}),
    } },
  };
}

const traceRank = (level: TraceLevel): number => ['off', 'standard', 'full'].indexOf(level);

/** 仅在部署授权内收窄任务；配置上限错误属于部署错误。 */
function applyOverrides(task: Record<string, unknown>, control: ProfileControl, request: TaskOverrides, defaultTimeoutMs?: number) {
  const denied = (field: string): never => { throw new TaskApiError(403, field + ' exceeds profile policy'); };
  if (request.tool_ids !== undefined) {
    const selected = isObject(task.tool_selection) ? task.tool_selection.tool_ids : undefined;
    if (selected !== undefined && (!Array.isArray(selected) || selected.some(id => typeof id !== 'string'))) throw new TaskApiError(500, 'Invalid deployed tool selection');
    const allowed = Array.isArray(selected) ? selected : ['shell', 'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'skill', 'mcp'];
    if (request.tool_ids.some(id => id === 'office' || !allowed.includes(id)
        || (id === 'skill' && (!Array.isArray(task.skill_names) || task.skill_names.length === 0))
        || (id === 'mcp' && !task.mcp_config_path))) denied('tool_ids');
    task.tool_selection = { tool_ids: [...request.tool_ids] };
  }
  for (const key of ['recursion_limit', 'max_tool_rounds'] as const) {
    const configured = task[key];
    if (configured !== undefined && (!Number.isSafeInteger(configured) || (configured as number) < 1)) throw new TaskApiError(500, 'Invalid deployed ' + key);
    const policy = key === 'recursion_limit' ? control.max_recursion_limit : control.max_tool_rounds;
    const cap = Math.min(policy ?? Infinity, (configured as number | undefined) ?? (key === 'recursion_limit' ? 100 : Infinity));
    if (request[key] !== undefined) {
      if (request[key]! > cap) denied(key);
      task[key] = request[key];
    } else if (cap !== Infinity && (configured !== undefined || policy !== undefined)) task[key] = cap;
  }
  const timeoutCap = control.resources?.timeout_ms ?? defaultTimeoutMs ?? 1_800_000;
  if (request.timeout_ms !== undefined && request.timeout_ms > timeoutCap) denied('timeout_ms');
  const traceLevel = request.trace_level ?? control.default_trace_level ?? 'standard';
  if (traceRank(traceLevel) > traceRank(control.max_trace_level ?? 'full')) denied('trace_level');
  let traceStreamTokens = request.trace_stream_tokens ?? control.default_trace_stream_tokens ?? false;
  if (traceLevel === 'off') {
    if (request.trace_stream_tokens === true) throw new TaskApiError(400, 'Token trace requires an enabled trace level');
    traceStreamTokens = false;
  }
  if (traceStreamTokens && control.allow_trace_stream_tokens === false) denied('trace_stream_tokens');
  return { traceLevel, traceStreamTokens };
}
