/** 验证控制平面的模型凭据边界与每任务推理协议。 */
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { loadModelPool, parseModelOverride } from '../dist/task-api/models.js';

test('model pool resolves environment credentials lazily and rejects plaintext keys', async () => {
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'models-'));
  const path = join(scratch.path, 'models.yaml');
  await writeFile(path, 'default_model: primary\nmodels:\n  primary:\n    provider: openai\n    model: upstream\n    base_url: https://model.example/v1\n    api_key_env: MODEL_KEY\n');
  const pool = await loadModelPool(path, {});
  assert.equal(pool.defaultModel, 'primary');
  assert.equal(pool.has('primary'), true);
  assert.throws(() => pool.resolve('primary'), { status: 500 });
  const configured = await loadModelPool(path, { MODEL_KEY: 'upstream-secret' });
  assert.equal(configured.resolve('primary').apiKey, 'upstream-secret');
  await writeFile(path, JSON.stringify({ models: { primary: { provider: 'openai', model: 'upstream', base_url: 'https://model.example/v1', api_key: 'secret' } } }));
  await assert.rejects(loadModelPool(path), { status: 500 });
});

test('model overrides validate endpoints, bearer tokens and model capabilities', () => {
  assert.deepEqual(parseModelOverride({ model: 'upstream', base_url: 'http://localhost/v1', input_modalities: ['text', 'image'], max_tokens: 1024 }), {
    alias: 'override', provider: 'openai', model: 'upstream', baseURL: 'http://localhost/v1', inputModalities: ['text', 'image'], maxTokens: 1024,
  });
  assert.throws(() => parseModelOverride({ model: 'upstream', base_url: 'https://user:secret@model/v1' }), { status: 400 });
  assert.throws(() => parseModelOverride({ model: 'upstream', base_url: 'https://model/v1?key=secret' }), { status: 400 });
  assert.throws(() => parseModelOverride({ model: 'upstream', base_url: 'https://model/v1', api_key: 'bad\r\nkey' }), { status: 400 });
});

async function socketCall(broker, { path = '/v1/chat/completions', grant = broker.localGrant, body = '{}', method = 'POST' } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath: broker.socketPath, path, method,
      headers: { Authorization: 'Bearer ' + grant } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function withBroker(run, fetchImpl, extra = {}) {
  const { openTaskBroker } = await import('../dist/task-api/broker.js');
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'b-'));
  const broker = await openTaskBroker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\diagent-' + randomUUID() : join(scratch.path, 'm.sock'),
    upstream: { alias: 'primary', provider: 'openai', model: 'upstream-model', baseURL: 'https://model.example/v1/', apiKey: 'real-secret', ...extra }, fetchImpl });
  try { await run(broker); } finally { await broker.close(); }
}

test('private broker authenticates, pins upstream model and accounts JSON usage', () => withBroker(async broker => {
  assert.equal((await socketCall(broker, { grant: 'incorrect' })).status, 401);
  assert.equal((await socketCall(broker, { path: '/other' })).status, 404);
  const result = await socketCall(broker, { body: '{"model":"unauthorized-model"}' });
  assert.equal(result.status, 201);
  assert.deepEqual(broker.snapshotUsage(), { model_requests: 1, prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  broker.revoke();
  assert.equal((await socketCall(broker)).status, 401);
}, async (url, options) => {
  assert.equal(url, 'https://model.example/v1/chat/completions');
  assert.equal(options.headers.Authorization, 'Bearer real-secret');
  assert.equal(options.redirect, 'error');
  assert.equal(JSON.parse(options.body).model, 'upstream-model');
  return Response.json({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }, { status: 201 });
}));

test('SSE usage is split across chunks and the latest cumulative values count once', () => withBroker(async broker => {
  const result = await socketCall(broker);
  assert.match(result.body, /\[DONE\]/);
  assert.deepEqual(broker.snapshotUsage(), { model_requests: 1, prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 });
}, async () => new Response(new ReadableStream({ start(controller) {
  controller.enqueue(new TextEncoder().encode('data: {"usage":{"prompt_tokens":7,"completion_tokens":1,"total_tokens":8}}\r\n\r\ndata: {"us'));
  controller.enqueue(new TextEncoder().encode('age":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11}}\n\ndata: [DONE]\n\n'));
  controller.close();
} }), { headers: { 'Content-Type': 'text/event-stream' } })));

test('upstream errors redact credentials even when echoed across chunks', () => withBroker(async broker => {
  const result = await socketCall(broker);
  assert.equal(result.status, 401);
  assert.doesNotMatch(result.body, /real-secret|cmVhbC1zZWNyZXQ=/);
  assert.match(result.body, /\[REDACTED\]/);
}, async () => new Response(new ReadableStream({ start(controller) {
  controller.enqueue(new TextEncoder().encode('{"message":"invalid real-'));
  controller.enqueue(new TextEncoder().encode('secret cmVhbC1zZWNyZXQ="}'));
  controller.close();
} }), { status: 401, headers: { 'Content-Type': 'application/json' } })));

test('revoke aborts an in-flight upstream request immediately', async () => {
  const started = Promise.withResolvers();
  let signal;
  await withBroker(async broker => {
    const pending = socketCall(broker);
    await started.promise;
    broker.revoke();
    assert.equal(signal.aborted, true);
    assert.equal((await pending).status, 502);
  }, async (_url, options) => {
    signal = options.signal;
    started.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
});

test('Docker arguments isolate tasks and mount the private protocol with resource defaults', async () => {
  const { buildDockerRunArgs } = await import('../dist/task-api/docker.js');
  const task = { id: 'test-id', workspace: '/jobs/workspace', profile: '/profiles/reviewer', config: '/jobs/task.json',
    protocolDir: '/jobs/control', modelSocket: '/run/diagent/protocol/model.sock' };
  const args = buildDockerRunArgs('task-image', 'mcp-network', {}, task);
  assert.deepEqual(args, ['run', '--detach', '--pull=never', '--name', 'diagent-api-test-id',
    '--mount', 'type=bind,"source=/jobs/workspace",target=/workspace',
    '--mount', 'type=bind,"source=/profiles/reviewer",target=/profile,readonly',
    '--mount', 'type=bind,"source=/jobs/task.json",target=/run/diagent/task.json,readonly',
    '--mount', 'type=bind,"source=/jobs/control",target=/run/diagent/protocol',
    '--env', 'TASK_CONFIG=/run/diagent/task.json', '--env', 'OUTPUT_DIR=/workspace/output',
    '--env', 'TRIGGER_MODE=once', '--env', 'DIAGENT_ENABLE_DIOS_EVENTS=false',
    '--env', 'DIAGENT_TASK_PROTOCOL_DIR=/run/diagent/protocol', '--env', 'DIAGENT_TASK_MODEL_SOCKET=/run/diagent/protocol/model.sock',
    '--network', 'none', '--security-opt', 'no-new-privileges', '--memory', '2g', '--cpus', '2', '--pids-limit', '256', 'task-image']);
  const custom = buildDockerRunArgs('task-image', 'mcp-network', { memory: '1g', cpus: 1 }, {
    ...task, image: 'custom-image', networkEnabled: true, resources: { memory: '3g', pidsLimit: 512, timeoutMs: 1500 },
  });
  assert.equal(custom[custom.indexOf('--network') + 1], 'mcp-network');
  assert.equal(custom[custom.indexOf('--memory') + 1], '3g');
  assert.equal(custom.at(-1), 'custom-image');
  assert.ok(custom.includes('DIAGENT_TASK_TIMEOUT_MS=1500'));
  assert.throws(() => buildDockerRunArgs('task-image', undefined, {}, { ...task, networkEnabled: true }), { status: 500 });
  assert.throws(() => buildDockerRunArgs('task-image', undefined, {}, { ...task, image: '-bad' }), { status: 500 });
});

test('profile private policy resolves models without exposing upstream credentials or URL', async () => {
  const { loadTaskProfile } = await import('../dist/task-api/profiles.js');
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'policy-'));
  const profile = join(scratch.path, 'reviewer');
  await mkdir(profile);
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({ task: { mcp_config_path: 'mcp.json' } }));
  await writeFile(join(profile, 'mcp.json'), '{}');
  const sidecar = profile + '.control.json';
  await writeFile(sidecar, JSON.stringify({ default_model: 'primary', allowed_models: ['primary'], resources: { memory: '1g', cpus: 1 } }));
  const modelPool = { has: alias => alias === 'primary', resolve: alias => ({ alias, provider: 'openai', model: 'actual-model', baseURL: 'https://private-model/v1', apiKey: 'real-secret' }) };
  const result = await loadTaskProfile(profile, 'Run', { modelPool, localGrant: 'local-only' });
  assert.equal(result.usesBroker, true);
  assert.equal(result.hasMcpServers, false);
  assert.equal(result.taskConfig.models.default_model, 'primary');
  assert.equal(result.taskConfig.models.models.primary.api_key, 'local-only');
  assert.equal(result.taskConfig.models.models.primary.base_url, 'http://127.0.0.1/v1');
  assert.doesNotMatch(JSON.stringify(result.taskConfig), /real-secret|private-model/);
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool, model: { model: 'actual-model', base_url: 'https://other/v1' } }), { status: 403 });
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool, model: 'other' }), { status: 403 });
  await writeFile(sidecar, '{"allow_model_override":true}');
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({ task: { model: 'old-model', tool_selection: { tool_ids: [] },
    subagents: [{ name: 'writer', description: 'Write', prompt: 'Write', model: 'old-model', tool_selection: { tool_ids: [] } }] } }));
  const override = await loadTaskProfile(profile, 'Run', { model: { model: 'actual-model', base_url: 'https://other/v1', api_key: 'real-secret' } });
  assert.equal(override.upstreamModel.alias, 'override');
  assert.equal(override.taskConfig.task.subagents[0].model, 'override');
  await writeFile(join(profile, 'control.json'), '{}');
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool }), { status: 500 });
});

test('broker rejects oversized text bodies before forwarding', () => withBroker(async broker => {
  const result = await socketCall(broker, { body: JSON.stringify({ messages: [{ content: 'x'.repeat(16 * 1024 * 1024) }] }) });
  assert.equal(result.status, 413);
  assert.equal(broker.snapshotUsage().model_requests, 0);
}, async () => { assert.fail('Oversized input reached upstream'); }));

test('large JSON responses stream through a bounded usage parser', () => withBroker(async broker => {
  const result = await socketCall(broker);
  assert.equal(result.status, 200);
  assert.match(result.body.slice(-100), /usage/);
  assert.deepEqual(broker.snapshotUsage(), { model_requests: 1, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
}, async () => Response.json({ content: 'x'.repeat(32 * 1024 * 1024), usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })));

test('image broker accepts more than 16 MiB and omits sentinel credentials', () => withBroker(async broker => {
  const result = await socketCall(broker, { body: JSON.stringify({ messages: [{ content: 'x'.repeat(16 * 1024 * 1024) }] }) });
  assert.equal(result.status, 200);
  assert.equal(broker.snapshotUsage().model_requests, 1);
}, async (_url, options) => {
  assert.equal(options.headers.Authorization, undefined);
  return Response.json({});
}, { inputModalities: ['text', 'image'], apiKey: 'not-needed' }));

test('private brokers never accept another task grant', async () => {
  await withBroker(async first => withBroker(async second => {
    assert.notEqual(first.localGrant, second.localGrant);
    assert.equal((await socketCall(second, { grant: first.localGrant })).status, 401);
    assert.equal((await socketCall(first, { grant: second.localGrant })).status, 401);
  }, async () => Response.json({})), async () => Response.json({}));
});

test('SSE reaches the client before upstream finishes', async () => {
  const firstChunk = Promise.withResolvers();
  const upstreamEnd = Promise.withResolvers();
  await withBroker(async broker => {
    const pending = new Promise((resolve, reject) => {
      const request = httpRequest({ socketPath: broker.socketPath, path: '/v1/chat/completions', method: 'POST',
        headers: { Authorization: 'Bearer ' + broker.localGrant } }, response => {
        response.once('data', chunk => firstChunk.resolve(chunk.toString()));
        response.resume();
        response.on('end', resolve);
        response.on('error', reject);
      });
      request.on('error', reject);
      request.end('{}');
    });
    assert.match(await firstChunk.promise, /hello/);
    upstreamEnd.resolve();
    await pending;
  }, async () => new Response(new ReadableStream({ async start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"content":"hello"}\n\n'));
    await upstreamEnd.promise;
    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } }));
});

for (const change of [
  { provider: 'unsupported' }, { provider: null }, { model: '' }, { context_length: -1 }, { max_tokens: 0 },
  { input_modalities: ['image'] }, { input_modalities: ['text', 'audio'] },
  { base_url: 'file:///secret' }, { base_url: 'https://model/v1#secret' },
]) {
  test('model overrides reject invalid fields: ' + JSON.stringify(change), () => {
    assert.throws(() => parseModelOverride({ model: 'upstream', base_url: 'https://model/v1', ...change }), { status: 400 });
  });
}

test('broker reports overlong socket paths before binding', async () => {
  const { openTaskBroker } = await import('../dist/task-api/broker.js');
  await assert.rejects(openTaskBroker({ socketPath: 'x'.repeat(108), upstream: {
    alias: 'primary', provider: 'openai', model: 'upstream', baseURL: 'https://model/v1',
  } }), /AF_UNIX limit/);
});

test('broker close is idempotent and removes the listening endpoint', () => withBroker(async broker => {
  await broker.close();
  await broker.close();
  await assert.rejects(socketCall(broker));
}, async () => Response.json({})));

test('Unix broker replaces stale socket files and restricts permissions', { skip: process.platform === 'win32' }, async () => {
  const { openTaskBroker } = await import('../dist/task-api/broker.js');
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'unix-'));
  const socketPath = join(scratch.path, 'm.sock');
  await writeFile(socketPath, 'stale');
  const broker = await openTaskBroker({ socketPath,
    upstream: { alias: 'primary', provider: 'openai', model: 'upstream', baseURL: 'https://model/v1' }, fetchImpl: async () => Response.json({}) });
  try {
    assert.equal((await lstat(socketPath)).mode & 0o777, 0o600);
    assert.equal((await socketCall(broker)).status, 200);
  } finally { await broker.close(); }
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' });
});

for (const policy of [
  { unknown: true }, { image: '-option' }, { image: 'has whitespace' }, { allow_model_override: 'true' },
  { default_model: '' }, { allowed_models: ['../model'] }, { resources: { unknown: 1 } },
  { resources: { memory: '0g' } }, { resources: { memory: '2g --privileged' } }, { resources: { cpus: 0 } },
  { resources: { cpus: 129 } }, { resources: { pids_limit: 15 } }, { resources: { pids_limit: 65537 } },
  { resources: { timeout_ms: 999 } }, { resources: { timeout_ms: 2147483648 } },
]) {
  test('profile rejects invalid private policy: ' + JSON.stringify(policy), async () => {
    const { loadTaskProfile } = await import('../dist/task-api/profiles.js');
    await mkdir('.cache', { recursive: true });
    await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'invalid-policy-'));
    const profile = join(scratch.path, 'reviewer');
    await mkdir(profile);
    await writeFile(join(profile, 'agent-task.json'), '{"task":{}}');
    await writeFile(profile + '.control.json', JSON.stringify(policy));
    await assert.rejects(loadTaskProfile(profile, 'Run'), { status: 500 });
  });
}

test('profile chooses requested aliases before defaults and detects child MCP networking', async () => {
  const { loadTaskProfile } = await import('../dist/task-api/profiles.js');
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'resolution-'));
  const profile = join(scratch.path, 'reviewer');
  await mkdir(profile);
  const template = { models: { default_model: 'legacy', models: { legacy: { provider: 'openai', model: 'old-upstream', base_url: 'https://legacy/v1' } } },
    task: { tool_selection: { tool_ids: [] }, subagents: [{ name: 'child', description: 'Review', prompt: 'Review', model: 'legacy', tool_selection: { tool_ids: ['mcp'] }, mcp_config_path: 'child.json' }] } };
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify(template));
  await writeFile(join(profile, 'child.json'), '{"gateway":{"transport":"streamable-http","url":"http://mcp/gateway"}}');
  const modelPool = { defaultModel: 'pool-default', has: () => true,
    resolve: alias => ({ alias, provider: 'openai', model: 'model-' + alias, baseURL: 'https://pool/v1' }) };
  await writeFile(profile + '.control.json', '{"default_model":"profile-default","allowed_models":["request"]}');
  const requested = await loadTaskProfile(profile, 'Run', { modelPool, model: 'request' });
  assert.equal(requested.upstreamModel.alias, 'request');
  assert.equal(requested.taskConfig.task.subagents[0].model, 'request');
  assert.equal(requested.hasMcpServers, true);
  assert.equal((await loadTaskProfile(profile, 'Run', { modelPool })).upstreamModel.alias, 'profile-default');
  await writeFile(profile + '.control.json', '{}');
  assert.equal((await loadTaskProfile(profile, 'Run', { modelPool })).upstreamModel.model, 'model-legacy');
  assert.equal((await loadTaskProfile(profile, 'Run')).upstreamModel.model, 'old-upstream');
  delete template.models;
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify(template));
  assert.equal((await loadTaskProfile(profile, 'Run', { modelPool })).upstreamModel.alias, 'pool-default');
  await assert.rejects(loadTaskProfile(profile, 'Run'), { status: 500, message: 'No model configured for task profile' });
});

test('model pool rejects invalid environment references without requiring unused credentials', async () => {
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'pool-validation-'));
  const path = join(scratch.path, 'models.json');
  const model = { provider: 'vllm', model: 'local', base_url: 'http://model/v1', api_key_env: 'INVALID-NAME' };
  await writeFile(path, JSON.stringify({ models: { local: model } }));
  await assert.rejects(loadModelPool(path), { status: 500 });
  model.api_key_env = 'LOCAL_KEY';
  await writeFile(path, JSON.stringify({ models: { local: model }, default_model: 'missing' }));
  await assert.rejects(loadModelPool(path), { status: 500 });
  await writeFile(path, JSON.stringify({ models: { local: model } }));
  const pool = await loadModelPool(path, { LOCAL_KEY: 'unsafe\nkey' });
  assert.throws(() => pool.resolve('local'), { status: 500 });
  assert.throws(() => pool.resolve('missing'), { status: 400 });
});
