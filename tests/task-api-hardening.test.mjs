/** 通过文件、任务编排与 HTTP 契约验证控制平面的生产边界。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtempDisposable, writeFile, readFile, link, rename, rm, lstat, readdir, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import filesystem from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createTaskApiController } from '../dist/task-api/server.js';
import * as artifacts from '../dist/task-api/artifacts.js';
import { HostToolLedger } from '../dist/task-api/host-tools.js';

for (const pid of [1, process.pid]) {
  test('root lock refuses a live socket owner with pid ' + pid, async t => {
    const root = await scratch(t);
    const socket = process.platform === 'win32' ? '\\\\.\\pipe\\lock-' + randomUUID() : join(root, '.controller.lock.sock');
    const server = createServer(connection => connection.destroy());
    await new Promise((accept, reject) => { server.once('error', reject); server.listen(socket, accept); });
    t.after(() => new Promise(accept => server.close(accept)));
    await writeFile(join(root, '.controller.lock'), JSON.stringify({ pid, socket }));
    const kill = t.mock.method(process, 'kill', () => { throw Object.assign(new Error('foreign namespace'), { code: 'ESRCH' }); });
    const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
    const lock = new TaskRootLock(root);
    t.after(() => lock.release());
    await assert.rejects(lock.acquire(), /Another control plane instance/);
    kill.mock.restore();
  });
}

test('root lock probes the shared volume at the local mount path', { skip: process.platform === 'win32' }, async t => {
  const root = await scratch(t);
  const server = createServer(connection => connection.destroy());
  await new Promise((accept, reject) => { server.once('error', reject); server.listen(join(root, '.controller.lock.sock'), accept); });
  t.after(() => new Promise(accept => server.close(accept)));
  await writeFile(join(root, '.controller.lock'), JSON.stringify({ pid: process.pid, socket: '/other-container/jobs/.controller.lock.sock' }));
  const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
  const lock = new TaskRootLock(root);
  t.after(() => lock.release());
  await assert.rejects(lock.acquire(), /Another control plane instance/);
});

test('root lock and retention reclaim a dead socket despite a reused current pid', async t => {
  const root = await scratch(t);
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\dead-' + randomUUID() : join(root, '.controller.lock.sock');
  await writeFile(join(root, '.controller.lock'), JSON.stringify({ pid: process.pid, socket }));
  const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
  assert.deepEqual(await pruneTerminalTasks(root, { maxAgeMs: 0 }), { deleted: [], skipped: 0, idempotencyDeleted: 0 });
  await assert.rejects(lstat(join(root, '.controller.lock')), { code: 'ENOENT' });
});

async function scratch(t) {
  await mkdir('.cache', { recursive: true });
  const dir = await mkdtempDisposable(resolve('.cache/hardening-'));
  t.after(() => dir.remove());
  return dir.path;
}

async function apiFixture(t, extra = {}) {
  const dir = await scratch(t);
  const profile = join(dir, 'profiles', 'reviewer');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({ task: {}, models: { default_model: 'fixture', models: { fixture: { base_url: 'http://model/v1' } } } }));
  const docker = { async start() {}, async inspect() { return { status: 'running' }; }, async stop() { throw new Error('unavailable'); }, async remove() {} };
  const options = { root: join(dir, 'jobs'), profiles: join(dir, 'profiles'), token: 'test-token', ...extra };
  const controller = createTaskApiController(options, docker);
  await new Promise(accept => controller.server.listen(0, '127.0.0.1', accept));
  t.after(async () => { controller.server.closeAllConnections(); await new Promise(accept => controller.server.close(accept)); await controller.close(); });
  const request = (path, init = {}) => fetch('http://127.0.0.1:' + controller.server.address().port + path, {
    ...init, headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', ...init.headers },
  });
  const submit = (input = {}, headers = {}) => request('/v1/tasks', { method: 'POST', headers, body: JSON.stringify({ profile: 'reviewer', prompt: 'Review', ...input }) });
  return { ...controller, options, docker, request, submit, dir };
}

test('artifact downloads retain the verified inode when its path is replaced', async t => {
  const root = await scratch(t);
  await mkdir(join(root, 'run-safe'));
  const path = join(root, 'run-safe', 'report.txt');
  await writeFile(path, 'verified');
  const artifact = await artifacts.openArtifact(root, ['run-safe', 'report.txt']);
  try {
    await rename(path, path + '.old');
    await writeFile(path, 'replacement');
    assert.equal(artifact.size, 8);
    assert.equal(await artifact.handle.readFile('utf8'), 'verified');
  } finally { await artifact.handle.close(); }
});

test('artifact listing bounds file count and directory depth and rejects hardlinks', async t => {
  const root = await scratch(t);
  await mkdir(join(root, 'run-safe', 'nested', 'deep'), { recursive: true });
  await writeFile(join(root, 'run-safe', 'first.txt'), 'a');
  await writeFile(join(root, 'run-safe', 'nested', 'second.txt'), 'bb');
  await writeFile(join(root, 'run-safe', 'nested', 'deep', 'hidden.txt'), 'ccc');
  await link(join(root, 'run-safe', 'first.txt'), join(root, 'run-safe', 'linked.txt'));
  assert.deepEqual(await artifacts.listArtifacts(root, 10, 2), [{ path: 'run-safe/nested/second.txt', size: 2 }]);
  assert.equal((await artifacts.listArtifacts(root, 1, 4)).length, 1);
  await assert.rejects(artifacts.openArtifact(root, ['run-safe', 'first.txt']), { status: 404 });
  await assert.rejects(artifacts.openArtifact(root, ['run-safe', '..', 'outside']), { status: 404 });
});

test('cancelled tasks refuse artifacts until their container has stopped', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  await fx.jobs.cancel(job.id);
  const response = await fx.request('/v1/tasks/' + job.id + '/artifacts');
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { detail: 'Artifacts are unavailable while the task container is still stopping' });
  fx.docker.stop = async () => {};
  assert.equal((await fx.request('/v1/tasks/' + job.id + '/artifacts')).status, 200);
});

test('a failed artifact read does not poison concurrent task status queries', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  await fx.jobs.get(job.id);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reading = fx.jobs.readArtifacts(job.id, async () => { entered.resolve(); await release.promise; throw new Error('download failed'); });
  const rejected = assert.rejects(reading, /download failed/);
  await entered.promise;
  const status = fx.jobs.get(job.id);
  release.resolve();
  await rejected;
  assert.equal((await status).status, 'completed');
});

test('host ledger fingerprints nested arguments and refuses changed arguments before replay', async t => {
  const root = await scratch(t);
  const ledger = await HostToolLedger.open(root);
  let calls = 0;
  const options = { taskId: 'task', policies: [{ name: 'lookup', side_effect: 'readonly', max_calls: 5, timeout_ms: 1000, webhook_url: 'https://business.example' }],
    fetchImpl: async () => { calls++; return Response.json({ result: 'cached' }); } };
  const call = args => ({ call_id: 'lookup:one', tool: 'lookup', arguments: args });
  await ledger.call(call({ z: 1, nested: { b: 2, a: [3, 4] } }), new AbortController().signal, options);
  const reopened = await HostToolLedger.open(root);
  assert.equal((await reopened.call(call({ nested: { a: [3, 4], b: 2 }, z: 1 }), new AbortController().signal, options)).status, 200);
  assert.deepEqual(await reopened.call(call({ z: 2 }), new AbortController().signal, options), { status: 409, body: {
    error_code: 'call_id_arguments_mismatch', message: 'call_id was already used with different arguments', retryable: false,
  } });
  assert.equal(calls, 1);
  assert.match(JSON.parse(await readFile(join(root, 'host-tool-ledger.json'), 'utf8')).entries['lookup:one'].arguments_sha256, /^[0-9a-f]{64}$/);
});

test('idempotent submissions replay before slot checks, survive restart and reject changed payloads', async t => {
  const fx = await apiFixture(t, { maxConcurrency: 1 });
  const headers = { 'Idempotency-Key': 'scheduler:one' };
  const first = await (await fx.submit({}, headers)).json();
  const response = await fx.submit({}, headers);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('x-idempotent-replayed'), 'true');
  assert.equal(response.headers.get('location'), '/v1/tasks/' + first.id);
  assert.equal((await response.json()).id, first.id);
  assert.equal((await fx.submit({ prompt: 'Changed' }, headers)).status, 409);
  const index = join(fx.options.root, '.idempotency', createHash('sha256').update('scheduler:one').digest('hex') + '.json');
  const stored = JSON.parse(await readFile(index, 'utf8'));
  assert.equal(stored.task_id, first.id);
  assert.equal(stored.key, 'scheduler:one');
  const restarted = createTaskApiController(fx.options, fx.docker);
  t.after(() => restarted.close());
  const replay = await restarted.jobs.submitOnce({ profile: 'reviewer', prompt: 'Review', files: {} }, [], 'scheduler:one');
  assert.equal(replay.task.id, first.id);
  assert.equal(replay.replayed, true);
});

test('task lists filter stored records, bound responses and ignore corrupt directories', async t => {
  const fx = await apiFixture(t);
  const first = await (await fx.submit()).json();
  const second = await (await fx.submit()).json();
  const path = join(fx.options.root, first.id, 'state.json');
  const stored = JSON.parse(await readFile(path, 'utf8'));
  stored.record.status = 'completed';
  stored.record.created_at = '2020-01-01T00:00:00.000Z';
  await writeFile(path, JSON.stringify(stored));
  await mkdir(join(fx.options.root, randomUUID()));
  const corrupt = join(fx.options.root, randomUUID());
  await mkdir(corrupt);
  await writeFile(join(corrupt, 'state.json'), '{');
  const response = await fx.request('/v1/tasks?limit=1');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.total, 2);
  assert.equal(body.truncated, true);
  assert.deepEqual(body.tasks.map(task => task.id), [second.id]);
  const filtered = await (await fx.request('/v1/tasks?status=completed&profile=reviewer')).json();
  assert.deepEqual(filtered.tasks.map(task => task.id), [first.id]);
});

test('root locks reject live owners and release only the acquiring instance', async t => {
  const fx = await apiFixture(t);
  const other = createTaskApiController(fx.options, fx.docker);
  t.after(() => other.close());
  await fx.jobs.acquireLock();
  await assert.rejects(other.jobs.acquireLock(), /Another control plane instance holds this task root/);
  await other.close();
  assert.equal(JSON.parse(await readFile(join(fx.options.root, '.controller.lock'), 'utf8')).pid, process.pid);
  await fx.jobs.close();
  await assert.rejects(readFile(join(fx.options.root, '.controller.lock')), { code: 'ENOENT' });
});

test('payload mismatches are rejected even while Docker is unavailable', async t => {
  const fx = await apiFixture(t);
  const headers = { 'Idempotency-Key': 'scheduler:offline' };
  await fx.submit({}, headers);
  fx.docker.inspect = async () => { throw new Error('offline'); };
  assert.equal((await fx.submit({ prompt: 'Different' }, headers)).status, 409);
});

test('startup reconciliation removes orphan staging files without touching outside files', async t => {
  const fx = await apiFixture(t);
  await mkdir(join(fx.options.root, '.uploads', 'upload-orphan'), { recursive: true });
  await writeFile(join(fx.options.root, '.uploads', 'upload-orphan', 'partial.bin'), 'partial');
  await writeFile(join(fx.dir, 'keep.txt'), 'keep');
  await fx.jobs.reconcile();
  assert.deepEqual(await readdir(join(fx.options.root, '.uploads')), []);
  assert.equal(await readFile(join(fx.dir, 'keep.txt'), 'utf8'), 'keep');
});

async function storedTask(root, overrides = {}, flags = {}) {
  const id = randomUUID();
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  const record = { id, profile: 'reviewer', status: 'completed', created_at: '2020-01-01T00:00:00Z', finished_at: '2020-01-02T00:00:00Z', ...overrides };
  await writeFile(join(dir, 'state.json'), JSON.stringify({ record, ...flags }));
  return record;
}

test('retention deletes old terminal tasks and their stale idempotency entries', async t => {
  const root = await scratch(t);
  const old = await storedTask(root);
  const paused = await storedTask(root, { status: 'paused' });
  await mkdir(join(root, '.idempotency'));
  await writeFile(join(root, '.idempotency', 'a'.repeat(64) + '.json'), JSON.stringify({ version: 1, key: 'old', task_id: old.id, fingerprint: 'b'.repeat(64), created_at: old.created_at }));
  const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
  assert.deepEqual(await pruneTerminalTasks(root, { maxAgeMs: 1000, now: Date.parse('2021-01-01') }), { deleted: [old.id], skipped: 1, idempotencyDeleted: 1 });
  await assert.rejects(lstat(join(root, old.id)), { code: 'ENOENT' });
  assert.equal((await lstat(join(root, paused.id))).isDirectory(), true);
});

test('request IDs cover healthy, rejected and unexpected error responses without logging request contents', async t => {
  const fx = await apiFixture(t);
  assert.equal((await fx.request('/health', { headers: { 'X-Request-Id': 'scheduler:health' } })).headers.get('x-request-id'), 'scheduler:health');
  const unauthorized = await fx.request('/v1/tasks', { headers: { Authorization: 'Bearer private-token', 'X-Request-Id': 'invalid id' } });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const logs = [];
  const mock = t.mock.method(process.stderr, 'write', chunk => { logs.push(String(chunk)); return true; });
  fx.docker.start = async () => { throw new Error('private-prompt private-api-key'); };
  fx.docker.inspect = async () => { throw new Error('private-prompt private-api-key'); };
  const response = await fx.submit({}, { 'X-Request-Id': 'scheduler:failure' });
  const job = await response.json();
  // 状态文件损坏触发非业务异常，异常文本不能进入日志。
  await writeFile(join(fx.options.root, job.id, 'state.json'), 'private-prompt private-api-key');
  const failed = await fx.request('/v1/tasks/' + job.id, { headers: { 'X-Request-Id': 'scheduler:failure' } });
  mock.mock.restore();
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('x-request-id'), 'scheduler:failure');
  assert.deepEqual(JSON.parse(logs.at(-1)), { level: 'error', event: 'http_error', request_id: 'scheduler:failure', method: 'GET', status: 500, error_name: 'SyntaxError' });
  assert.doesNotMatch(logs.join(''), /private-prompt|private-api-key|private-token/);
});

for (const query of ['status=unknown', 'status=', 'profile=../root', 'profile=CON', 'profile=', 'limit=0', 'limit=201', 'limit=-1', 'limit=1.5', 'limit=NaN', 'limit=', 'limit=1&limit=2', 'offset=1']) {
  test('task lists reject invalid query ' + query, async t => {
    const fx = await apiFixture(t);
    assert.equal((await fx.request('/v1/tasks?' + query)).status, 400);
  });
}

for (const key of ['', 'contains space', 'a/b', 'x'.repeat(129)]) {
  test('submissions reject invalid Idempotency-Key ' + JSON.stringify(key), async t => {
    const fx = await apiFixture(t);
    const response = await fx.submit({}, { 'Idempotency-Key': key });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { detail: 'Invalid Idempotency-Key header' });
    await assert.rejects(lstat(fx.options.root), { code: 'ENOENT' });
  });
}

test('simultaneous submissions with one key create one task', async t => {
  const fx = await apiFixture(t);
  let starts = 0;
  fx.docker.start = async () => { starts++; };
  const [first, second] = await Promise.all([fx.submit({}, { 'Idempotency-Key': 'concurrent' }), fx.submit({}, { 'Idempotency-Key': 'concurrent' })]);
  assert.equal((await first.json()).id, (await second.json()).id);
  assert.equal(starts, 1);
});

test('queries and cancellation respect launch protection during submission index persistence', async t => {
  const fx = await apiFixture(t);
  fx.docker.stop = async () => {};
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalOpen = filesystem.open;
  const opening = t.mock.method(filesystem, 'open', async (target, ...args) => {
    if (String(target).includes('.idempotency')) { entered.resolve(); await release.promise; }
    return originalOpen(target, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { release.resolve(); opening.mock.restore(); syncBuiltinESMExports(); });
  const submission = fx.jobs.submitOnce({ profile: 'reviewer', prompt: 'Review', files: {} }, [], 'persist-window');
  await entered.promise;
  const listing = await (await fx.request('/v1/tasks')).json();
  const id = listing.tasks[0].id;
  let cancelled = false;
  const query = fx.jobs.get(id);
  const cancellation = fx.jobs.cancel(id).then(record => { cancelled = true; return record; });
  const duringPersistence = await query;
  const earlyCancellation = cancelled;
  const active = fx.jobs.activeCount();
  release.resolve();
  await submission;
  assert.equal((await cancellation).status, 'cancelled');
  assert.equal((await fx.jobs.get(id)).status, 'cancelled');
  assert.equal(duringPersistence.status, 'starting');
  assert.equal(earlyCancellation, false);
  assert.equal(active, 1);
});

test('garbage-collected tasks allow the same key to create a fresh task', async t => {
  const fx = await apiFixture(t);
  const headers = { 'Idempotency-Key': 'expired' };
  const original = await (await fx.submit({}, headers)).json();
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  await fx.jobs.get(original.id);
  await rm(join(fx.options.root, original.id), { recursive: true });
  const response = await fx.submit({ prompt: 'Fresh payload' }, headers);
  assert.equal(response.status, 202);
  assert.notEqual((await response.json()).id, original.id);
  assert.equal(response.headers.get('x-idempotent-replayed'), null);
});

test('multipart idempotency depends on uploaded bytes and ignores multipart boundaries', async t => {
  const fx = await apiFixture(t);
  const upload = bytes => {
    const form = new FormData();
    form.set('payload', JSON.stringify({ profile: 'reviewer', prompt: 'Review' }));
    form.set('file', new Blob([bytes]), 'input.bin');
    return fetch('http://127.0.0.1:' + fx.server.address().port + '/v1/tasks', { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Idempotency-Key': 'upload' }, body: form });
  };
  const first = await (await upload(new Uint8Array([0, 255]))).json();
  const replay = await upload(new Uint8Array([0, 255]));
  assert.equal((await replay.json()).id, first.id);
  assert.equal(replay.headers.get('x-idempotent-replayed'), 'true');
  assert.equal((await upload(new Uint8Array([1, 255]))).status, 409);
  assert.deepEqual(await readdir(join(fx.options.root, '.uploads')), []);
});

test('request model credentials affect the fingerprint but are never stored in the index', async t => {
  const fx = await apiFixture(t, { brokerFactory: async () => ({ localGrant: 'local-grant', snapshotUsage() {}, revoke() {}, async close() {} }) });
  await writeFile(join(fx.options.profiles, 'reviewer.control.json'), JSON.stringify({ allow_model_override: true }));
  const model = { model: 'upstream', base_url: 'https://model.example/v1', api_key: 'private-model-key' };
  const headers = { 'Idempotency-Key': 'model' };
  const response = await fx.submit({ model }, headers);
  assert.equal(response.status, 202);
  const task = await response.json();
  assert.equal((await fx.submit({ model: { api_key: 'private-model-key', base_url: model.base_url, model: model.model } }, headers)).headers.get('x-idempotent-replayed'), 'true');
  assert.equal((await fx.submit({ model: { ...model, api_key: 'changed-private-key' } }, headers)).status, 409);
  const index = join(fx.options.root, '.idempotency', createHash('sha256').update('model').digest('hex') + '.json');
  assert.doesNotMatch(await readFile(index, 'utf8'), /private-model-key|changed-private-key/);
  assert.doesNotMatch(await readFile(join(fx.options.root, task.id, 'state.json'), 'utf8'), /private-model-key/);
  assert.doesNotMatch(await readFile(join(fx.options.root, task.id, 'task.json'), 'utf8'), /private-model-key/);
});

test('artifact paths refuse directory links and listing does not traverse them', async t => {
  const root = await scratch(t);
  const outside = join(root, 'outside');
  const output = join(root, 'output');
  await mkdir(outside);
  await mkdir(output);
  await writeFile(join(outside, 'private.txt'), 'private');
  await symlink(outside, join(output, 'run-link'), 'junction');
  assert.deepEqual(await artifacts.listArtifacts(output), []);
  await assert.rejects(artifacts.openArtifact(output, ['run-link', 'private.txt']), { status: 404 });
});

test('artifact reads block resume without blocking unrelated submissions', async t => {
  const fx = await apiFixture(t);
  const task = await (await fx.submit()).json();
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  await fx.jobs.get(task.id);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reading = fx.jobs.readArtifacts(task.id, async () => { entered.resolve(); await release.promise; });
  t.after(() => release.resolve());
  await entered.promise;
  await assert.rejects(fx.jobs.resume(task.id, {}), { status: 409, message: 'Artifacts are currently being read' });
  assert.equal((await fx.submit()).status, 202);
  release.resolve();
  await reading;
});

test('stale root locks are reclaimed and permission-denied owners remain protected', async t => {
  const fx = await apiFixture(t);
  await mkdir(fx.options.root, { recursive: true });
  const path = join(fx.options.root, '.controller.lock');
  await writeFile(path, JSON.stringify({ pid: 123456, started_at: '2020-01-01' }));
  const kill = t.mock.method(process, 'kill', () => { throw Object.assign(new Error('dead'), { code: 'ESRCH' }); });
  await fx.jobs.acquireLock();
  kill.mock.restore();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, process.pid);
  const other = createTaskApiController(fx.options, fx.docker);
  t.after(() => other.close());
  const denied = t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  await assert.rejects(other.jobs.acquireLock(), /Another control plane instance/);
  denied.mock.restore();
});

test('closing an old controller preserves a replacement lock inode', async t => {
  const fx = await apiFixture(t);
  await fx.jobs.acquireLock();
  const path = join(fx.options.root, '.controller.lock');
  await rename(path, path + '.old');
  await writeFile(path, JSON.stringify({ pid: process.pid, started_at: 'replacement' }));
  await fx.jobs.close();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).started_at, 'replacement');
});

for (const [name, record, flags] of [
  ['running', { status: 'running' }, {}], ['starting', { status: 'starting' }, {}],
  ['stop pending', {}, { stopPending: true }], ['cleanup pending', {}, { cleanupPending: true }],
  ['invalid finish', { finished_at: 'invalid' }, {}], ['missing finish', { finished_at: undefined }, {}],
  ['future finish', { finished_at: '2030-01-01' }, {}], ['recent finish', { finished_at: '2021-01-01' }, {}],
]) {
  test('retention preserves ' + name, async t => {
    const root = await scratch(t);
    const task = await storedTask(root, record, flags);
    const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
    assert.deepEqual(await pruneTerminalTasks(root, { maxAgeMs: 1000, now: Date.parse('2021-01-01') }), { deleted: [], skipped: 1, idempotencyDeleted: 0 });
    assert.equal((await lstat(join(root, task.id))).isDirectory(), true);
  });
}

test('retention dry runs predict paused deletion and preserve task and index files', async t => {
  const root = await scratch(t);
  const task = await storedTask(root, { status: 'paused' });
  await mkdir(join(root, '.idempotency'));
  const index = join(root, '.idempotency', 'c'.repeat(64) + '.json');
  await writeFile(index, JSON.stringify({ version: 1, key: 'retention', task_id: task.id, fingerprint: 'd'.repeat(64), created_at: task.created_at }));
  const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
  const summary = await pruneTerminalTasks(root, { maxAgeMs: 0, includePaused: true, dryRun: true, now: Date.parse(task.finished_at) });
  assert.deepEqual(summary.deleted, [task.id]);
  assert.equal(summary.idempotencyDeleted, 1);
  assert.equal((await lstat(join(root, task.id))).isDirectory(), true);
  assert.equal((await lstat(index)).isFile(), true);
  assert.deepEqual((await pruneTerminalTasks(root, { maxAgeMs: 0, includePaused: true })).deleted, [task.id]);
});

for (const [name, fields] of [['partial', {}], ['missing key', { key: undefined }], ['invalid key', { key: 'invalid key' }], ['missing fingerprint', { fingerprint: undefined }], ['invalid fingerprint', { fingerprint: 'invalid' }], ['missing creation time', { created_at: undefined }], ['invalid creation time', { created_at: 'invalid' }]]) {
  test('retention preserves partial or corrupt submission indexes: ' + name, async t => {
    const root = await scratch(t);
    await mkdir(join(root, '.idempotency'));
    const index = join(root, '.idempotency', 'e'.repeat(64) + '.json');
    const raw = Object.keys(fields).length ? { version: 1, key: 'retention', task_id: randomUUID(), fingerprint: 'd'.repeat(64), created_at: '2020-01-01', ...fields } : { version: 1, task_id: randomUUID() };
    const contents = JSON.stringify(raw);
    await writeFile(index, contents);
    const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
    assert.equal((await pruneTerminalTasks(root, { maxAgeMs: 0 })).idempotencyDeleted, 0);
    assert.equal(await readFile(index, 'utf8'), contents);
  });
}

test('retention refuses to run while a controller holds the root lock', async t => {
  const fx = await apiFixture(t);
  await fx.jobs.acquireLock();
  const { pruneTerminalTasks } = await import('../dist/task-api/prune.js');
  await assert.rejects(pruneTerminalTasks(fx.options.root, { maxAgeMs: 0 }), /Another control plane instance/);
});

test('retention CLI validates arguments and prints one JSON summary', async t => {
  const root = await scratch(t);
  const cli = resolve('dist/task-api/prune.js');
  const run = args => spawnSync(process.execPath, [cli, '--root', root, ...args], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.notEqual(run([]).status, 0);
  assert.notEqual(run(['--max-age-hours', '-1']).status, 0);
  assert.notEqual(run(['--max-age-hours', 'Infinity']).status, 0);
  assert.notEqual(run(['--max-age-hours', '   ']).status, 0);
  assert.notEqual(run(['--root', '   ', '--max-age-hours', '0']).status, 0);
  const result = run(['--max-age-hours', '0', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { deleted: [], skipped: 0, idempotencyDeleted: 0 });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test('the CLI drains HTTP and releases its root lock on ' + signal, async t => {
    const root = await scratch(t);
    const probe = createServer();
    await new Promise(accept => probe.listen(0, '127.0.0.1', accept));
    const port = probe.address().port;
    await new Promise(accept => probe.close(accept));
    // Windows 不投递 POSIX 信号；在真实入口完成监听后发同一个进程事件。
    const preload = `import { Server } from 'node:net'; const original = Server.prototype.listen; Server.prototype.listen = function(...args) { this.once('listening', () => process.emit('${signal}')); return original.apply(this, args); };`;
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), resolve('dist/task-api/server.js')], {
      env: { ...process.env, DIAGENT_TASK_API_TOKEN: 'test-token', DIAGENT_TASK_IMAGE: 'test-image', DIAGENT_TASK_API_ROOT: root, DIAGENT_TASK_API_PORT: String(port), DIAGENT_TASK_API_HOST: '127.0.0.1' },
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.status, 0, result.stderr);
    const logs = result.stderr.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(logs.map(log => [log.event, log.signal, log.phase]), [['control_plane_shutdown', signal, 'start'], ['control_plane_shutdown', signal, 'complete']]);
    await assert.rejects(lstat(join(root, '.controller.lock')), { code: 'ENOENT' });
  });
}

test('artifact opening rejects an inode replaced between lstat and open and closes its handle', async t => {
  const root = await scratch(t);
  await mkdir(join(root, 'run-safe'));
  const path = join(root, 'run-safe', 'report.txt');
  await writeFile(path, 'original');
  const originalOpen = filesystem.open;
  const originalLstat = filesystem.lstat;
  let opened;
  const collision = info => { info.ino = 9007199254740992; return info; };
  const stat = t.mock.method(filesystem, 'lstat', async (target, options) => options?.bigint ? originalLstat(target, options) : collision(await originalLstat(target, options)));
  const mock = t.mock.method(filesystem, 'open', async (target, ...args) => {
    if (target !== path) return originalOpen(target, ...args);
    await rename(path, path + '.old');
    await writeFile(path, 'replacement');
    opened = await originalOpen(target, ...args);
    const originalStat = opened.stat.bind(opened);
    t.mock.method(opened, 'stat', async options => options?.bigint ? originalStat(options) : collision(await originalStat(options)));
    return opened;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); stat.mock.restore(); syncBuiltinESMExports(); });
  const result = artifacts.openArtifact(root, ['run-safe', 'report.txt']).then(async artifact => { await artifact.handle.close(); return artifact; });
  await assert.rejects(result, { status: 404 });
  await assert.rejects(opened.stat(), { code: 'EBADF' });
});

test('trace opening detects replacement inodes that collide as Number', async t => {
  const root = await scratch(t);
  const path = join(root, 'events.ndjson');
  await writeFile(path, '{"seq":1,"type":"started"}\n');
  const originalOpen = filesystem.open;
  const originalLstat = filesystem.lstat;
  const collision = info => { info.ino = 9007199254740992; return info; };
  const stat = t.mock.method(filesystem, 'lstat', async (target, options) => options?.bigint ? originalLstat(target, options) : collision(await originalLstat(target, options)));
  let opened;
  const opening = t.mock.method(filesystem, 'open', async (target, ...args) => {
    if (target !== path) return originalOpen(target, ...args);
    await rename(path, path + '.old');
    await writeFile(path, '{"seq":2,"type":"started"}\n');
    opened = await originalOpen(target, ...args);
    const originalStat = opened.stat.bind(opened);
    t.mock.method(opened, 'stat', async options => options?.bigint ? originalStat(options) : collision(await originalStat(options)));
    return opened;
  });
  syncBuiltinESMExports();
  t.after(() => { opening.mock.restore(); stat.mock.restore(); syncBuiltinESMExports(); });
  const { traceSnapshot } = await import('../dist/task-api/stream.js');
  const response = { writeHead() {}, once() {}, removeListener() {}, write() { return true; }, end() {} };
  await assert.rejects(traceSnapshot(response, path, 0, 'task', false), { status: 500 });
  await assert.rejects(opened.stat(), { code: 'EBADF' });
});

test('SSE and artifact downloads preserve the request ID header', async t => {
  const fx = await apiFixture(t);
  const task = await (await fx.submit()).json();
  const output = join(fx.jobs.output(task.id), 'run-safe');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'result.txt'), 'result');
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  await fx.jobs.get(task.id);
  const artifact = await fx.request('/v1/tasks/' + task.id + '/artifacts/run-safe/result.txt', { headers: { 'X-Request-Id': 'download:id' } });
  assert.equal(artifact.status, 200);
  assert.equal(artifact.headers.get('x-request-id'), 'download:id');
  assert.equal(await artifact.text(), 'result');
  const events = await fx.request('/v1/tasks/' + task.id + '/events', { headers: { 'X-Request-Id': 'events:id' } });
  assert.equal(events.status, 200);
  assert.equal(events.headers.get('x-request-id'), 'events:id');
  assert.match(await events.text(), /event: task_end/);
});

test('legacy ledgers remain readable while malformed parameter fingerprints fail closed', async t => {
  const root = await scratch(t);
  const entry = { call_id: 'legacy', tool: 'lookup', side_effect: 'mutating', status: 'completed', started_at: '2020-01-01', finished_at: '2020-01-02', http_status: 200, body: { result: 'legacy-result' } };
  const path = join(root, 'host-tool-ledger.json');
  await writeFile(path, JSON.stringify({ version: 1, entries: { legacy: entry } }));
  const ledger = await HostToolLedger.open(root);
  const result = await ledger.call({ call_id: 'legacy', tool: 'lookup', arguments: { changed: true } }, new AbortController().signal, {
    taskId: 'legacy', policies: [{ name: 'lookup', side_effect: 'mutating', max_calls: 1 }], fetchImpl: async () => assert.fail('legacy result must replay'),
  });
  assert.deepEqual(result, { status: 200, body: { result: 'legacy-result' } });
  await writeFile(path, JSON.stringify({ version: 1, entries: { legacy: { ...entry, arguments_sha256: 'invalid' } } }));
  await assert.rejects(HostToolLedger.open(root), /Invalid host tool ledger entry/);
});

test('interrupted readonly tool calls reject changed arguments before retry', async t => {
  const root = await scratch(t);
  const ledger = await HostToolLedger.open(root);
  const options = { taskId: 'task', policies: [{ name: 'lookup', side_effect: 'readonly', max_calls: 5, timeout_ms: 1000, webhook_url: 'https://business.example' }],
    fetchImpl: async () => { throw new Error('offline'); } };
  assert.equal((await ledger.call({ call_id: 'retry', tool: 'lookup', arguments: { key: 1 } }, new AbortController().signal, options)).status, 502);
  const reopened = await HostToolLedger.open(root);
  const result = await reopened.call({ call_id: 'retry', tool: 'lookup', arguments: { key: 2 } }, new AbortController().signal, { ...options, fetchImpl: async () => assert.fail('mismatched arguments must not forward') });
  assert.equal(result.status, 409);
  assert.equal(result.body.error_code, 'call_id_arguments_mismatch');
});

test('closing waits for an in-flight submission before releasing the root lock', async t => {
  const fx = await apiFixture(t);
  await fx.jobs.acquireLock();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  fx.docker.start = async () => { entered.resolve(); await release.promise; };
  const submission = fx.jobs.submit({ profile: 'reviewer', prompt: 'Review', files: {} });
  await entered.promise;
  const closing = fx.jobs.close();
  assert.equal((await lstat(join(fx.options.root, '.controller.lock'))).isFile(), true);
  release.resolve();
  assert.equal((await submission).status, 'running');
  await closing;
  await assert.rejects(lstat(join(fx.options.root, '.controller.lock')), { code: 'ENOENT' });
});

test('a stale-lock takeover that loses exclusive creation preserves the winner', async t => {
  const fx = await apiFixture(t);
  await mkdir(fx.options.root, { recursive: true });
  const path = join(fx.options.root, '.controller.lock');
  await writeFile(path, JSON.stringify({ pid: 123456, started_at: 'stale' }));
  const originalRm = filesystem.rm;
  const removal = t.mock.method(filesystem, 'rm', async (target, ...args) => {
    await originalRm(target, ...args);
    if (target === path) await writeFile(path, JSON.stringify({ pid: process.pid, started_at: 'winner' }));
  });
  const kill = t.mock.method(process, 'kill', () => { throw Object.assign(new Error('dead'), { code: 'ESRCH' }); });
  syncBuiltinESMExports();
  t.after(() => { removal.mock.restore(); kill.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(fx.jobs.acquireLock(), { code: 'EEXIST' });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).started_at, 'winner');
});

test('task listing defaults to fifty records with deterministic ID ordering for equal times', async t => {
  const fx = await apiFixture(t);
  const records = await Promise.all(Array.from({ length: 55 }, () => storedTask(fx.options.root)));
  const response = await fx.request('/v1/tasks');
  const body = await response.json();
  assert.equal(body.total, 55);
  assert.equal(body.truncated, true);
  assert.deepEqual(body.tasks.map(task => task.id), records.map(task => task.id).sort().slice(0, 50));
});

test('simultaneous stale-lock recovery allows only one controller to acquire ownership', async t => {
  const root = await scratch(t);
  const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
  const first = new TaskRootLock(root);
  const second = new TaskRootLock(root);
  const path = join(root, '.controller.lock');
  await writeFile(path, JSON.stringify({ pid: 123456, started_at: 'stale' }));
  const progress = Promise.withResolvers();
  const winner = Promise.withResolvers();
  let removals = 0;
  const originalOpen = filesystem.open;
  const originalRm = filesystem.rm;
  const originalKill = process.kill;
  const opening = t.mock.method(filesystem, 'open', async (target, ...args) => {
    try {
      const handle = await originalOpen(target, ...args);
      if (target === path && removals > 0) winner.resolve();
      return handle;
    } catch (error) { if (target === path + '.recovery') progress.resolve(); throw error; }
  });
  const removal = t.mock.method(filesystem, 'rm', async (target, ...args) => {
    if (target === path) {
      removals++;
      if (removals === 1) await progress.promise;
      else { progress.resolve(); await winner.promise; }
    }
    return originalRm(target, ...args);
  });
  const kill = t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === 123456) throw Object.assign(new Error('dead'), { code: 'ESRCH' });
    return originalKill(pid, signal);
  });
  syncBuiltinESMExports();
  const results = await Promise.allSettled([first.acquire(), second.acquire()]);
  opening.mock.restore(); removal.mock.restore(); kill.mock.restore(); syncBuiltinESMExports();
  await first.release(); await second.release();
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
});

test('an interrupted takeover fails closed with an actionable recovery message', async t => {
  const root = await scratch(t);
  const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
  const path = join(root, '.controller.lock');
  await writeFile(path, JSON.stringify({ pid: 123456, started_at: 'stale' }));
  await writeFile(path + '.recovery', JSON.stringify({ pid: 123457, started_at: 'interrupted' }));
  const kill = t.mock.method(process, 'kill', () => { throw Object.assign(new Error('dead'), { code: 'ESRCH' }); });
  await assert.rejects(new TaskRootLock(root).acquire(), /verify the previous controller has stopped before removing/);
  kill.mock.restore();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).started_at, 'stale');
  assert.equal(JSON.parse(await readFile(path + '.recovery', 'utf8')).started_at, 'interrupted');
});

test('root lock ownership survives inode values that collide when rounded to Number', async t => {
  const root = await scratch(t);
  const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
  const lock = new TaskRootLock(root);
  const path = join(root, '.controller.lock');
  const originalOpen = filesystem.open;
  const originalLstat = filesystem.lstat;
  let handle;
  const opening = t.mock.method(filesystem, 'open', async (...args) => { handle = await originalOpen(...args); return handle; });
  syncBuiltinESMExports();
  await lock.acquire();
  opening.mock.restore();
  await rename(path, path + '.old');
  await writeFile(path, JSON.stringify({ pid: process.pid, started_at: 'replacement' }));
  const originalStat = handle.stat.bind(handle);
  const round = info => { info.ino = 9007199254740992; info.dev = 1; return info; };
  const stat = t.mock.method(handle, 'stat', async options => options?.bigint ? originalStat(options) : round(await originalStat(options)));
  const lstat = t.mock.method(filesystem, 'lstat', async (target, options) => options?.bigint ? originalLstat(target, options) : round(await originalLstat(target, options)));
  syncBuiltinESMExports();
  await lock.release();
  stat.mock.restore(); lstat.mock.restore(); syncBuiltinESMExports();
  assert.equal(JSON.parse(await readFile(path, 'utf8')).started_at, 'replacement');
});

test('a rejected resume queued ahead of artifact reads does not fail the artifact read', async t => {
  const fx = await apiFixture(t);
  const job = await (await fx.submit()).json();
  fx.docker.inspect = async () => ({ status: 'exited', exitCode: 0 });
  await fx.jobs.get(job.id);
  const statePath = join(fx.options.root, job.id, 'state.json');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalReadFile = filesystem.readFile;
  let blocked = false;
  const readingState = t.mock.method(filesystem, 'readFile', async (target, ...args) => {
    if (!blocked && target === statePath) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }
    return originalReadFile(target, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { release.resolve(); readingState.mock.restore(); syncBuiltinESMExports(); });
  const resumed = fx.jobs.resume(job.id, {});
  await entered.promise;
  const artifact = fx.jobs.readArtifacts(job.id, async () => 'verified');
  release.resolve();
  await assert.rejects(resumed, { status: 409 });
  assert.equal(await artifact, 'verified');
});

test('root lock release ignores an empty replacement file on a different inode', async t => {
  const root = await scratch(t);
  const { TaskRootLock } = await import('../dist/task-api/root-lock.js');
  const lock = new TaskRootLock(root);
  const path = join(root, '.controller.lock');
  await lock.acquire();
  await rename(path, path + '.old');
  await writeFile(path, '');
  await lock.release();
  assert.equal(await readFile(path, 'utf8'), '');
});

test('closing releases the root lock even when a task broker fails to close', async t => {
  const dir = await scratch(t);
  const profile = join(dir, 'profiles', 'reviewer');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'agent-task.json'), JSON.stringify({ task: {}, models: { default_model: 'fixture', models: { fixture: { base_url: 'http://model/v1' } } } }));
  await writeFile(join(dir, 'profiles', 'reviewer.control.json'), JSON.stringify({ allow_model_override: true }));
  const { TaskJobs } = await import('../dist/task-api/jobs.js');
  const broker = {
    localGrant: 'grant',
    usage: () => ({ model_requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
    close: async () => { throw new Error('broker close failed'); },
  };
  const docker = { async start() {}, async inspect() { return { status: 'running' }; }, async stop() {}, async remove() {} };
  const root = join(dir, 'jobs');
  const jobs = new TaskJobs(root, join(dir, 'profiles'), docker, { brokerFactory: async () => broker });
  await jobs.acquireLock();
  await jobs.submit({ profile: 'reviewer', prompt: 'Review', files: {}, model: { provider: 'openai', model: 'gpt-test', base_url: 'https://model.example/v1', api_key: 'secret' } });
  await assert.rejects(jobs.close(), /broker close failed/);
  await assert.rejects(lstat(join(root, '.controller.lock')), { code: 'ENOENT' });
});

test('the CLI releases its root lock if binding the HTTP port fails', async t => {
  const root = await scratch(t);
  const blocker = createServer();
  await new Promise(accept => blocker.listen(0, '127.0.0.1', accept));
  t.after(() => new Promise(accept => blocker.close(accept)));
  const port = blocker.address().port;
  const result = spawnSync(process.execPath, [resolve('dist/task-api/server.js')], {
    env: { ...process.env, DIAGENT_TASK_API_TOKEN: 'test-token', DIAGENT_TASK_IMAGE: 'test-image', DIAGENT_TASK_API_ROOT: root, DIAGENT_TASK_API_PORT: String(port), DIAGENT_TASK_API_HOST: '127.0.0.1' },
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.notEqual(result.status, 0);
  await assert.rejects(lstat(join(root, '.controller.lock')), { code: 'ENOENT' });
});
