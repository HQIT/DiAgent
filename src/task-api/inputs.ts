/** 校验外部任务输入与产物的相对路径。 */
import type { TraceLevel } from '../task/trace.js';
import { modelAliasPattern, parseModelOverride } from './models.js';
/** 可作为 HTTP 响应公开的错误。消息只包含调用方可见的详情。 */
export class TaskApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 判断 JSON 值是否可按字段读取。 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 对 JSON 对象递归按键排序，数组保留顺序，供请求与工具参数指纹共用。 */
export function canonicalJson(value: unknown): string {
  const result = JSON.stringify(value, (_key, item: unknown) => {
    if (isObject(item) && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    }
    return item;
  });
  if (result === undefined) throw new TypeError('Expected a JSON value');
  return result;
}

/** 检查单个文件名在 Linux 和 Windows 的宿主机上能否安全拼接。 */
export function isPathSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..'
    && !/[\\/:*?"<>|\p{Cc}]/u.test(value) && !/[. ]$/.test(value)
    && !/^(?:aux|con|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value);
}

/** 将路径不存在与其他必须处理的文件系统错误区分开。 */
export function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export interface TaskOverrides {
  pause_on_limit?: boolean;
  tool_ids?: string[];
  recursion_limit?: number;
  max_tool_rounds?: number;
  timeout_ms?: number;
  trace_level?: TraceLevel;
  trace_stream_tokens?: boolean;
}
export interface TaskInput extends TaskOverrides {
  profile: string;
  prompt: string;
  files: Record<string, string>;
  model?: string | Record<string, unknown>;
}

export const taskStatuses = ['starting', 'running', 'paused', 'completed', 'failed', 'cancelled'] as const;
export interface TaskListQuery { status?: typeof taskStatuses[number]; profile?: string; limit: number; }

/** 列表查询拒绝未知、重复或越界参数，避免歧义与无界响应。 */
export function parseTaskListQuery(query: URLSearchParams): TaskListQuery {
  for (const key of query.keys()) {
    if (!['status', 'profile', 'limit'].includes(key) || query.getAll(key).length !== 1) throw new TaskApiError(400, 'Invalid task list query');
  }
  const status = query.get('status');
  const profile = query.get('profile');
  const rawLimit = query.get('limit');
  if ((status !== null && !taskStatuses.some(value => value === status))
      || (profile !== null && (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) || !isPathSegment(profile)))
      || (rawLimit !== null && (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200))) throw new TaskApiError(400, 'Invalid task list query');
  return { ...(status === null ? {} : { status: status as TaskListQuery['status'] }), ...(profile === null ? {} : { profile }), limit: rawLimit === null ? 50 : Number(rawLimit) };
}

/** 提取提交参数。输入文件只写入工作区根目录，非法输入返回 HTTP 400。 */
export function parseTaskInput(data: unknown): TaskInput {
  if (!isObject(data) || Object.keys(data).some(key => !['pause_on_limit', 'profile', 'prompt', 'files', 'model', 'tool_ids', 'recursion_limit', 'max_tool_rounds', 'timeout_ms', 'trace_level', 'trace_stream_tokens'].includes(key))) {
    throw new TaskApiError(400, 'Expected profile, prompt and optional files');
  }
  const overrides: TaskOverrides = {};
  if (data.pause_on_limit !== undefined) {
    if (typeof data.pause_on_limit !== 'boolean') throw new TaskApiError(400, 'Invalid pause_on_limit');
    overrides.pause_on_limit = data.pause_on_limit;
  }
  if (data.tool_ids !== undefined) {
    if (!Array.isArray(data.tool_ids) || data.tool_ids.length > 64
        || data.tool_ids.some(id => typeof id !== 'string' || !id.trim() || id === 'office')
        || new Set(data.tool_ids).size !== data.tool_ids.length) throw new TaskApiError(400, 'Invalid tool_ids');
    overrides.tool_ids = [...data.tool_ids];
  }
  for (const key of ['recursion_limit', 'max_tool_rounds', 'timeout_ms'] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || (value as number) < (key === 'timeout_ms' ? 1000 : 1)
        || (key === 'timeout_ms' && (value as number) > 2_147_483_647)) throw new TaskApiError(400, 'Invalid ' + key);
    overrides[key] = value as number;
  }
  if (data.trace_level !== undefined) {
    if (typeof data.trace_level !== 'string' || !['off', 'standard', 'full'].includes(data.trace_level)) throw new TaskApiError(400, 'Invalid trace_level');
    overrides.trace_level = data.trace_level as TraceLevel;
  }
  if (data.trace_stream_tokens !== undefined) {
    if (typeof data.trace_stream_tokens !== 'boolean') throw new TaskApiError(400, 'Invalid trace_stream_tokens');
    overrides.trace_stream_tokens = data.trace_stream_tokens;
  }
  if (overrides.trace_level === 'off' && overrides.trace_stream_tokens) throw new TaskApiError(400, 'Token trace requires an enabled trace level');
  const { profile, prompt, files = {} } = data;
  if (data.model !== undefined) {
    if (typeof data.model === 'string') {
      if (!modelAliasPattern.test(data.model)) throw new TaskApiError(400, 'Invalid model alias');
    } else {
      parseModelOverride(data.model);
    }
  }
  if (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile) || !isPathSegment(profile)) {
    throw new TaskApiError(400, 'Invalid profile name');
  }
  if (typeof prompt !== 'string' || !prompt.trim()) throw new TaskApiError(400, 'Expected a non-empty prompt');
  if (!isObject(files)) throw new TaskApiError(400, 'Expected files to be an object');
  const names = new Set<string>();
  const entries: [string, string][] = [];
  for (const [name, content] of Object.entries(files)) {
    const folded = name.toLowerCase();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name) || !isPathSegment(name)
      || folded === 'output' || names.has(folded) || typeof content !== 'string') {
      throw new TaskApiError(400, 'Expected uniquely named UTF-8 input files at the workspace root');
    }
    names.add(folded);
    entries.push([name, content]);
  }
  return { ...overrides, profile, prompt, files: Object.fromEntries(entries), ...(data.model === undefined ? {} : { model: data.model as string | Record<string, unknown> }) };
}

export interface TaskResumeInput {
  recursion_limit?: number;
  timeout_ms?: number;
  model?: string | Record<string, unknown>;
}

/** 恢复只开放预算和新模型授权；空请求沿用非机密任务选项。 */
export function parseResumeInput(data: unknown): TaskResumeInput {
  if (data === undefined) return {};
  if (!isObject(data) || Object.keys(data).some(key => !['recursion_limit', 'timeout_ms', 'model'].includes(key))) {
    throw new TaskApiError(400, 'Expected optional recursion_limit, timeout_ms and model');
  }
  const parsed = parseTaskInput({ ...data, profile: 'resume', prompt: 'resume' });
  return { ...(parsed.recursion_limit === undefined ? {} : { recursion_limit: parsed.recursion_limit }),
    ...(parsed.timeout_ms === undefined ? {} : { timeout_ms: parsed.timeout_ms }),
    ...(parsed.model === undefined ? {} : { model: parsed.model }) };
}
