/** 通过独立任务的 HTTP 入口验证提交、状态与产物回收。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { link, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTaskApi } from '../dist/task-api/server.js';
import { TaskJobs } from '../dist/task-api/jobs.js';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';

async function fixture(run) {
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'task-api-'));
  const profiles = join(scratch.path, 'profiles');
  const profile = join(profiles, 'reviewer');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({
    task: { workspace: '/old', task: 'Template prompt', mcp_config_path: 'mcp.json' },
    models: { default_model: 'fixture', models: { fixture: { base_url: 'http://model/v1' } } },
  }));
  await writeFile(join(profile, 'mcp.json'), '{}');
  const options = { root: join(scratch.path, 'jobs'), profiles, token: 'fixture-controller-token' };
  await run(options);
}

async function callApi(options, docker, run) {
  await using server = createTaskApi(options, docker);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await run((path, request = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    ...request, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + options.token, ...request.headers },
  }));
}

test('an external scheduler submits one job, resumes polling after restart and downloads its artifact', () => fixture(async options => {
  let started;
  let state = { status: 'running' };
  let removed = 0;
  const docker = {
    async start(task) { started = task; },
    async inspect() { return state; },
    async remove() { removed += 1; state = undefined; },
  };
  let id;
  await callApi(options, docker, async request => {
    const response = await request('/v1/tasks', { method: 'POST', body: JSON.stringify({
      profile: 'reviewer', prompt: 'Read draft.txt', files: { 'draft.txt': 'fixture draft' },
    }) });
    assert.equal(response.status, 202, await response.clone().text());
    id = (await response.json()).id;
    assert.equal((await (await request('/v1/tasks/' + id)).json()).status, 'running');
    assert.equal((await request('/v1/tasks/' + id + '/artifacts')).status, 409);
  });
  assert.equal(await readFile(join(started.workspace, 'draft.txt'), 'utf8'), 'fixture draft');
  const workerConfig = JSON.parse(await readFile(started.config, 'utf8'));
  assert.deepEqual(workerConfig.task, {
    workspace: '/workspace', task: 'Read draft.txt', mcp_config_path: '/profile/mcp.json', skills_dir: '/profile/skills',
    recursion_limit: 100, on_step_limit: 'fail',
  });
  assert.equal(workerConfig.models.default_model, 'fixture');
  const output = join(started.workspace, 'output', 'run-fixture');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'task_result.txt'), 'review result');
  await link(started.config, join(output, 'hidden.txt'));
  state = { status: 'exited', exitCode: 0 };
  await callApi(options, docker, async request => {
    const task = await (await request('/v1/tasks/' + id)).json();
    assert.equal(task.status, 'completed');
    assert.equal(task.exit_code, 0);
    const index = await (await request('/v1/tasks/' + id + '/artifacts')).json();
    assert.deepEqual(index.artifacts, [{ path: 'run-fixture/task_result.txt', size: 13 }]);
    const artifact = await request('/v1/tasks/' + id + '/artifacts/run-fixture/task_result.txt');
    assert.equal(artifact.status, 200);
    assert.equal(await artifact.text(), 'review result');
    assert.equal((await request('/v1/tasks/' + id + '/artifacts/run-fixture/hidden.txt')).status, 404);
    assert.equal((await request('/v1/tasks/' + id + '/artifacts/run-fixture/..%2F..%2Ftask.json')).status, 404);
    assert.equal(removed, 1);
  });
}));

test('the controller refuses a deployment profile with model keys or MCP authorization headers', () => fixture(async options => {
  const profile = join(options.profiles, 'reviewer');
  const configPath = join(profile, 'agent-task.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const docker = { async start() { assert.fail('A profile containing a credential started a worker'); } };
  await callApi(options, docker, async request => {
    const submit = () => request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Run' }) });
    const withKey = structuredClone(config);
    withKey.models.models.fixture.api_key = 'test-vendor-key';
    await writeFile(configPath, JSON.stringify(withKey));
    assert.equal((await submit()).status, 500);
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(join(profile, 'mcp.json'), JSON.stringify({
      fixture: { url: 'http://mcp/', headers: { Authorization: 'Bearer test-mcp-key' } },
    }));
    assert.equal((await submit()).status, 500);
  });
}));

for (const grant of [
  { tool_selection: { tool_ids: ['office'] } },
  { tool_selection: { tool_ids: [] }, subagents: [{ name: 'reviewer', description: 'Review', prompt: 'Review',
    tool_selection: { tool_ids: ['office'] } }] },
]) {
  test('the controller rejects a retired WASM office profile before starting a worker: '
    + (grant.subagents ? 'subagent' : 'primary'), () => fixture(async options => {
    const configPath = join(options.profiles, 'reviewer', 'agent-task.json');
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    Object.assign(config.task, grant);
    await writeFile(configPath, JSON.stringify(config));
    let starts = 0;
    const docker = { async start() { starts += 1; } };
    await callApi(options, docker, async request => {
      const response = await request('/v1/tasks', {
        method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Edit a deck' }),
      });
      assert.equal(response.status, 500);
      assert.equal((await response.json()).detail,
        'Built-in WASM office tools are retired; use a native LibreOffice image with skill, shell, and file tools');
      assert.equal(starts, 0);
    });
  }));
}

test('an interrupted launch left in created is reported as failed and cleaned up', () => fixture(async options => {
  let removed = 0;
  const docker = {
    async start() { throw new Error('Docker could not start the container'); },
    async inspect() { return { status: 'created', exitCode: 0 }; },
    async remove() { removed += 1; },
  };
  await callApi(options, docker, async request => {
    const submitted = await request('/v1/tasks', {
      method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Review' }),
    });
    assert.equal(submitted.status, 202);
    const task = await (await request(submitted.headers.get('Location'))).json();
    assert.equal(task.status, 'failed');
    assert.equal(task.exit_code, undefined);
    assert.equal(removed, 1);
  });
}));

test('the controller resolves child MCP assets under the deployed profile and rejects credentials', () => fixture(async options => {
  const profile = join(options.profiles, 'reviewer');
  const configPath = join(profile, 'agent-task.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.task.tool_selection = { tool_ids: [] };
  config.task.subagents = [{
    name: 'reviser', description: 'Revise', prompt: 'Revise.', tool_selection: { tool_ids: ['mcp'] },
    mcp_config_path: 'child-mcp.json',
  }];
  await writeFile(configPath, JSON.stringify(config));
  let started;
  const docker = { async start(task) { started = task; } };
  await callApi(options, docker, async request => {
    const submit = () => request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Run' }) });
    const path = join(profile, 'child-mcp.json');
    await writeFile(path, JSON.stringify({ fixture: { url: 'http://gateway/mcp', headers: { Authorization: 'fixture' } } }));
    assert.equal((await submit()).status, 500);
    assert.equal(started, undefined);
    await writeFile(path, JSON.stringify({ fixture: { url: 'http://gateway/mcp' } }));
    assert.equal((await submit()).status, 500);
    await writeFile(path, JSON.stringify({
      fixture: { transport: 'streamable-http', url: 'http://gateway/mcp' },
    }));
    const response = await submit();
    assert.equal(response.status, 202, await response.clone().text());
    const worker = JSON.parse(await readFile(started.config, 'utf8'));
    assert.equal(worker.task.subagents[0].mcp_config_path, '/profile/child-mcp.json');
  });
}));

test('authentication and validation reject requests before creating a container', () => fixture(async options => {
  const docker = {
    async start() { assert.fail('Invalid submission started a worker'); },
  };
  await callApi(options, docker, async request => {
    const submit = (data, headers) => request('/v1/tasks', { method: 'POST', body: JSON.stringify(data), headers });
    const input = { profile: 'reviewer', prompt: 'Review' };
    assert.equal((await submit(input, { Authorization: 'Bearer incorrect' })).status, 401);
    assert.equal((await submit({ ...input, profile: '../reviewer' })).status, 400);
    assert.equal((await submit({ ...input, profile: 'missing' })).status, 404);
    assert.equal((await submit({ ...input, image: 'another-image' })).status, 400);
    assert.equal((await submit({ ...input, files: { 'a.txt': '1', 'A.TXT': '2' } })).status, 400);
    assert.equal((await submit({ ...input, files: { '../state.json': '1' } })).status, 400);
    assert.equal((await submit({ ...input, prompt: 'x'.repeat(1024 * 1024) })).status, 413);
  });
}));

test('a temporary Docker outage preserves the task and concurrent polls reconcile a failed exit once', () => fixture(async options => {
  let unavailable = true;
  let removed = 0;
  const docker = {
    async start() {},
    async inspect() {
      if (unavailable) throw new Error('Docker connection unavailable');
      return { status: 'exited', exitCode: 2 };
    },
    async remove() { removed += 1; },
  };
  await callApi(options, docker, async request => {
    const submitted = await request('/v1/tasks', {
      method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Review' }),
    });
    assert.equal(submitted.status, 202, await submitted.clone().text());
    const location = submitted.headers.get('location');
    assert.equal((await request(location)).status, 503);
    unavailable = false;
    const responses = await Promise.all([request(location), request(location)]);
    for (const response of responses) {
      const task = await response.json();
      assert.equal(task.status, 'failed');
      assert.equal(task.exit_code, 2);
    }
    assert.equal(removed, 1);
  });
}));

test('health is public and concurrent submissions share a bounded slot released by result ingestion', () => fixture(async options => {
  const states = new Map();
  const launches = new Map();
  const docker = {
    async start(task) { launches.set(task.id, task); states.set(task.id, { status: 'running' }); },
    async inspect(id) { return states.get(id); },
    async remove(id) { states.delete(id); },
  };
  await callApi({ ...options, maxConcurrency: 1 }, docker, async request => {
    const health = await request('/health', { headers: { Authorization: '' } });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'healthy', active_tasks: 0, max_concurrency: 1 });
    const submit = () => request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Run' }) });
    const responses = await Promise.all([submit(), submit()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [202, 429]);
    const denied = responses.find(response => response.status === 429);
    assert.equal(denied.headers.get('retry-after'), '5');
    const accepted = await responses.find(response => response.status === 202).json();
    await writeFile(join(launches.get(accepted.id).protocolDir, 'result.json'), JSON.stringify({
      status: 'paused', steps: 5, summary: 'Awaiting another segment', checkpoint_ref: 'checkpoint',
      usage: { model_requests: 1, prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }));
    states.set(accepted.id, { status: 'exited', exitCode: 0 });
    const task = await (await request('/v1/tasks/' + accepted.id)).json();
    assert.equal(task.status, 'paused');
    assert.equal(task.steps, 5);
    assert.equal(task.summary, 'Awaiting another segment');
    assert.equal(task.checkpoint_ref, 'checkpoint');
    assert.equal(task.usage.total_tokens, 5);
    assert.equal((await submit()).status, 202);
  });
}));

test('restart reconciliation stops orphaned broker tasks and tracks legacy running containers', () => fixture(async options => {
  const orphan = randomUUID();
  const legacy = randomUUID();
  const stopped = [];
  const removed = [];
  const store = async (id, usesBroker) => {
    const directory = join(options.root, id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'state.json'), JSON.stringify({ usesBroker, record: {
      id, profile: 'reviewer', status: 'running', created_at: new Date().toISOString(),
    } }));
  };
  await store(orphan, true);
  await store(legacy, false);
  const jobs = new TaskJobs(options.root, options.profiles, {
    async start() {}, async inspect() { return { status: 'running' }; },
    async stop(id, seconds) { stopped.push([id, seconds]); }, async remove(id) { removed.push(id); },
  });
  try {
    await jobs.reconcile();
    const task = await jobs.get(orphan);
    assert.equal(task.status, 'failed');
    assert.equal(task.error_code, 'control_plane_restarted');
    assert.equal(task.error, 'Control plane restarted while task broker was active');
    assert.deepEqual(stopped, [[orphan, 5]]);
    assert.deepEqual(removed, [orphan]);
    assert.equal(jobs.activeCount(), 1);
  } finally { await jobs.close(); }
}));

test('broker-backed submissions persist only a local grant and use authoritative broker usage', () => fixture(async options => {
  const { openTaskBroker } = await import('../dist/task-api/broker.js');
  const configPath = join(options.profiles, 'reviewer', 'agent-task.json');
  await writeFile(configPath, JSON.stringify({ task: { tool_selection: { tool_ids: [] } } }));
  await writeFile(join(options.profiles, 'reviewer.control.json'), JSON.stringify({ allow_model_override: true, image: 'private-image', resources: { memory: '3g', cpus: 1, pids_limit: 128, timeout_ms: 5000 } }));
  let started;
  let state = { status: 'running' };
  let broker;
  const jobs = new TaskJobs(options.root, options.profiles, {
    async start(task) { started = task; }, async inspect() { return state; }, async remove() {},
  }, {
    brokerFactory: async args => {
      broker = await openTaskBroker({ ...args, socketPath: process.platform === 'win32'
        ? '\\\\.\\pipe\\diagent-' + randomUUID() : join(options.root, '..', 'model.sock') });
      return broker;
    },
  });
  try {
    const task = await jobs.submit({ profile: 'reviewer', prompt: 'Run', files: {}, model: {
      model: 'upstream', base_url: 'https://private-model/v1', api_key: 'override-secret',
    } });
    const config = await readFile(started.config, 'utf8');
    const stored = await readFile(join(options.root, task.id, 'state.json'), 'utf8');
    assert.doesNotMatch(config + stored, /override-secret|private-model/);
    assert.equal(JSON.parse(config).models.models.override.api_key, broker.localGrant);
    assert.equal(JSON.parse(stored).usesBroker, true);
    assert.equal(started.networkEnabled, false);
    assert.equal(started.image, 'private-image');
    assert.deepEqual(started.resources, { memory: '3g', cpus: 1, pidsLimit: 128, timeoutMs: 5000 });
    await writeFile(join(started.protocolDir, 'result.json'), JSON.stringify({ status: 'failed', error_code: 'model_failed',
      steps: 2, summary: 'Upstream failed', usage: { model_requests: 99, prompt_tokens: 99, completion_tokens: 99, total_tokens: 198 } }));
    state = { status: 'exited', exitCode: 0 };
    const final = await jobs.get(task.id);
    assert.equal(final.status, 'failed');
    assert.equal(final.error_code, 'model_failed');
    assert.deepEqual(final.usage, { model_requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
  } finally { await jobs.close(); }
}));

test('submission accepts a validated model alias or object and continues rejecting Docker options', () => fixture(async options => {
  await callApi(options, { async start() {} }, async request => {
    const submit = model => request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Run', model }) });
    assert.equal((await submit('../private')).status, 400);
    assert.equal((await submit(null)).status, 400);
    assert.equal((await submit({ model: 'upstream', base_url: 'https://model/v1', api_key: 'unsafe key' })).status, 400);
    assert.equal((await submit('unknown-model')).status, 400);
    assert.equal((await submit({ model: 'upstream', base_url: 'https://model/v1' })).status, 403);
  });
}));

test('orphan stop failures retain the concurrency slot until cleanup succeeds', () => fixture(async options => {
  const id = randomUUID();
  const directory = join(options.root, id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'state.json'), JSON.stringify({ usesBroker: true,
    record: { id, profile: 'reviewer', status: 'running', created_at: new Date().toISOString() } }));
  let unavailable = true;
  let removed = 0;
  const jobs = new TaskJobs(options.root, options.profiles, {
    async start() { assert.fail('A running orphan still occupies the only slot'); },
    async inspect() { return { status: 'running' }; },
    async stop() { if (unavailable) throw new Error('Docker temporarily unavailable'); },
    async remove() { removed += 1; },
  }, { maxConcurrency: 1 });
  try {
    await jobs.reconcile();
    assert.equal(jobs.activeCount(), 1);
    await assert.rejects(jobs.submit({ profile: 'reviewer', prompt: 'Run', files: {} }), { status: 429 });
    unavailable = false;
    await jobs.get(id);
    assert.equal(jobs.activeCount(), 0);
    assert.equal(removed, 1);
  } finally { await jobs.close(); }
}));

test('the background sweep finalizes exited tasks without a polling caller', t => fixture(async options => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const removed = Promise.withResolvers();
  let state = { status: 'running' };
  const jobs = new TaskJobs(options.root, options.profiles, {
    async start() {}, async inspect() { return state; }, async remove() { removed.resolve(); },
  });
  try {
    const task = await jobs.submit({ profile: 'reviewer', prompt: 'Run', files: {} });
    state = { status: 'exited', exitCode: 0 };
    t.mock.timers.tick(2000);
    await removed.promise;
    assert.equal((await jobs.get(task.id)).status, 'completed');
    assert.equal(jobs.activeCount(), 0);
  } finally { await jobs.close(); }
}));

test('a container error code cannot retain a slot after the container disappears', () => fixture(async options => {
  const id = randomUUID();
  const directory = join(options.root, id);
  await mkdir(join(directory, 'control'), { recursive: true });
  await writeFile(join(directory, 'state.json'), JSON.stringify({ record: {
    id, profile: 'reviewer', status: 'running', created_at: new Date().toISOString(),
  } }));
  await writeFile(join(directory, 'control', 'result.json'), '{"status":"failed","error_code":"control_plane_restarted"}');
  const jobs = new TaskJobs(options.root, options.profiles, {
    async start() {}, async inspect() { return undefined; }, async remove() {},
  });
  try {
    await jobs.reconcile();
    assert.equal((await jobs.get(id)).status, 'failed');
    assert.equal(jobs.activeCount(), 0);
  } finally { await jobs.close(); }
}));

test('disposing the HTTP server closes a live task broker after a valid model override', () => fixture(async options => {
  const { openTaskBroker } = await import('../dist/task-api/broker.js');
  await writeFile(join(options.profiles, 'reviewer.control.json'), '{"allow_model_override":true}');
  let broker;
  await callApi({ ...options, brokerFactory: async args => {
    broker = await openTaskBroker({ ...args, socketPath: process.platform === 'win32'
      ? '\\\\.\\pipe\\diagent-' + randomUUID() : join(process.cwd(), '.cache', 'socket-' + randomUUID().slice(0, 8)) });
    return broker;
  } }, { async start() {}, async inspect() { return { status: 'running' }; }, async remove() {} }, async request => {
    const response = await request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Run',
      model: { model: 'upstream', base_url: 'https://model/v1', api_key: 'memory-only-secret' } }) });
    assert.equal(response.status, 202, await response.clone().text());
  });
  await assert.rejects(new Promise((resolve, reject) => {
    const connection = createConnection(broker.socketPath);
    connection.once('connect', () => { connection.destroy(); resolve(); });
    connection.once('error', reject);
  }));
}));

for (const state of [undefined, { status: 'created' }, { status: 'dead', exitCode: 2 }, { status: 'exited', exitCode: 0 }]) {
  test('reconcile finalizes persisted starting tasks: ' + JSON.stringify(state), () => fixture(async options => {
    const id = randomUUID();
    const directory = join(options.root, id);
    await mkdir(join(directory, 'control'), { recursive: true });
    await writeFile(join(directory, 'state.json'), JSON.stringify({ usesBroker: true, record: {
      id, profile: 'reviewer', status: 'starting', created_at: new Date().toISOString(),
    } }));
    const jobs = new TaskJobs(options.root, options.profiles, {
      async start() {}, async inspect() { return state; }, async remove() {},
    });
    try {
      await jobs.reconcile();
      const result = await jobs.get(id);
      assert.equal(result.status, state?.status === 'exited' ? 'completed' : 'failed');
      assert.equal(jobs.activeCount(), 0);
    } finally { await jobs.close(); }
  }));
}
