/** 部署模型与请求覆盖共用校验；上游凭据只在控制器内存中解析。 */
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { isSafeBearerToken } from '../bearer-token.js';
import { isObject, TaskApiError } from './inputs.js';

export interface ResolvedUpstreamModel {
  alias: string;
  provider: 'openai' | 'vllm';
  model: string;
  baseURL: string;
  apiKey?: string;
  contextWindow?: number;
  maxTokens?: number;
  inputModalities?: string[];
}

export interface ModelPool {
  defaultModel?: string;
  resolve(alias: string): ResolvedUpstreamModel;
  has(alias: string): boolean;
}

export const modelAliasPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** 网关地址不得通过 URL 携带任何鉴权材料。 */
export function isGatewayUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !URL.canParse(value) || value.trim() !== value) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && !url.search && !url.hash && !/[?#]/.test(value);
}

function parseModel(raw: unknown, status: number, alias: string, pool: boolean): ResolvedUpstreamModel {
  const fail = (field: string): never => { throw new TaskApiError(status, 'Invalid model ' + field); };
  if (!isObject(raw)) return fail('configuration');
  const allowed = ['provider', 'model', 'base_url', 'context_length', 'max_tokens', 'input_modalities', pool ? 'api_key_env' : 'api_key'];
  if (Object.keys(raw).some(key => !allowed.includes(key))) return fail('fields');
  const provider = raw.provider === undefined && !pool ? 'openai' : raw.provider;
  if (provider !== 'openai' && provider !== 'vllm') return fail('provider');
  if (typeof raw.model !== 'string' || !raw.model.trim()) return fail('name');
  if (!isGatewayUrl(raw.base_url)) return fail('base_url');
  const result: ResolvedUpstreamModel = { alias, provider, model: raw.model, baseURL: raw.base_url };
  for (const [source, target] of [['context_length', 'contextWindow'], ['max_tokens', 'maxTokens']] as const) {
    if (raw[source] === undefined) continue;
    if (!Number.isSafeInteger(raw[source]) || (raw[source] as number) <= 0) return fail(source);
    result[target] = raw[source] as number;
  }
  if (raw.input_modalities !== undefined) {
    const values = raw.input_modalities;
    if (!Array.isArray(values) || !values.includes('text')
        || values.some(value => value !== 'text' && value !== 'image') || new Set(values).size !== values.length) {
      return fail('input_modalities');
    }
    result.inputModalities = [...values];
  }
  if (!pool && raw.api_key !== undefined) {
    if (!isSafeBearerToken(raw.api_key)) return fail('api_key');
    result.apiKey = raw.api_key;
  }
  return result;
}

/** 请求覆盖不接触磁盘，非法字段返回 HTTP 400。 */
export function parseModelOverride(raw: unknown): ResolvedUpstreamModel {
  return parseModel(raw, 400, 'override', false);
}

/** 加载 JSON/YAML 部署目录；未使用的模型缺少环境凭据不会阻止启动。 */
export async function loadModelPool(configPath: string, env: NodeJS.ProcessEnv = process.env): Promise<ModelPool> {
  let raw: unknown;
  try {
    raw = parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new TaskApiError(500, 'Cannot read deployment model pool');
  }
  if (!isObject(raw) || !isObject(raw.models) || Object.keys(raw).some(key => !['models', 'default_model'].includes(key))) {
    throw new TaskApiError(500, 'Invalid deployment model pool');
  }
  const entries = new Map<string, { model: ResolvedUpstreamModel; keyEnv?: string }>();
  for (const [alias, row] of Object.entries(raw.models)) {
    if (!modelAliasPattern.test(alias)) throw new TaskApiError(500, 'Invalid model alias');
    const model = parseModel(row, 500, alias, true);
    const keyEnv = isObject(row) ? row.api_key_env : undefined;
    if (keyEnv !== undefined && (typeof keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv))) {
      throw new TaskApiError(500, 'Invalid model api_key_env');
    }
    entries.set(alias, { model, keyEnv: keyEnv as string | undefined });
  }
  if (raw.default_model !== undefined && (typeof raw.default_model !== 'string' || !entries.has(raw.default_model))) {
    throw new TaskApiError(500, 'Invalid default model alias');
  }
  return {
    defaultModel: raw.default_model as string | undefined,
    has: alias => entries.has(alias),
    resolve(alias) {
      const entry = entries.get(alias);
      if (!entry) throw new TaskApiError(400, 'Unknown model alias');
      const model = structuredClone(entry.model);
      if (entry.keyEnv !== undefined) {
        const key = env[entry.keyEnv];
        if (!isSafeBearerToken(key)) throw new TaskApiError(500, 'Missing or invalid model environment credential');
        model.apiKey = key;
      }
      return model;
    },
  };
}
