/** 通过私有策略、真实文件和 HTTP 边界核对宿主工具与恢复授权。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtempDisposable, writeFile, readFile, lstat, readdir, link } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { loadTaskProfile } from '../dist/task-api/profiles.js';
import { openTaskBroker } from '../dist/task-api/broker.js';
import { createTaskApiController } from '../dist/task-api/server.js';

async function apiFixture(t, policy = {}, extra = {}) {
  const fx = await fixture(t, { image: 'task-image', allow_pause_on_limit: true, ...policy });
  const launches = [];
  const brokers = [];
  const handlers = [];
  let container = { status: 'running' };
  let imageId = 'sha256:' + 'a'.repeat(64);
  const docker = { async start(launch) { launches.push(launch); container = { status: 'running' }; },
    async inspect() { return container; }, async inspectImageId() { return imageId; }, async stop() {}, async remove() {} };
  const controller = createTaskApiController({ root: join(fx.dir, 'jobs'), profiles: join(fx.dir, 'profiles'), token: 'api-token', modelPool,
    brokerFactory: async options => {
      handlers.push(options.hostToolHandler);
      const broker = await openTaskBroker({ ...options, socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\resume-' + randomUUID() : options.socketPath,
        fetchImpl: async () => Response.json({ usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }) });
      brokers.push(broker);
      return broker;
    }, ...extra }, docker);
  await new Promise(accept => controller.server.listen(0, '127.0.0.1', accept));
  t.after(async () => { controller.server.closeAllConnections(); await new Promise(accept => controller.server.close(accept)); await controller.close(); });
  const request = (path, body, options = {}) => fetch('http://127.0.0.1:' + controller.server.address().port + path,
    { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), headers: { Authorization: 'Bearer api-token' }, ...options });
  const submit = (input = {}) => request('/v1/tasks', { profile: 'reviewer', prompt: 'Review original prompt', pause_on_limit: true, ...input });
  async function finish(job, status = 'paused') {
    await writeFile(join(controller.jobs.protocolDir(job.id), 'result.json'), JSON.stringify({ status, checkpoint_ref: randomUUID(), steps: 2 }));
    container = { status: 'exited', exitCode: 0 };
    return controller.jobs.get(job.id);
  }
  return { ...fx, ...controller, launches, brokers, handlers, request, submit, finish, docker,
    changeImage: id => { imageId = id; } };
}

function socketCall(broker, body = {}, grant = broker.localGrant, path = '/tools/call') {
  return new Promise((accept, reject) => {
    const request = httpRequest({ socketPath: broker.socketPath, path, method: 'POST', headers: { Authorization: 'Bearer ' + grant } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => accept({ status: response.statusCode, text: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

const tool = { name: 'lookup', description: '查询业务记录', parameters: { type: 'object' }, webhook_url: 'https://business.example/lookup' };

for (const [status, body] of [[401, { secret: 'private' }], [400, { message: '' }], [403, ['private']], [502, 'private']]) {
  test('JSON webhook errors without a permitted message use a fixed fallback for HTTP ' + status, async t => {
    const { dir } = await fixture(t);
    const { HostToolLedger } = await import('../dist/task-api/host-tools.js');
    const ledger = await HostToolLedger.open(dir);
    const result = await ledger.call({ call_id: 'safe-error', tool: 'lookup', arguments: {} }, new AbortController().signal, {
      taskId: 'task-id', policies: [{ ...tool, timeout_ms: 30000, max_calls: 1, side_effect: 'readonly' }],
      fetchImpl: async () => Response.json(body, { status }),
    });
    assert.equal(result.body.message, 'Host tool webhook returned HTTP ' + status);
    assert.doesNotMatch(await readFile(join(dir, 'host-tool-ledger.json'), 'utf8'), /private|secret/);
  });
}
const modelPool = { has: alias => alias === 'primary', resolve: alias => ({ alias, provider: 'openai', model: 'upstream', baseURL: 'https://model.example/v1', apiKey: 'upstream-secret' }) };
async function fixture(t, policy = {}, task = { tool_selection: { tool_ids: ['read'] } }) {
  await mkdir('.cache', { recursive: true });
  const scratch = await mkdtempDisposable(resolve('.cache/host-resume-'));
  t.after(() => scratch.remove());
  const profile = join(scratch.path, 'profiles', 'reviewer');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({ task }));
  const savePolicy = data => writeFile(profile + '.control.json', JSON.stringify({ default_model: 'primary', ...data }));
  await savePolicy(policy);
  return { dir: scratch.path, profile, savePolicy };
}

test('private host policies expose only selected schemas and an explicit matching tool grant', async t => {
  const { profile } = await fixture(t, { host_tools: [tool] });
  const loaded = await loadTaskProfile(profile, 'Review', { modelPool });
  assert.deepEqual(loaded.taskConfig.task.tool_selection.tool_ids, ['read', 'lookup']);
  assert.deepEqual(loaded.taskConfig.task.host_tools, [{ name: 'lookup', description: tool.description, parameters: tool.parameters }]);
  assert.doesNotMatch(JSON.stringify(loaded.taskConfig), /webhook_url|business.example|side_effect|max_calls/);
  const narrowed = await loadTaskProfile(profile, 'Review', { modelPool, overrides: { tool_ids: ['read'] } });
  assert.equal(narrowed.taskConfig.task.host_tools, undefined);
});

test('a durable private ledger replays completed calls after reopening without forwarding twice', async t => {
  const { dir } = await fixture(t);
  const { HostToolLedger } = await import('../dist/task-api/host-tools.js');
  const ledger = await HostToolLedger.open(dir);
  let calls = 0;
  const options = { taskId: 'task-id', policies: [{ ...tool, timeout_ms: 30000, max_calls: 50, side_effect: 'mutating' }],
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, tool.webhook_url);
      assert.equal(init.redirect, 'error');
      assert.deepEqual(JSON.parse(init.body), { task_id: 'task-id', call_id: 'call:1', tool: 'lookup', arguments: { key: 1 } });
      const disk = JSON.parse(await readFile(join(dir, 'host-tool-ledger.json'), 'utf8'));
      assert.equal(disk.entries['call:1'].status, 'started');
      return Response.json({ result: 'found' });
    } };
  const body = { call_id: 'call:1', tool: 'lookup', arguments: { key: 1 } };
  const first = await ledger.call(body, new AbortController().signal, options);
  const reopened = await HostToolLedger.open(dir);
  assert.deepEqual(await reopened.call(body, new AbortController().signal, options), first);
  assert.deepEqual(first, { status: 200, body: { result: 'found' } });
  assert.equal(calls, 1);
  assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.tmp')), []);
  if (process.platform !== 'win32') assert.equal((await lstat(join(dir, 'host-tool-ledger.json'))).mode & 0o777, 0o600);
});

test('broker host route enforces authorization, body bounds and revoke without model accounting', async t => {
  const { dir } = await fixture(t);
  const calls = [];
  const broker = await openTaskBroker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\host-' + randomUUID() : join(dir, 'model.sock'),
    upstream: modelPool.resolve('primary'), hostToolHandler: async (body, signal) => {
      calls.push(body);
      assert.equal(signal.aborted, false);
      return { status: 422, body: { error_code: 'business_rule', retryable: false } };
    } });
  t.after(() => broker.close());
  assert.equal((await socketCall(broker, {}, 'wrong')).status, 401);
  assert.equal((await socketCall(broker, 'x'.repeat(256 * 1024 + 1))).status, 413);
  const invalid = await socketCall(broker, '[]');
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.text).error_code, 'invalid_tool_call');
  const result = await socketCall(broker, { call_id: 'native' });
  assert.equal(result.status, 422);
  assert.equal(JSON.parse(result.text).error_code, 'business_rule');
  assert.deepEqual(calls, [{ call_id: 'native' }]);
  assert.equal(broker.snapshotUsage().model_requests, 0);
  broker.revoke();
  assert.equal((await socketCall(broker)).status, 401);
});

test('checkpoint pause is opt in and accepts only explicit local tool grants with a broker', async t => {
  const { parseTaskInput, parseResumeInput } = await import('../dist/task-api/inputs.js');
  const { profile, savePolicy } = await fixture(t);
  const input = parseTaskInput({ profile: 'reviewer', prompt: 'Run', pause_on_limit: true });
  await assert.rejects(loadTaskProfile(profile, input.prompt, { modelPool, overrides: input }), { status: 403 });
  await savePolicy({ allow_pause_on_limit: true });
  assert.equal((await loadTaskProfile(profile, input.prompt, { modelPool, overrides: input })).pauseOnLimit, true);
  assert.deepEqual(parseResumeInput(undefined), {});
  assert.deepEqual(parseResumeInput({ recursion_limit: 4, timeout_ms: 1000, model: 'primary' }), { recursion_limit: 4, timeout_ms: 1000, model: 'primary' });
  assert.throws(() => parseResumeInput({ tool_ids: [] }), { status: 400 });
  assert.throws(() => parseTaskInput({ profile: 'reviewer', prompt: 'Run', pause_on_limit: 'true' }), { status: 400 });
});

test('authorized HTTP pause overrides fail in the public task template', async t => {
  const { profile } = await fixture(t, { allow_pause_on_limit: true }, { tool_selection: { tool_ids: ['read'] }, on_step_limit: 'fail' });
  const loaded = await loadTaskProfile(profile, 'Review', { modelPool, overrides: { pause_on_limit: true } });
  assert.equal(loaded.pauseOnLimit, true);
  assert.equal(loaded.taskConfig.task.on_step_limit, 'pause');
});

test('Docker grants host bridge and checkpoint flags only when requested and validates resume UUID', async () => {
  const { buildDockerRunArgs } = await import('../dist/task-api/docker.js');
  const launch = { id: randomUUID(), workspace: '/work', profile: '/profile', config: '/task.json', protocolDir: '/control' };
  const session = randomUUID();
  const args = buildDockerRunArgs('image', undefined, {}, { ...launch, hostToolsEnabled: true, pauseOnLimit: true, resumeSession: session });
  assert.ok(args.includes('DIAGENT_TASK_HOST_TOOL_BRIDGE=true'));
  assert.ok(args.includes('DIAGENT_TASK_PAUSE_ON_LIMIT=true'));
  assert.ok(args.includes('DIAGENT_TASK_RESUME_SESSION=' + session));
  assert.doesNotMatch(buildDockerRunArgs('image', undefined, {}, launch).join(' '), /HOST_TOOL_BRIDGE|PAUSE_ON_LIMIT|RESUME_SESSION/);
  assert.throws(() => buildDockerRunArgs('image', undefined, {}, { ...launch, resumeSession: 'invalid' }), { status: 500 });
});

test('HTTP resume keeps the task identity, rotates the grant, pins the image and accumulates segment usage', async t => {
  const fx = await apiFixture(t, { host_tools: [tool] });
  const response = await fx.submit({ recursion_limit: 2 });
  assert.equal(response.status, 202, await response.clone().text());
  const job = await response.json();
  assert.equal(job.pause_on_limit, true);
  assert.equal(fx.launches[0].pauseOnLimit, true);
  assert.equal(fx.launches[0].hostToolsEnabled, true);
  await socketCall(fx.brokers[0], {}, fx.brokers[0].localGrant, '/v1/chat/completions');
  const paused = await fx.finish(job);
  const resumed = await fx.request('/v1/tasks/' + job.id + '/resume', { recursion_limit: 4 });
  assert.equal(resumed.status, 202, await resumed.clone().text());
  assert.equal(resumed.headers.get('location'), '/v1/tasks/' + job.id);
  assert.equal((await resumed.json()).id, job.id);
  assert.equal(fx.launches[1].resumeSession, paused.checkpoint_ref);
  assert.notEqual(fx.brokers[0].localGrant, fx.brokers[1].localGrant);
  const config = JSON.parse(await readFile(fx.launches[1].config, 'utf8'));
  assert.equal(config.task.task, 'Review original prompt');
  assert.equal(config.task.recursion_limit, 4);
  await socketCall(fx.brokers[1], {}, fx.brokers[1].localGrant, '/v1/chat/completions');
  assert.deepEqual((await fx.finish(job, 'completed')).usage, { model_requests: 2, prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 });
  const stateText = await readFile(join(fx.dir, 'jobs', job.id, 'state.json'), 'utf8');
  assert.doesNotMatch(stateText, /upstream-secret|webhook_url|business.example/);
  assert.equal(JSON.parse(stateText).imageId, 'sha256:' + 'a'.repeat(64));
});

for (const invalid of [
  { unknown: true }, { name: 'read' }, { name: 'Upper' }, { name: 'x'.repeat(65) }, { description: '' },
  { description: 'x'.repeat(4097) }, { parameters: [] }, { parameters: { type: 'string' } },
  { parameters: { type: 'object', description: 'x'.repeat(65536) } },
  { webhook_url: 'https://user:secret@business.example' }, { webhook_url: 'https://business.example/?key=x' },
  { webhook_url: 'https://business.example/#x' }, { webhook_url: 'file:///secret' },
  { auth_header_name: 'Content-Type' }, { auth_header_name: 'COOKIE' }, { auth_header_name: 'bad\r\nheader' },
  { auth_header_env: 'BAD-NAME' }, { timeout_ms: 999 }, { timeout_ms: 300001 }, { timeout_ms: 1.5 },
  { max_calls: 0 }, { max_calls: 1001 }, { side_effect: 'unsafe' }, { timeout_ms: null }, { max_calls: null }, { side_effect: null },
]) test('private host policy rejects ' + JSON.stringify(invalid).slice(0, 110), async t => {
  const { profile } = await fixture(t, { host_tools: [{ ...tool, ...invalid }] });
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool }), { status: 500 });
});

for (const tools of [[tool, tool], Array(33).fill(tool), {}]) test('private host policy rejects duplicate, excessive or non-array definitions ' + (Array.isArray(tools) ? tools.length : 'object'), async t => {
  const { profile } = await fixture(t, { host_tools: tools });
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool }), { status: 500 });
});

test('public host configuration and named subagents fail closed', async t => {
  const publicFx = await fixture(t, {}, { host_tools: [] });
  await assert.rejects(loadTaskProfile(publicFx.profile, 'Run', { modelPool }), { status: 500, message: 'Configure host_tools in the private profile policy, not agent-task.json' });
  const subFx = await fixture(t, { host_tools: [tool] }, { subagents: [{ name: 'writer' }] });
  await assert.rejects(loadTaskProfile(subFx.profile, 'Run', { modelPool }), { status: 500 });
});

test('open host profiles explicitly select their default local tools and support narrowing', async t => {
  const { profile } = await fixture(t, { host_tools: [tool] }, {});
  const loaded = await loadTaskProfile(profile, 'Run', { modelPool });
  assert.deepEqual(loaded.taskConfig.task.tool_selection.tool_ids, ['shell', 'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'lookup']);
  const only = await loadTaskProfile(profile, 'Run', { modelPool, overrides: { tool_ids: ['lookup'] } });
  assert.deepEqual(only.taskConfig.task.tool_selection.tool_ids, ['lookup']);
});

async function ledgerFixture(t, policy = {}, fetchImpl = async () => Response.json({ result: 'ok' }), env = {}) {
  const { dir } = await fixture(t);
  const { HostToolLedger } = await import('../dist/task-api/host-tools.js');
  const policies = [{ ...tool, timeout_ms: 1000, max_calls: 2, side_effect: 'mutating', ...policy }];
  const options = { taskId: 'task-id', policies, fetchImpl, env };
  const ledger = await HostToolLedger.open(dir);
  return { dir, ledger, options, call: (body = {}, signal = new AbortController().signal) => ledger.call({ call_id: 'same', tool: 'lookup', arguments: {}, ...body }, signal, options),
    reopen: () => HostToolLedger.open(dir) };
}

for (const body of [{ call_id: '' }, { call_id: 'x'.repeat(129) }, { call_id: 'invalid space' }, { tool: 'read' }, { arguments: [] }, { arguments: null }, { unknown: 1 }]) {
  test('host calls reject malformed input ' + JSON.stringify(body), async t => {
    const fx = await ledgerFixture(t);
    const result = await fx.call(body);
    assert.equal(result.status, 400);
    assert.equal(result.body.error_code, 'invalid_tool_call');
    await assert.rejects(readFile(join(fx.dir, 'host-tool-ledger.json')), { code: 'ENOENT' });
  });
}

test('same native call id cannot be reused for another approved tool', async t => {
  const fx = await ledgerFixture(t);
  fx.options.policies.push({ ...fx.options.policies[0], name: 'other' });
  await fx.call();
  assert.equal((await fx.call({ tool: 'other' })).body.error_code, 'call_id_mismatch');
});

test('distinct calls share a durable per-tool quota while completed calls replay at the limit', async t => {
  const fx = await ledgerFixture(t, { max_calls: 1 });
  await fx.call();
  assert.equal((await fx.call()).status, 200);
  assert.equal((await fx.call({ call_id: 'next' })).body.error_code, 'host_tool_limit_exceeded');
  const reopened = await fx.reopen();
  assert.equal((await reopened.call({ call_id: 'another', tool: 'lookup', arguments: {} }, new AbortController().signal, fx.options)).status, 429);
});

test('in-flight duplicate calls are rejected and independent calls serialize quota reservations', async t => {
  let arrived;
  let release;
  const ready = new Promise(accept => { arrived = accept; });
  const response = new Promise(accept => { release = accept; });
  const fx = await ledgerFixture(t, { max_calls: 1 }, async () => { arrived(); return response; });
  const first = fx.call();
  await ready;
  assert.equal((await fx.call()).body.error_code, 'tool_call_in_progress');
  assert.equal((await fx.call({ call_id: 'other' })).status, 429);
  release(Response.json({ result: 'ok' }));
  assert.equal((await first).status, 200);
});

for (const side_effect of ['mutating', 'readonly']) test('network interruption retains started outcome and gates ' + side_effect + ' replay', async t => {
  const fx = await ledgerFixture(t, { side_effect, max_calls: 1 }, async () => { throw new TypeError('private network details'); });
  const result = await fx.call();
  assert.equal(result.status, 502);
  assert.equal(result.body.retryable, side_effect === 'readonly');
  const reopened = await fx.reopen();
  const replay = await reopened.call({ call_id: 'same', tool: 'lookup', arguments: {} }, new AbortController().signal,
    { ...fx.options, fetchImpl: async () => Response.json({ result: 'recovered' }) });
  assert.equal(replay.status, side_effect === 'readonly' ? 200 : 409);
  assert.equal(replay.body.error_code, side_effect === 'readonly' ? undefined : 'tool_outcome_unknown');
});

for (const credential of [undefined, '', 'bad\r\nvalue', '中文']) test('missing or invalid host credential fails before durable reservation ' + JSON.stringify(credential), async t => {
  const fx = await ledgerFixture(t, { auth_header_env: 'HOST_KEY' }, undefined, { HOST_KEY: credential });
  assert.equal((await fx.call()).body.error_code, 'host_tool_misconfigured');
  await assert.rejects(readFile(join(fx.dir, 'host-tool-ledger.json')), { code: 'ENOENT' });
});

test('host credentials are resolved at invocation and never persisted', async t => {
  const env = { HOST_KEY: 'old' };
  const fx = await ledgerFixture(t, { auth_header_env: 'HOST_KEY', auth_header_name: 'X-Business-Key' }, async (_url, init) => {
    assert.equal(init.headers['X-Business-Key'], 'fresh-secret');
    return Response.json({ result: 'ok' });
  }, env);
  env.HOST_KEY = 'fresh-secret';
  assert.equal((await fx.call()).status, 200);
  assert.doesNotMatch(await readFile(join(fx.dir, 'host-tool-ledger.json'), 'utf8'), /fresh-secret|HOST_KEY|webhook/);
});

for (const [status, payload, expected] of [
  [200, { result: 'valid' }, 200], [200, { result: '中'.repeat(22000) }, 502], [200, { result: 5 }, 502],
  [200, [], 502], [201, { result: 'unexpected' }, 502],
  [400, { error_code: 'invalid_record', detail: 'bad\nrecord', recovery: 'fix\rrecord', retryable: true, secret: 'discard' }, 400],
  [401, { message: 'expired' }, 401], [403, { message: 'denied' }, 403], [429, { message: 'capacity' }, 429],
  [500, { error_code: 'x'.repeat(129), hint: 'x'.repeat(500), message: 'x'.repeat(500) }, 500],
]) test('Webhook responses are bounded, structured and replayed for HTTP ' + status + ' payload ' + JSON.stringify(payload).slice(0, 80), async t => {
  let calls = 0;
  const fx = await ledgerFixture(t, {}, async () => { calls++; return Response.json(payload, { status }); });
  const result = await fx.call();
  assert.equal(result.status, expected);
  assert.deepEqual(await fx.call(), result);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(result.body), /discard|\\[nr]/);
  assert.ok((result.body.message?.length ?? 0) <= 320);
  assert.ok((result.body.hint?.length ?? 0) <= 320);
});

test('non-JSON upstream errors retain only bounded sanitized text', async t => {
  const fx = await ledgerFixture(t, {}, async () => new Response('upstream\r\n' + 'x'.repeat(1000), { status: 503 }));
  const result = await fx.call();
  assert.equal(result.status, 503);
  assert.equal(result.body.error_code, 'host_tool_http_error');
  assert.equal(result.body.message.length, 320);
  assert.doesNotMatch(result.body.message, /[\r\n]/);
});

test('oversized webhook streams are cancelled and mutating outcomes remain unknown', async t => {
  let cancelled = false;
  const fx = await ledgerFixture(t, {}, async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); }, cancel() { cancelled = true; },
  })));
  assert.equal((await fx.call()).body.error_code, 'host_tool_response_too_large');
  assert.equal(cancelled, true);
  assert.equal((await fx.call()).body.error_code, 'tool_outcome_unknown');
});

test('aborting a pending webhook leaves a durable mutating started entry', async t => {
  let arrived;
  const ready = new Promise(accept => { arrived = accept; });
  const fx = await ledgerFixture(t, {}, async (_url, init) => {
    arrived();
    return new Promise((_accept, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  });
  const abort = new AbortController();
  const pending = fx.call({}, abort.signal);
  await ready;
  abort.abort();
  assert.equal((await pending).status, 499);
  const reopened = await fx.reopen();
  assert.equal((await reopened.call({ call_id: 'same', tool: 'lookup', arguments: {} }, new AbortController().signal, fx.options)).body.error_code, 'tool_outcome_unknown');
});

test('corrupt and linked private ledgers fail closed', async t => {
  const fx = await ledgerFixture(t);
  const path = join(fx.dir, 'host-tool-ledger.json');
  await writeFile(path, '{broken');
  await assert.rejects(fx.reopen());
  await writeFile(path, JSON.stringify({ version: 1, entries: { invalid: { status: 'completed' } } }));
  await assert.rejects(fx.reopen());
  await writeFile(path, JSON.stringify({ version: 1, entries: {} }));
  await link(path, join(fx.dir, 'linked.json'));
  await assert.rejects(fx.reopen(), /ledger file/);
});

test('broker close drains pending host writes before a new segment can open its ledger', async t => {
  const { dir } = await fixture(t);
  let arrived;
  let release;
  const ready = new Promise(accept => { arrived = accept; });
  const gate = new Promise(accept => { release = accept; });
  const broker = await openTaskBroker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\drain-' + randomUUID() : join(dir, 'model.sock'),
    upstream: modelPool.resolve('primary'), hostToolHandler: async () => {
      arrived();
      await gate;
      await writeFile(join(dir, 'handler-finished'), 'durable');
      return { status: 200, body: { result: 'ok' } };
    } });
  t.after(() => broker.close());
  const request = socketCall(broker).catch(() => undefined);
  await ready;
  const closing = broker.close();
  let finishedBeforeClose;
  const checked = closing.then(async () => {
    finishedBeforeClose = await readFile(join(dir, 'handler-finished'), 'utf8').catch(() => undefined);
  });
  await request;
  // 用文件 I/O 给已关闭连接的回调执行机会，不依赖固定等待时长。
  await readFile(join(dir, 'profiles', 'reviewer.control.json'));
  release();
  await checked;
  assert.equal(finishedBeforeClose, 'durable');
});

test('resume clears previous segment streams before the replacement container initializes', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  const protocol = fx.jobs.protocolDir(job.id);
  await writeFile(join(protocol, 'events.ndjson'), '{"seq":50,"type":"finished"}\n');
  await writeFile(join(protocol, 'trace.ndjson'), '{"seq":70,"type":"finished"}\n');
  await fx.finish(job);
  const response = await fx.request('/v1/tasks/' + job.id + '/resume');
  assert.equal(response.status, 202);
  const trace = await fx.request('/v1/tasks/' + job.id + '/trace', undefined, { method: 'GET' });
  assert.equal(await trace.text(), '');
  await assert.rejects(readFile(join(protocol, 'result.json')), { code: 'ENOENT' });
});

for (const [body, status] of [[{ recursion_limit: 0 }, 400], [{ timeout_ms: 999 }, 400], [{ timeout_ms: 2147483648 }, 400],
  [{ model: 'bad alias' }, 400], [{ model: null }, 400], [{ model: { model: 'x', base_url: 'https://x/?secret=x' } }, 400],
  [{ tool_ids: [] }, 400], [{ pause_on_limit: true }, 400], [{ recursion_limit: 101 }, 403], [{ timeout_ms: 1800001 }, 403]]) {
  test('resume request enforces types, allowed keys and current bounds ' + JSON.stringify(body), async t => {
    const fx = await apiFixture(t);
    const job = await (await fx.submit()).json();
    await fx.finish(job);
    assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', body)).status, status);
    assert.equal(fx.launches.length, 1);
  });
}

test('resume requires auth, a valid task UUID and a paused resumable state', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', {}, { headers: {} })).status, 401);
  assert.equal((await fx.request('/v1/tasks/invalid/resume', {})).status, 404);
  assert.equal((await fx.request('/v1/tasks/' + randomUUID() + '/resume', {})).status, 404);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume/extra', {})).status, 404);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', {})).status, 409);
  await fx.finish(job, 'completed');
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', {})).status, 409);
});

test('resume accepts an empty body and rejects malformed or oversized bodies', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', undefined, { body: '{bad' })).status, 400);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', undefined, { body: 'x'.repeat(1024 * 1024 + 1) })).status, 413);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 202);
});

test('request-scoped overrides require a fresh grant on every resumed segment without persisting secrets', async t => {
  const fx = await apiFixture(t, { allow_model_override: true, allowed_models: ['primary'] });
  const job = await (await fx.submit({ model: { model: 'custom', base_url: 'https://override.example/v1', api_key: 'request-secret' } })).json();
  await fx.finish(job);
  const missing = await fx.request('/v1/tasks/' + job.id + '/resume');
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).detail, /fresh model grant/);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', { model: 'primary' })).status, 202);
  await fx.finish(job);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 202);
  const dir = join(fx.dir, 'jobs', job.id);
  assert.doesNotMatch(await readFile(join(dir, 'state.json'), 'utf8'), /request-secret|override.example|upstream-secret/);
  assert.doesNotMatch(await readFile(join(dir, 'task.json'), 'utf8'), /request-secret|override.example|upstream-secret/);
});

for (const kind of ['id', 'name', 'unavailable', 'inspector_removed']) test('resume refuses changed or unverifiable original image ' + kind, async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  if (kind === 'id') fx.changeImage('sha256:' + 'b'.repeat(64));
  if (kind === 'name') await fx.savePolicy({ image: 'different-image', allow_pause_on_limit: true });
  if (kind === 'unavailable') fx.docker.inspectImageId = async () => { throw new Error('Docker unavailable'); };
  if (kind === 'inspector_removed') delete fx.docker.inspectImageId;
  const response = await fx.request('/v1/tasks/' + job.id + '/resume');
  assert.equal(response.status, 409);
  assert.match((await response.json()).detail, /image changed/);
  assert.equal(fx.launches.length, 1);
});

for (const policy of [{ allow_pause_on_limit: false }, { max_recursion_limit: 1 }, { allowed_models: [] }, { host_tools: [] }]) {
  test('resume rechecks current private policy ' + JSON.stringify(policy), async t => {
    const fx = await apiFixture(t, { host_tools: [tool] });
    const job = await (await fx.submit({ recursion_limit: 2 })).json();
    await fx.finish(job);
    await fx.savePolicy({ image: 'task-image', allow_pause_on_limit: true, host_tools: [tool], ...policy });
    assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 403);
    assert.equal(fx.launches.length, 1);
  });
}

test('pause rejects open profiles, nonlocal tools, subagents and disabled broker', async t => {
  const open = await fixture(t, { allow_pause_on_limit: true }, {});
  await assert.rejects(loadTaskProfile(open.profile, 'Run', { modelPool, overrides: { pause_on_limit: true } }), { status: 400 });
  const nonlocal = await fixture(t, { allow_pause_on_limit: true }, { tool_selection: { tool_ids: ['publish_event'] } });
  await assert.rejects(loadTaskProfile(nonlocal.profile, 'Run', { modelPool, overrides: { pause_on_limit: true } }), { status: 400 });
  const sub = await fixture(t, { allow_pause_on_limit: true }, { tool_selection: { tool_ids: [] }, subagents: [{ name: 'writer', description: 'Write', prompt: 'Write', tool_selection: { tool_ids: [] } }] });
  await assert.rejects(loadTaskProfile(sub.profile, 'Run', { modelPool, overrides: { pause_on_limit: true } }), { status: 400 });
  const fx = await apiFixture(t, { host_tools: [tool] }, { enableBroker: false });
  assert.equal((await fx.submit()).status, 500);
  assert.equal(fx.launches.length, 0);
});

test('resume reopens the private ledger with completed and unknown mutating calls intact', async t => {
  const fx = await apiFixture(t, { host_tools: [tool] });
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  const dir = join(fx.dir, 'jobs', job.id);
  const { HostToolLedger, parseHostToolPolicies } = await import('../dist/task-api/host-tools.js');
  const ledger = await HostToolLedger.open(dir);
  const options = { taskId: job.id, policies: parseHostToolPolicies([tool]), fetchImpl: async () => Response.json({ result: 'saved-result' }) };
  await ledger.call({ call_id: 'completed', tool: 'lookup', arguments: {} }, new AbortController().signal, options);
  await ledger.call({ call_id: 'uncertain', tool: 'lookup', arguments: {} }, new AbortController().signal,
    { ...options, fetchImpl: async () => { throw new Error('interrupted'); } });
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 202);
  const replay = await fx.handlers[1]({ call_id: 'completed', tool: 'lookup', arguments: {} }, new AbortController().signal);
  assert.deepEqual(replay, { status: 200, body: { result: 'saved-result' } });
  const unknown = await fx.handlers[1]({ call_id: 'uncertain', tool: 'lookup', arguments: {} }, new AbortController().signal);
  assert.equal(unknown.body.error_code, 'tool_outcome_unknown');
  await assert.rejects(readFile(join(fx.jobs.protocolDir(job.id), 'host-tool-ledger.json')), { code: 'ENOENT' });
});

test('concurrent resumes reserve only one replacement container', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  const responses = await Promise.all([fx.request('/v1/tasks/' + job.id + '/resume'), fx.request('/v1/tasks/' + job.id + '/resume')]);
  assert.deepEqual(responses.map(response => response.status).sort(), [202, 409]);
  assert.equal(fx.launches.length, 2);
});

test('resume respects concurrency slots already occupied by another task', async t => {
  const fx = await apiFixture(t, {}, { maxConcurrency: 1 });
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  assert.equal((await fx.submit()).status, 202);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 429);
  assert.equal(fx.launches.length, 2);
});

test('cancel waits for a resumed launch and includes previous segment usage once', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await socketCall(fx.brokers[0], {}, fx.brokers[0].localGrant, '/v1/chat/completions');
  await fx.finish(job);
  let arrived;
  let release;
  const ready = new Promise(accept => { arrived = accept; });
  const gate = new Promise(accept => { release = accept; });
  fx.docker.start = async launch => { fx.launches.push(launch); arrived(); await gate; };
  const resuming = fx.request('/v1/tasks/' + job.id + '/resume');
  await ready;
  const cancelling = fx.request('/v1/tasks/' + job.id, undefined, { method: 'DELETE' });
  release();
  assert.equal((await resuming).status, 202);
  const cancelled = await (await cancelling).json();
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.usage, { model_requests: 1, prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  assert.equal(fx.jobs.activeCount(), 0);
});

for (const side_effect of ['readonly', 'mutating']) test('webhook timeout preserves unknown outcome for ' + side_effect, async t => {
  const fx = await ledgerFixture(t, { side_effect }, async (_url, init) => new Promise((_accept, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }));
  const result = await fx.call();
  assert.equal(result.status, 504);
  assert.equal(result.body.error_code, 'host_tool_timeout');
  assert.equal(result.body.retryable, side_effect === 'readonly');
  assert.equal(JSON.parse(await readFile(join(fx.dir, 'host-tool-ledger.json'), 'utf8')).entries.same.status, 'started');
});

test('ledger persistence failure prevents external invocation and removes its temporary file', async t => {
  const fx = await ledgerFixture(t, {}, async () => assert.fail('Webhook must not run before durable reservation'));
  await mkdir(join(fx.dir, 'host-tool-ledger.json'));
  await assert.rejects(fx.call());
  assert.deepEqual((await readdir(fx.dir)).filter(name => name.endsWith('.tmp')), []);
});

test('checkpoint pause on an open host profile still requires an explicit caller tool grant', async t => {
  const { profile } = await fixture(t, { host_tools: [tool], allow_pause_on_limit: true }, {});
  await assert.rejects(loadTaskProfile(profile, 'Run', { modelPool, overrides: { pause_on_limit: true } }), { status: 400 });
  const loaded = await loadTaskProfile(profile, 'Run', { modelPool, overrides: { pause_on_limit: true, tool_ids: ['lookup'] } });
  assert.equal(loaded.pauseOnLimit, true);
});

test('ledger reopen rejects malformed completed payloads and unknown persisted fields', async t => {
  const fx = await ledgerFixture(t);
  const path = join(fx.dir, 'host-tool-ledger.json');
  const entry = { call_id: 'saved', tool: 'lookup', side_effect: 'mutating', status: 'completed',
    started_at: new Date().toISOString(), finished_at: new Date().toISOString(), http_status: 200, body: { result: 42 } };
  await writeFile(path, JSON.stringify({ version: 1, entries: { saved: entry } }));
  await assert.rejects(fx.reopen(), /ledger entry/);
  await writeFile(path, JSON.stringify({ version: 1, entries: { saved: { ...entry, body: { result: 'ok' }, unexpected: true } } }));
  await assert.rejects(fx.reopen(), /ledger entry/);
});

test('inline model resume preserves its original alias when the profile default changes', async t => {
  const fx = await apiFixture(t, { default_model: undefined });
  const path = join(fx.profile, 'agent-task.json');
  const template = { task: { tool_selection: { tool_ids: ['read'] } }, models: { default_model: 'inline-original', models: {
    'inline-original': { provider: 'openai', model: 'original', base_url: 'https://original.example/v1' },
    'inline-new': { provider: 'openai', model: 'new', base_url: 'https://new.example/v1' },
  } } };
  await writeFile(path, JSON.stringify(template));
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  template.models.default_model = 'inline-new';
  await writeFile(path, JSON.stringify(template));
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume')).status, 202);
  assert.equal(JSON.parse(await readFile(fx.launches[1].config, 'utf8')).models.default_model, 'inline-original');
});

test('fresh override objects obey current policy on resume and never persist upstream credentials', async t => {
  const fx = await apiFixture(t, { allow_model_override: true });
  const model = { model: 'private', base_url: 'https://private.example/v1', api_key: 'original-secret' };
  const job = await (await fx.submit({ model })).json();
  await fx.finish(job);
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', { model: { ...model, api_key: 'refreshed-secret' } })).status, 202);
  const state = await readFile(join(fx.dir, 'jobs', job.id, 'state.json'), 'utf8');
  const config = await readFile(fx.launches[1].config, 'utf8');
  assert.doesNotMatch(state + config, /original-secret|refreshed-secret|private.example/);
  await fx.finish(job);
  await fx.savePolicy({ image: 'task-image', allow_pause_on_limit: true, allow_model_override: false });
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/resume', { model })).status, 403);
});

test('paused tasks survive controller restart and a failed resumed segment preserves cumulative usage', async t => {
  const { TaskJobs } = await import('../dist/task-api/jobs.js');
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await socketCall(fx.brokers[0], {}, fx.brokers[0].localGrant, '/v1/chat/completions');
  await fx.finish(job);
  await fx.close();
  let resumedBroker;
  const restored = new TaskJobs(join(fx.dir, 'jobs'), join(fx.dir, 'profiles'), fx.docker, { modelPool,
    brokerFactory: async options => {
      resumedBroker = await openTaskBroker({ ...options, socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\restore-' + randomUUID() : options.socketPath,
        fetchImpl: async () => Response.json({ usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } }) });
      return resumedBroker;
    } });
  t.after(() => restored.close());
  await restored.reconcile();
  assert.equal((await restored.resume(job.id, { recursion_limit: 4 })).status, 'running');
  await socketCall(resumedBroker, {}, resumedBroker.localGrant, '/v1/chat/completions');
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 1 });
  const failed = await restored.get(job.id);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.usage, { model_requests: 2, prompt_tokens: 6, completion_tokens: 9, total_tokens: 15 });
  assert.equal((await restored.get(job.id)).usage.total_tokens, 15);
});

test('failed resumed launch cannot reuse the previous paused result', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await fx.finish(job);
  fx.docker.start = async () => { throw new Error('Docker launch failed'); };
  fx.docker.inspect = async () => undefined;
  const response = await fx.request('/v1/tasks/' + job.id + '/resume');
  assert.equal(response.status, 202);
  assert.equal((await response.json()).status, 'failed');
  assert.equal(fx.jobs.activeCount(), 0);
});

test('real Webhook forwarding does not follow redirects or retry business mutations', async t => {
  const received = [];
  const server = createServer((request, response) => {
    received.push(request.url);
    response.writeHead(307, { Location: '/target' }).end();
  });
  await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  t.after(() => { server.closeAllConnections(); return new Promise(accept => server.close(accept)); });
  const fx = await ledgerFixture(t, { webhook_url: 'http://127.0.0.1:' + server.address().port + '/webhook' }, fetch);
  assert.equal((await fx.call()).body.error_code, 'host_tool_unreachable');
  assert.equal((await fx.call()).body.error_code, 'tool_outcome_unknown');
  assert.deepEqual(received, ['/webhook']);
});

test('broker revoke aborts the business request and retains an unknown mutating outcome', async t => {
  const { dir } = await fixture(t);
  const { HostToolLedger, parseHostToolPolicies } = await import('../dist/task-api/host-tools.js');
  const ledger = await HostToolLedger.open(dir);
  let arrived;
  const ready = new Promise(accept => { arrived = accept; });
  const options = { taskId: 'task', policies: parseHostToolPolicies([tool]), fetchImpl: async (_url, init) => {
    arrived();
    return new Promise((_accept, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  } };
  const broker = await openTaskBroker({ socketPath: process.platform === 'win32' ? '\\\\.\\pipe\\revoke-' + randomUUID() : join(dir, 'model.sock'),
    upstream: modelPool.resolve('primary'), hostToolHandler: (body, signal) => ledger.call(body, signal, options) });
  t.after(() => broker.close());
  const pending = socketCall(broker, { call_id: 'revoked', tool: 'lookup', arguments: {} });
  await ready;
  broker.revoke();
  assert.equal((await pending).status, 499);
  await broker.close();
  const reopened = await HostToolLedger.open(dir);
  assert.equal((await reopened.call({ call_id: 'revoked', tool: 'lookup', arguments: {} }, new AbortController().signal, options)).body.error_code, 'tool_outcome_unknown');
});
