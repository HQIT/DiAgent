/** 控制平面通过真实 HTTP 与文件边界验证上传、策略、轨迹和取消。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, appendFile, readdir, link, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createTaskApiController } from '../dist/task-api/server.js';

async function fixture(run, extra = {}, policy = {}, task = {}) {
  await mkdir('.cache', { recursive: true });
  const dir = await mkdtemp(resolve('.cache/task-api-stream-'));
  const profiles = join(dir, 'profiles');
  await mkdir(join(profiles, 'reviewer'), { recursive: true });
  await writeFile(join(profiles, 'reviewer', 'agent-task.json'), JSON.stringify({
    models: { default_model: 'fixture', models: { fixture: { base_url: 'http://gateway/v1' } } },
    task: { tool_selection: { tool_ids: ['read'] }, ...task },
  }));
  await writeFile(join(profiles, 'reviewer.control.json'), JSON.stringify(policy));
  const launches = [];
  const removed = [];
  const stopped = [];
  const docker = { async start(launch) { launches.push(launch); }, async inspect() { return { status: 'running' }; },
    async stop(id, seconds) { stopped.push([id, seconds]); }, async remove(id) { removed.push(id); } };
  const controller = createTaskApiController({ root: join(dir, 'jobs'), profiles, token: 'test-api-token', ...extra }, docker);
  const { server, jobs } = controller;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = (path, options = {}) => fetch('http://127.0.0.1:' + server.address().port + path, {
    ...options, headers: { Authorization: 'Bearer test-api-token', ...options.headers },
  });
  const submit = (input = {}) => request('/v1/tasks', { method: 'POST', body: JSON.stringify({ profile: 'reviewer', prompt: 'Review', ...input }) });
  try { await run({ request, submit, jobs, dir, profiles, launches, stopped, removed, docker, controller }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await controller.close(); await rm(dir, { recursive: true, force: true }); }
}

test('default HTTP task budget remains 100 when the executor default increases', () => fixture(async ({ submit, launches }) => {
  assert.equal((await submit()).status, 202);
  const config = JSON.parse(await readFile(launches[0].config, 'utf8'));
  assert.equal(config.task.recursion_limit, 100);
}));

test('HTTP task without pause opt-in uses fail even when the public template requests pause', () => fixture(async ({ submit, launches }) => {
  const response = await submit();
  assert.equal(response.status, 202);
  assert.equal((await response.json()).pause_on_limit, undefined);
  const config = JSON.parse(await readFile(launches[0].config, 'utf8'));
  assert.equal(config.task.on_step_limit, 'fail');
  assert.equal(launches[0].pauseOnLimit, false);
}, {}, {}, { on_step_limit: 'pause' }));

test('request can narrow profile tools and budgets and persists trace defaults', () => fixture(async ({ submit, launches }) => {
  const response = await submit({ tool_ids: [], recursion_limit: 3, max_tool_rounds: 2, timeout_ms: 1000 });
  assert.equal(response.status, 202);
  const record = await response.json();
  assert.equal(record.trace_level, 'standard');
  assert.equal(record.trace_stream_tokens, false);
  const config = JSON.parse(await readFile(launches[0].config, 'utf8'));
  assert.deepEqual(config.task.tool_selection, { tool_ids: [] });
  assert.equal(config.task.recursion_limit, 3);
  assert.equal(config.task.max_tool_rounds, 2);
  assert.equal(launches[0].resources.timeoutMs, 1000);
}));

for (const [input, status] of [
  [{ tool_ids: ['write'] }, 403], [{ tool_ids: ['office'] }, 400], [{ tool_ids: ['read', 'read'] }, 400],
  [{ recursion_limit: 101 }, 403], [{ recursion_limit: 0 }, 400], [{ max_tool_rounds: 0.5 }, 400],
  [{ timeout_ms: 999 }, 400], [{ timeout_ms: 1_800_001 }, 403], [{ timeout_ms: 2_147_483_648 }, 400],
  [{ trace_level: 'verbose' }, 400], [{ trace_level: ['off'] }, 400], [{ trace_stream_tokens: 'true' }, 400],
  [{ trace_level: 'off', trace_stream_tokens: true }, 400], [{ image: 'worker' }, 400],
]) test('rejects invalid or escalating override ' + JSON.stringify(input), () => fixture(async ({ submit }) => {
  assert.equal((await submit(input)).status, status);
}));
for (const [policy, input, status] of [
  [{ max_trace_level: 'standard' }, { trace_level: 'full' }, 403],
  [{ allow_trace_stream_tokens: false }, { trace_stream_tokens: true }, 403],
  [{ max_recursion_limit: 4 }, { recursion_limit: 5 }, 403],
  [{ max_tool_rounds: 2 }, { max_tool_rounds: 3 }, 403],
  [{ max_trace_level: 'off' }, {}, 500],
  [{ default_trace_level: 'bad' }, {}, 500],
  [{ allow_trace_stream_tokens: 'true' }, {}, 500],
  [{ max_recursion_limit: 0 }, {}, 500],
  [{ unknown: true }, {}, 500],
]) test('enforces private policy ' + JSON.stringify(policy), () => fixture(async ({ submit }) => {
  assert.equal((await submit(input)).status, status);
}, {}, policy));

test('off disables inherited token streaming', () => fixture(async ({ submit }) => {
  const response = await submit({ trace_level: 'off' });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).trace_stream_tokens, false);
}, {}, { default_trace_stream_tokens: true }));

test('narrowing out root MCP removes the network grant', () => fixture(async ({ submit, launches, profiles }) => {
  await writeFile(join(profiles, 'reviewer', 'mcp.json'), JSON.stringify({ server: { transport: 'streamable-http', url: 'http://mcp' } }));
  assert.equal((await submit({ tool_ids: ['read'] })).status, 202);
  assert.equal(launches[0].networkEnabled, false);
  assert.equal(JSON.parse(await readFile(launches[0].config, 'utf8')).task.mcp_config_path, '');
}, {}, {}, { tool_selection: { tool_ids: ['read', 'mcp'] }, mcp_config_path: 'mcp.json' }));

test('multipart streams binary input into the launched workspace', () => fixture(async ({ request, launches }) => {
  const form = new FormData();
  form.append('payload', JSON.stringify({ profile: 'reviewer', prompt: 'Read binary', files: { 'note.txt': 'text' } }));
  const bytes = new Uint8Array([0, 255, 13, 10, 128, 65]);
  form.append('files', new Blob([bytes]), 'report.pdf');
  const response = await request('/v1/tasks', { method: 'POST', body: form });
  assert.equal(response.status, 202, await response.clone().text());
  assert.deepEqual(await readFile(join(launches[0].workspace, 'report.pdf')), Buffer.from(bytes));
  assert.equal(await readFile(join(launches[0].workspace, 'note.txt'), 'utf8'), 'text');
}));

test('cancel is idempotent, stops the container and releases its slot', () => fixture(async ({ submit, request, jobs, stopped, removed }) => {
  const job = await (await submit()).json();
  const response = await request('/v1/tasks/' + job.id, { method: 'DELETE' });
  assert.equal(response.status, 200);
  const cancelled = await response.json();
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error_code, 'cancelled');
  assert.equal(cancelled.error, 'Task cancelled by caller');
  assert.ok(cancelled.finished_at);
  assert.equal(jobs.activeCount(), 0);
  assert.deepEqual(stopped, [[job.id, 5]]);
  assert.deepEqual(removed, [job.id]);
  assert.deepEqual(await (await request('/v1/tasks/' + job.id, { method: 'DELETE' })).json(), cancelled);
  assert.equal(stopped.length, 1);
}));

test('terminal progress SSE replays after cursor and trace download filters lines', () => fixture(async ({ submit, request, launches, docker }) => {
  const job = await (await submit()).json();
  const progress = [{ seq: 1, type: 'started' }, { seq: 2, type: 'step_started' }, { seq: 3, type: 'finished' }];
  const trace = [{ seq: 1, type: 'started' }, { seq: 2, type: 'assistant_message', data: { text: 'done' } }];
  await writeFile(join(launches[0].protocolDir, 'events.ndjson'), progress.map(JSON.stringify).join('\n') + '\n');
  await writeFile(join(launches[0].protocolDir, 'trace.ndjson'), trace.map(JSON.stringify).join('\n') + '\n');
  docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  const response = await request('/v1/tasks/' + job.id + '/events?after_seq=0', { headers: { 'Last-Event-ID': '1' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const text = await response.text();
  assert.match(text, /id: 2\nevent: step_started/);
  assert.match(text, /id: 3\nevent: finished/);
  assert.doesNotMatch(text, /id: 1|task_end/);
  const snapshot = await request('/v1/tasks/' + job.id + '/trace?after_seq=1&download=true');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get('content-disposition'), 'attachment; filename="trace-' + job.id + '.ndjson"');
  assert.deepEqual((await snapshot.text()).trim().split('\n').map(JSON.parse), [trace[1]]);
}));

for (const query of ['events?view=bad', 'events?after_seq=-1', 'events?after_seq=1.5', 'trace?after_seq=no', 'events?after_seq=9007199254740992']) {
  test('rejects invalid stream query ' + query, () => fixture(async ({ submit, request }) => {
    const job = await (await submit()).json();
    assert.equal((await request('/v1/tasks/' + job.id + '/' + query)).status, 400);
  }));
}
for (const path of ['trace', 'events?view=trace']) test('disabled trace returns conflict at ' + path, () => fixture(async ({ submit, request }) => {
  const job = await (await submit({ trace_level: 'off' })).json();
  const response = await request('/v1/tasks/' + job.id + '/' + path);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).detail, 'Trace is disabled for this task');
}));

async function readUntil(reader, pattern) {
  let timer;
  const read = async () => {
    let text = '';
    while (!pattern.test(text)) {
      const part = await reader.read();
      if (part.done) throw new Error('SSE ended before expected event: ' + text);
      text += new TextDecoder().decode(part.value);
    }
    return text;
  };
  try { return await Promise.race([read(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SSE read deadline')), 4000); })]); }
  finally { clearTimeout(timer); }
}

test('live trace SSE emits keepalive, waits for a complete UTF-8 line and closes on cancel', () => fixture(async ({ submit, request, launches }) => {
  const job = await (await submit()).json();
  const response = await request('/v1/tasks/' + job.id + '/events?view=trace');
  const reader = response.body.getReader();
  await readUntil(reader, /: keepalive/);
  const bytes = Buffer.from(JSON.stringify({ seq: 1, type: 'assistant_delta', data: { text: '文🙂' } }) + '\n');
  const index = bytes.indexOf(Buffer.from('🙂')) + 2;
  await writeFile(join(launches[0].protocolDir, 'trace.ndjson'), bytes.subarray(0, index));
  const partial = await readUntil(reader, /: keepalive/);
  assert.doesNotMatch(partial, /assistant_delta/);
  await appendFile(join(launches[0].protocolDir, 'trace.ndjson'), bytes.subarray(index));
  const delta = await readUntil(reader, /event: assistant_delta/);
  assert.match(delta, /文🙂/);
  await request('/v1/tasks/' + job.id, { method: 'DELETE' });
  assert.match(await readUntil(reader, /event: task_end/), /"status":"cancelled"/);
  assert.equal((await reader.read()).done, true);
}, { sseKeepaliveMs: 20 }));

test('empty trace snapshot during start returns an empty body', () => fixture(async ({ submit, request }) => {
  const job = await (await submit()).json();
  const response = await request('/v1/tasks/' + job.id + '/trace');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
}));

test('trace rejects hardlinked files before sending headers', () => fixture(async ({ submit, request, launches, dir }) => {
  const job = await (await submit()).json();
  const target = join(dir, 'linked.ndjson');
  await writeFile(target, '{"seq":1,"type":"started"}\n');
  await link(target, join(launches[0].protocolDir, 'trace.ndjson'));
  assert.equal((await request('/v1/tasks/' + job.id + '/trace')).status, 500);
  assert.equal((await request('/v1/tasks/' + job.id + '/events?view=trace')).status, 500);
}));

for (const status of ['failed', 'paused', 'cancelled']) test('partial artifacts remain downloadable after ' + status, () => fixture(async ({ submit, request, launches, docker }) => {
  const job = await (await submit()).json();
  const output = join(launches[0].workspace, 'output', 'run-task');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'partial.pdf'), Buffer.from([0, 255, 128]));
  if (status === 'cancelled') await request('/v1/tasks/' + job.id, { method: 'DELETE' });
  else {
    await writeFile(join(launches[0].protocolDir, 'result.json'), JSON.stringify({ status }));
    docker.inspect = async () => ({ status: 'exited', exitCode: status === 'failed' ? 1 : 0 });
  }
  const response = await request('/v1/tasks/' + job.id + '/artifacts');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).artifacts[0].path, 'run-task/partial.pdf');
  const file = await request('/v1/tasks/' + job.id + '/artifacts/run-task/partial.pdf');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from([0, 255, 128]));
}));

test('failed stop persists recovery flags and holds the slot until retry', () => fixture(async ({ submit, jobs, docker, dir }) => {
  const job = await (await submit()).json();
  docker.stop = async () => { throw new Error('Docker unavailable'); };
  assert.equal((await jobs.cancel(job.id)).status, 'cancelled');
  assert.equal(jobs.activeCount(), 1);
  const stored = JSON.parse(await readFile(join(dir, 'jobs', job.id, 'state.json'), 'utf8'));
  assert.equal(stored.cleanupPending, true);
  assert.equal(stored.stopPending, true);
  docker.stop = async () => {};
  await jobs.get(job.id);
  assert.equal(jobs.activeCount(), 0);
  assert.equal(JSON.parse(await readFile(join(dir, 'jobs', job.id, 'state.json'), 'utf8')).cleanupPending, false);
}, { maxConcurrency: 1 }));

for (const [input, expected] of [[{ profile: 'missing' }, 404], [{ tool_ids: ['write'] }, 403], [{ image: 'worker' }, 400]]) {
  test('multipart submission error ' + expected + ' removes all staging files', () => fixture(async ({ request, dir }) => {
    const form = new FormData();
    form.append('payload', JSON.stringify({ profile: 'reviewer', prompt: 'Read', ...input }));
    form.append('file', new Blob(['binary']), 'a.pdf');
    assert.equal((await request('/v1/tasks', { method: 'POST', body: form })).status, expected);
    assert.deepEqual(await readdir(join(dir, 'jobs', '.uploads')), []);
  }));
}

test('cancel proceeds after a queued status refresh fails', () => fixture(async ({ submit, jobs, docker, stopped }) => {
  const job = await (await submit()).json();
  const entered = Promise.withResolvers();
  const inspected = Promise.withResolvers();
  docker.inspect = async () => { entered.resolve(); return inspected.promise; };
  const get = jobs.get(job.id);
  await entered.promise;
  const cancelled = jobs.cancel(job.id);
  inspected.reject(new Error('Docker unavailable'));
  await assert.rejects(get, { status: 503 });
  assert.equal((await cancelled).status, 'cancelled');
  assert.deepEqual(stopped, [[job.id, 5]]);
}));

test('cancel waits for container launch and concurrent polls share cancellation', () => fixture(async ({ submit, jobs, docker, removed }) => {
  const entered = Promise.withResolvers();
  const launched = Promise.withResolvers();
  const stopping = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  let stops = 0;
  docker.start = async launch => { entered.resolve(launch.id); await launched.promise; };
  docker.stop = async () => { stops += 1; stopping.resolve(); await stopped.promise; };
  const submitted = submit();
  const id = await entered.promise;
  const cancelled = jobs.cancel(id);
  assert.equal(stops, 0);
  launched.reject(new Error('Docker launch uncertain'));
  await stopping.promise;
  const polled = jobs.get(id);
  stopped.resolve();
  assert.equal((await cancelled).status, 'cancelled');
  assert.equal((await polled).status, 'cancelled');
  assert.equal((await submitted).status, 202);
  assert.equal(stops, 1);
  assert.deepEqual(removed, [id]);
}));

test('SSE keepalive continues while Docker status refresh is pending', () => fixture(async ({ submit, request, docker }) => {
  const job = await (await submit()).json();
  const response = await request('/v1/tasks/' + job.id + '/events');
  const reader = response.body.getReader();
  const entered = Promise.withResolvers();
  const inspected = Promise.withResolvers();
  docker.inspect = async () => { entered.resolve(); return inspected.promise; };
  await entered.promise;
  try { assert.match(await readUntil(reader, /: keepalive/), /: keepalive/); }
  finally { inspected.resolve({ status: 'running' }); await reader.cancel(); }
}, { sseKeepaliveMs: 600 }));

test('a child without MCP tools does not retain the network when root MCP is narrowed out', () => fixture(async ({ submit, launches, profiles }) => {
  await writeFile(join(profiles, 'reviewer', 'mcp.json'), JSON.stringify({ server: { transport: 'streamable-http', url: 'http://mcp' } }));
  assert.equal((await submit({ tool_ids: [] })).status, 202);
  assert.equal(launches[0].networkEnabled, false);
}, {}, {}, { tool_selection: { tool_ids: ['mcp'] }, mcp_config_path: 'mcp.json',
  subagents: [{ name: 'reviewer', description: 'Review', prompt: 'Review', tool_selection: { tool_ids: [] }, mcp_config_path: 'mcp.json' }] }));

test('cancellation revokes broker and persists usage before stopping Docker', () => {
  const usage = { model_requests: 2, prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
  let revoked = false;
  let closed = false;
  return fixture(async ({ submit, jobs, dir, docker }) => {
    const job = await (await submit()).json();
    docker.stop = async () => {
      assert.equal(revoked, true);
      assert.equal(closed, true);
      const stored = JSON.parse(await readFile(join(dir, 'jobs', job.id, 'state.json'), 'utf8'));
      assert.equal(stored.record.status, 'cancelled');
      assert.deepEqual(stored.record.usage, usage);
      assert.equal(stored.cleanupPending, true);
      assert.equal(stored.stopPending, true);
    };
    assert.deepEqual((await jobs.cancel(job.id)).usage, usage);
  }, {
    modelPool: { defaultModel: 'fixture', has: () => true, resolve: () => ({ alias: 'fixture', provider: 'openai', model: 'fixture', baseURL: 'http://model/v1' }) },
    brokerFactory: async options => ({ socketPath: options.socketPath, localGrant: 'local-grant', snapshotUsage: () => ({ ...usage }),
      revoke() { revoked = true; }, async close() { closed = true; } }),
  });
});

test('a stopped task releases the slot even if removal must be retried', () => fixture(async ({ submit, jobs, docker, dir }) => {
  const job = await (await submit()).json();
  docker.remove = async () => { throw new Error('Docker removal unavailable'); };
  await jobs.cancel(job.id);
  assert.equal(jobs.activeCount(), 0);
  const stored = JSON.parse(await readFile(join(dir, 'jobs', job.id, 'state.json'), 'utf8'));
  assert.equal(stored.cleanupPending, true);
  assert.equal(stored.stopPending, false);
}));

test('controller close terminates active SSE connections', () => fixture(async ({ submit, request, controller }) => {
  const job = await (await submit()).json();
  const response = await request('/v1/tasks/' + job.id + '/events');
  const reader = response.body.getReader();
  await readUntil(reader, /: keepalive/);
  await controller.close();
  assert.equal((await reader.read()).done, true);
}, { sseKeepaliveMs: 10 }));

test('an invalid Last-Event-ID is rejected even with a valid query cursor', () => fixture(async ({ submit, request }) => {
  const job = await (await submit()).json();
  assert.equal((await request('/v1/tasks/' + job.id + '/events?after_seq=1', { headers: { 'Last-Event-ID': 'bad' } })).status, 400);
}));

for (const [label, extra, prepare, status] of [
  ['size limit', { maxUploadBytes: 256 }, async () => {}, 413],
  ['concurrency limit', { maxConcurrency: 1 }, async ({ submit }) => { await submit(); }, 429],
  ['deployment policy failure', {}, async ({ profiles }) => { await writeFile(join(profiles, 'reviewer.control.json'), '{"unknown":true}'); }, 500],
]) test('multipart ' + label + ' removes staging files', () => fixture(async context => {
  await prepare(context);
  const form = new FormData();
  form.append('payload', JSON.stringify({ profile: 'reviewer', prompt: 'Read' }));
  form.append('files', new Blob(['x'.repeat(512)]), 'large.pdf');
  assert.equal((await context.request('/v1/tasks', { method: 'POST', body: form })).status, status);
  assert.deepEqual(await readdir(join(context.dir, 'jobs', '.uploads')), []);
}, extra));

test('unauthorized multipart creates no staging directory', () => fixture(async ({ request, dir }) => {
  const form = new FormData();
  form.append('payload', '{"profile":"reviewer","prompt":"Read"}');
  const response = await request('/v1/tasks', { method: 'POST', headers: { Authorization: 'Bearer wrong-token' }, body: form });
  assert.equal(response.status, 401);
  await assert.rejects(readdir(join(dir, 'jobs', '.uploads')), { code: 'ENOENT' });
}));

for (const tool of ['skill', 'mcp', 'unknown', 'publish_event']) test('open profile request cannot select unavailable ' + tool, () => fixture(async ({ submit }) => {
  assert.equal((await submit({ tool_ids: [tool] })).status, 403);
}, {}, {}, { tool_selection: undefined }));

test('request budgets are bounded by the smaller template and policy ceilings', () => fixture(async ({ submit, launches }) => {
  assert.equal((await submit({ recursion_limit: 5 })).status, 403);
  assert.equal((await submit({ max_tool_rounds: 4 })).status, 403);
  assert.equal((await submit({ timeout_ms: 2001 })).status, 403);
  assert.equal((await submit()).status, 202);
  const config = JSON.parse(await readFile(launches[0].config, 'utf8'));
  assert.equal(config.task.recursion_limit, 4);
  assert.equal(config.task.max_tool_rounds, 3);
}, { defaultResources: { timeoutMs: 2000 } }, { max_recursion_limit: 8, max_tool_rounds: 3 }, { recursion_limit: 4, max_tool_rounds: 5 }));

test('terminal SSE emits task_end when its cursor skips the finished record', () => fixture(async ({ submit, request, launches, docker }) => {
  const job = await (await submit()).json();
  await writeFile(join(launches[0].protocolDir, 'events.ndjson'), '{"seq":1,"type":"finished"}\n');
  docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  const response = await request('/v1/tasks/' + job.id + '/events?after_seq=1');
  const text = await response.text();
  assert.match(text, /event: task_end/);
  assert.match(text, /"status":"completed"/);
  assert.doesNotMatch(text, /id: 1/);
}));

test('token streaming default cannot bypass the allow policy but a request can disable it', () => fixture(async ({ submit }) => {
  assert.equal((await submit()).status, 403);
  const response = await submit({ trace_stream_tokens: false });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).trace_stream_tokens, false);
}, {}, { default_trace_stream_tokens: true, allow_trace_stream_tokens: false }));

test('off policy disables inherited token streaming', () => fixture(async ({ submit }) => {
  const response = await submit();
  assert.equal(response.status, 202);
  assert.equal((await response.json()).trace_stream_tokens, false);
}, {}, { default_trace_level: 'off', default_trace_stream_tokens: true }));
