/** 独立任务的宿主机 HTTP 入口。 */
import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { findArtifact, listArtifacts } from './artifacts.js';
import { createTaskDocker, validateTaskResources, type TaskDocker, type TaskResourceLimits } from './docker.js';
import { parseResumeInput, parseTaskInput, TaskApiError } from './inputs.js';
import { isTerminal, TaskJobs, type TaskJobsOptions } from './jobs.js';
import { eventCursor, streamEvents, traceSnapshot } from './stream.js';
import { join, resolve } from 'node:path';
import { readMultipart } from './multipart.js';
import { loadModelPool } from './models.js';

export interface TaskApiOptions extends TaskJobsOptions {
  root: string;
  profiles: string;
  token: string;
  maxUploadBytes?: number;
  sseKeepaliveMs?: number;
}

const maxBodyBytes = 1024 * 1024;
const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function reply(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage, allowEmpty = false): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBodyBytes) {
      req.resume();
      throw new TaskApiError(413, 'Task submission exceeds 1 MiB');
    }
    chunks.push(chunk);
  }
  try {
    if (allowEmpty && length === 0) return {};
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new TaskApiError(400, 'Expected a UTF-8 JSON body');
  }
}

function decodeSegments(url: string): string[] {
  try {
    return url.split('?')[0].split('/').map(segment => decodeURIComponent(segment));
  } catch {
    throw new TaskApiError(400, 'Invalid URL path');
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, jobs: TaskJobs, expected: Buffer, options: TaskApiOptions, serverSignal: AbortSignal): Promise<void> {
  if (req.method === 'GET' && req.url?.split('?')[0] === '/health') {
    return reply(res, 200, { status: 'healthy', active_tasks: jobs.activeCount(), max_concurrency: jobs.maxConcurrency });
  }
  const provided = Buffer.from(req.headers.authorization ?? '');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw new TaskApiError(401, 'A valid task API token is required');
  }

  const [root, version, tasks, id, resource, ...segments] = decodeSegments(req.url ?? '');
  if (root !== '' || version !== 'v1' || tasks !== 'tasks') throw new TaskApiError(404, 'Not Found');
  if (req.method === 'POST' && id === undefined) {
    const multipart = /^multipart\/form-data(?:;|$)/i.test(req.headers['content-type'] ?? '')
      ? await readMultipart(req, options.root + '/.uploads', options.maxUploadBytes ?? 100 * 1024 * 1024) : undefined;
    let job;
    try { job = await jobs.submit(multipart?.input ?? parseTaskInput(await readBody(req)), multipart?.files); }
    finally { await multipart?.cleanup(); }
    res.setHeader('Location', '/v1/tasks/' + job.id);
    return reply(res, 202, job);
  }
  if (req.method === 'DELETE' && id && jobIdPattern.test(id) && resource === undefined) return reply(res, 200, await jobs.cancel(id));
  if (req.method === 'POST' && id && jobIdPattern.test(id) && resource === 'resume' && segments.length === 0) {
    const job = await jobs.resume(id, parseResumeInput(await readBody(req, true)));
    res.setHeader('Location', '/v1/tasks/' + job.id);
    return reply(res, 202, job);
  }
  if (req.method !== 'GET' || !id || !jobIdPattern.test(id) || (resource !== undefined && !['artifacts', 'events', 'trace'].includes(resource))) {
    throw new TaskApiError(404, 'Not Found');
  }
  const job = await jobs.get(id);
  if (resource === undefined) return reply(res, 200, job);
  if (resource === 'events' || resource === 'trace') {
    if (segments.length) throw new TaskApiError(404, 'Not Found');
    const query = new URL(req.url ?? '', 'http://localhost').searchParams;
    const after = eventCursor(query, resource === 'events' ? req.headers['last-event-id'] : undefined);
    const view = resource === 'trace' ? 'trace' : query.get('view') ?? 'progress';
    if (!['progress', 'trace'].includes(view)) throw new TaskApiError(400, 'Invalid event view');
    if (view === 'trace' && (job.trace_level ?? 'off') === 'off') throw new TaskApiError(409, 'Trace is disabled for this task');
    const path = join(jobs.protocolDir(id), view === 'trace' ? 'trace.ndjson' : 'events.ndjson');
    if (resource === 'trace') return traceSnapshot(res, path, after, id, ['1', 'true'].includes(query.get('download') ?? ''));
    return streamEvents(req, res, jobs, id, path, after, options.sseKeepaliveMs ?? 15_000, serverSignal);
  }
  if (!isTerminal(job)) throw new TaskApiError(409, 'Artifacts are available when the task finishes');

  const output = jobs.output(id);
  if (segments.length === 0) return reply(res, 200, { artifacts: await listArtifacts(output) });
  const artifact = await findArtifact(output, segments);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': artifact.size,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(segments.at(-1)!)
      .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16)),
    'Cache-Control': 'no-store',
  });
  await pipeline(createReadStream(artifact.path), res);
}

/** 创建未监听的服务，供宿主机入口和接口测试复用。 */
export function createTaskApi(options: TaskApiOptions, docker: TaskDocker): Server {
  return createTaskApiController(options, docker).server;
}

/** 暴露启动对账与显式关闭，保持原有 createTaskApi 返回类型不变。 */
export function createTaskApiController(options: TaskApiOptions, docker: TaskDocker): { server: Server; jobs: TaskJobs; close(): Promise<void> } {
  if (!options.token || !/^[!-~]+$/.test(options.token)) throw new Error('Invalid DIAGENT_TASK_API_TOKEN');
  if (options.maxUploadBytes !== undefined && (!Number.isSafeInteger(options.maxUploadBytes) || options.maxUploadBytes < 1)) throw new Error('Invalid DIAGENT_TASK_MAX_UPLOAD_BYTES');
  if (options.sseKeepaliveMs !== undefined && (!Number.isSafeInteger(options.sseKeepaliveMs) || options.sseKeepaliveMs < 1)) throw new Error('Invalid SSE keepalive interval');
  const stopping = new AbortController();
  const expected = Buffer.from('Bearer ' + options.token);
  const jobs = new TaskJobs(options.root, options.profiles, docker, options);
  const server = createServer((req, res) => {
    void handle(req, res, jobs, expected, options, stopping.signal).catch(error => {
      if (res.headersSent) return res.destroy();
      if (error instanceof TaskApiError) {
        if (error.status === 429) res.setHeader('Retry-After', '5');
        return reply(res, error.status, { detail: error.message });
      }
      reply(res, 500, { detail: 'Task API failed to process the request' });
    });
  });
  const closeServer = server.close.bind(server);
  server.close = (...args: Parameters<Server['close']>) => { stopping.abort(); return closeServer(...args); };
  server.on('close', () => { stopping.abort(); void jobs.close().catch(() => process.emitWarning('Task controller cleanup failed')); });
  // await using 必须等 broker 撤销完成，避免遗留 socket 或句柄。
  const dispose = server[Symbol.asyncDispose].bind(server);
  server[Symbol.asyncDispose] = async () => { await dispose(); await jobs.close(); };
  return { server, jobs, close: () => { stopping.abort(); return jobs.close(); } };
}

if (import.meta.main) {
  const env = process.env;
  const defaultResources: TaskResourceLimits = {
    memory: env.DIAGENT_TASK_DEFAULT_MEMORY,
    ...(env.DIAGENT_TASK_DEFAULT_CPUS === undefined ? {} : { cpus: Number(env.DIAGENT_TASK_DEFAULT_CPUS) }),
    ...(env.DIAGENT_TASK_DEFAULT_PIDS_LIMIT === undefined ? {} : { pidsLimit: Number(env.DIAGENT_TASK_DEFAULT_PIDS_LIMIT) }),
    ...(env.DIAGENT_TASK_TIMEOUT_MS === undefined ? {} : { timeoutMs: Number(env.DIAGENT_TASK_TIMEOUT_MS) }),
  };
  validateTaskResources(defaultResources);
  const root = resolve(env.DIAGENT_TASK_API_ROOT || 'diagent-jobs');
  const profiles = resolve(env.DIAGENT_TASK_PROFILES_DIR || 'diagent-task-profiles');
  const docker = createTaskDocker(env.DIAGENT_TASK_IMAGE ?? '', env.DIAGENT_TASK_DOCKER_NETWORK, defaultResources, {
    containerRoot: root, hostRoot: env.DIAGENT_TASK_HOST_ROOT, jobsVolume: env.DIAGENT_TASK_JOBS_VOLUME,
    containerProfilesDir: profiles, hostProfilesDir: env.DIAGENT_TASK_HOST_PROFILES_DIR, profilesVolume: env.DIAGENT_TASK_PROFILES_VOLUME,
  });
  const { server, jobs } = createTaskApiController({
    root,
    profiles,
    token: env.DIAGENT_TASK_API_TOKEN ?? '',
    modelPool: env.DIAGENT_MODELS_CONFIG_PATH ? await loadModelPool(env.DIAGENT_MODELS_CONFIG_PATH) : undefined,
    maxUploadBytes: Number(env.DIAGENT_TASK_MAX_UPLOAD_BYTES ?? 100 * 1024 * 1024),
    maxConcurrency: Number(env.DIAGENT_TASK_MAX_CONCURRENCY ?? 8), defaultResources,
  }, docker);
  const port = Number(env.DIAGENT_TASK_API_PORT ?? 8001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DIAGENT_TASK_API_PORT');
  await jobs.reconcile();
  server.listen(port, env.DIAGENT_TASK_API_HOST || '127.0.0.1');
}
