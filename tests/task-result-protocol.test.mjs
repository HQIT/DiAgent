/** 回放两个独立 Task 进程使用同一个检查点。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile, symlink, link } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as socketServer } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { TaskResultProtocol, writeFailureResult } from '../dist/task/result-protocol.js';
import { TaskConfigError } from '../dist/task/config.js';
import { writeTaskProfile } from '../dist/dsh/profile.js';

const exec = promisify(execFile);

test('profile assembly configuration failure retains invalid_config and exit code two', async context => {
  const { workspace, control } = await protocolFixture(context);
  const configPath = join(workspace, 'task.json');
  await writeFile(configPath, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:1/v1',
  } } }, task: { task: 'Use a skill', workspace, skill_names: ['missing-skill'] } }));
  await assert.rejects(exec(process.execPath, ['dist/task/main.js'], { env: { ...process.env,
    TASK_CONFIG: configPath, OUTPUT_DIR: join(workspace, 'output'), DIAGENT_TASK_PROTOCOL_DIR: control,
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_PAUSE_ON_LIMIT: 'false',
    DIAGENT_TASK_MODEL_SOCKET: '', DIAGENT_TASK_MODEL_REFRESH_PATH: '',
  } }), error => error.code === 2);
  const result = JSON.parse(await readFile(join(control, 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed');
  assert.equal(result.error_code, 'invalid_config');
  assert.equal(result.steps, 0);
});

async function protocolFixture(context) {
  await mkdir(resolve('.cache'), { recursive: true });
  const directory = await mkdtemp(resolve('.cache/protocol-isolation-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace');
  const control = join(directory, 'control');
  await mkdir(workspace);
  return { workspace, control, config: { workspace, subagents: [], logFile: 'task.log', resultFile: 'task_result.txt' } };
}

test('managed DSH exposes only the Worker MCP namespace through the DiOS SDK', async context => {
  const { workspace, config } = await protocolFixture(context);
  const path = await writeTaskProfile({ ...config, skillNames: [], mcpToolNames: [], toolIds: [],
    model: { name: 'fixture', baseURL: 'http://127.0.0.1:1/v1' },
    workerMcp: { socket: '/run/dios-tools/channel.sock', session: 'session-1' },
  }, workspace, workspace);
  const plugins = JSON.parse(await readFile(path, 'utf8')).at(-1).insert;
  const [mcp] = plugins.filter(p => p.name === '@deepseek-ai/dsh-mcp-client');
  assert.deepEqual(mcp.config.args, ['-I', '-m', 'dios_sdk.mcp', '--socket',
    '/run/dios-tools/channel.sock', '--instance', 'session-1']);
  assert.equal(mcp.config.failOnStartupError, true);
  assert.ok(mcp.config.toolCallTimeoutMs > 600_000);
  assert.deepEqual(plugins.find(p => p.id === 'diagent-tool-selection').config,
    { toolIds: [], mcpServerNames: ['dios'] });
});

test('managed DSH binds one prompt and a v2 receipt to the original attempt and session', async context => {
  const { workspace, control } = await protocolFixture(context);
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1,
      model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant',
        content: '{"type":"tool","name":"shell"}' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  const path = join(workspace, 'task.json');
  await writeFile(path, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:' + server.address().port + '/v1',
    api_key: 'fixture',
  } } }, task: { task: 'placeholder', workspace, tool_selection: { tool_ids: [] } } }));
  const env = {
      ...process.env, TASK_CONFIG: path, DIAGENT_TASK_PROTOCOL_DIR: control, DIOS_TOOL_SOCKET: '',
      DIOS_RUN_ID: 'run-1', DIOS_ATTEMPT_ID: 'attempt-1', DIOS_WORK_INPUT: '{"prompt":"hello"}',
      DIAGENT_TASK_RESUME_SESSION: '',
  };
  const parse = stdout => stdout.trim().split('\n').map(line => JSON.parse(line));
  const run = async (changes, ...args) => parse((await exec(process.execPath, ['dist/task/managed.js', ...args],
    { timeout: 50000, env: { ...env, ...changes } })).stdout);
  // Keep the original host alive after the result frame, as in a resident adapter.
  const task = exec(process.execPath, ['--import', 'data:text/javascript,setInterval(()=>{},1000)', 'dist/task/managed.js'],
    { timeout: 50000, env });
  context.after(() => task.child.kill());
  const frames = await Promise.race([task.then(() => assert.fail('host exited')), new Promise(resolve => {
    let data = '';
    task.child.stdout.on('data', chunk => {
      data += chunk;
      if (data.endsWith('\n') && data.includes('"type":"result"')) resolve(parse(data));
    });
  })]);
  assert.deepEqual(frames.map(f => f.type), ['session', 'result']);
  const [session, final] = frames;
  assert.ok(session.session_id);
  assert.equal(final.session_id, session.session_id);
  assert.equal(final.result.summary, '{"type":"tool","name":"shell"}');
  assert.match(final.result.evidence[0], /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(await run({ DIAGENT_TASK_RESUME_SESSION: session.session_id }), frames);
  for (const change of [{ DIOS_WORK_INPUT: '{"prompt":"other"}' }, { DIOS_RUN_ID: 'other' },
    { DIAGENT_TASK_RESUME_SESSION: 'wrong' }, { DIOS_WORK_INPUT: '{"prompt":"hello","tools":["shell"]}' }]) {
    await assert.rejects(run(change), e => JSON.parse(e.stdout).code === 'AGENT_EXECUTION_REJECTED');
  }
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].messages), /hello/);
  assert.deepEqual(requests[0].tools ?? [], []);
  const receipt = join(control, (await readdir(control))[0], 'result.json');
  const query = changes => run({ DIAGENT_TASK_RESUME_SESSION: session.session_id, ...changes }, '--get-result');
  const release = changes => run({ DIAGENT_TASK_RESUME_SESSION: session.session_id,
    DIAGENT_TASK_RECEIPT: final.result.evidence[0], TASK_CONFIG: '', ...changes }, '--release');
  // Pin the v2 receipt independently of the producer and replay implementation.
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const expected = sha256(JSON.stringify([
    env.DIOS_RUN_ID, env.DIOS_ATTEMPT_ID, sha256(env.DIOS_WORK_INPUT),
    session.session_id, sha256(await readFile(receipt)),
  ]));
  assert.deepEqual(final.result.evidence, ['sha256:' + expected]);
  const [snapshot] = await query();
  assert.equal(task.child.exitCode, null);
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.attempt_id, 'attempt-1');
  assert.deepEqual(snapshot.result, final.result);
  assert.equal(snapshot.output_sha256, createHash('sha256').update(await readFile(receipt)).digest('hex'));
  const seal = join(control, (await readdir(control))[0], 'completed.sha256');
  await rename(seal, seal + '.pending');
  const [pending] = await query();
  assert.equal(pending.status, 'incomplete');
  assert.equal(pending.session_id, session.session_id);
  assert.equal((await release())[0].status, 'incomplete');
  await rename(seal + '.pending', seal);
  assert.deepEqual(await query(), [snapshot]);
  await assert.rejects(query({ DIAGENT_TASK_RESUME_SESSION: 'wrong' }));
  assert.equal((await query({ DIOS_ATTEMPT_ID: 'missing' }))[0].status, 'unknown');
  assert.equal((await readdir(control)).length, 1);
  const scratch = join(control, (await readdir(control))[0], 'private');
  for (const change of [{ DIAGENT_TASK_RESUME_SESSION: 'wrong' }, { DIOS_WORK_INPUT: '{"prompt":"other"}' },
    { DIAGENT_TASK_RECEIPT: '' }, { DIOS_RUN_ID: 'other' }, { DIOS_ATTEMPT_ID: 'other' }]) {
    await assert.rejects(release(change));
  }
  assert.deepEqual(await readdir(scratch), []);
  const replies = (await Promise.all([release(), release()])).flat();
  assert.ok(replies.every(r => ['released', 'incomplete'].includes(r.status)));
  const released = replies.find(r => r.status === 'released');
  assert.deepEqual(released, { run_id: 'run-1', attempt_id: 'attempt-1', session_id: session.session_id,
    status: 'released', evidence: final.result.evidence });
  await assert.rejects(readdir(scratch), { code: 'ENOENT' });
  const next = join(control, createHash('sha256').update('next').digest('hex'), 'private');
  await mkdir(next, { recursive: true });
  await writeFile(join(next, 'keep'), 'next');
  assert.deepEqual(await release(), [released]);
  assert.deepEqual(await readdir(next), ['keep']);
  assert.deepEqual(await query(), [snapshot]);
  const saved = JSON.parse(await readFile(receipt, 'utf8'));
  await writeFile(receipt, JSON.stringify({ ...saved, summary: 'other result' }));
  await assert.rejects(query(), e => !e.stdout.includes('other result'));
  await assert.rejects(run(), e => !e.stdout.includes('other result') && e.stdout.includes('"type":"error"'));
  assert.equal(requests.length, 1);

  // A cleanup fault must not overwrite a completed turn.
  const preload = join(workspace, 'cleanup.mjs');
  await writeFile(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const remove = fs.rm, write = fs.writeFile;
    let blocked = false;
    fs.writeFile = async (path, ...args) => {
      if (blocked && String(path).includes('/private/')) throw new Error('read-only scratch');
      return write(path, ...args);
    };
    fs.rm = async (path, ...args) => {
      if (String(path).includes('diagent-dsh-')) {
        blocked = true;
        throw new Error('busy');
      }
      return remove(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const [other, completed] = await run({ DIOS_ATTEMPT_ID: 'cleanup', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href });
  assert.equal(completed.type, 'result');
  assert.equal((await release({ DIOS_ATTEMPT_ID: 'cleanup', DIAGENT_TASK_RESUME_SESSION: other.session_id,
    DIAGENT_TASK_RECEIPT: completed.result.evidence[0] }))[0].status, 'quarantined');
});

async function managedStopFixture(context, setup, extra = {}) {
  const { workspace, control } = await protocolFixture(context);
  const path = join(workspace, 'task.json');
  await writeFile(path, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
  } } }, task: { task: 'placeholder', workspace, tool_selection: { tool_ids: [] } } }));
  const preload = join(workspace, 'stop.mjs');
  await writeFile(preload, `
    import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
    ${setup}
  `);
  const env = { ...process.env, TASK_CONFIG: path, DIAGENT_TASK_PROTOCOL_DIR: control, DIOS_TOOL_SOCKET: '',
    DIOS_RUN_ID: 'run', DIOS_ATTEMPT_ID: 'attempt', DIOS_WORK_INPUT: '{"prompt":"hello"}',
    DIAGENT_TASK_RESUME_SESSION: '', ...extra };
  const run = (...args) => exec(process.execPath, [...args, 'dist/task/managed.js'], { env, timeout: 15000 });
  const first = await run('--import', pathToFileURL(preload).href).catch(e => e);
  assert.equal(first.code, 1);
  assert.ok(!first.stdout.includes('"type":"result"'));
  await assert.rejects(run(), e => e.code === 1 && e.stdout === first.stdout);
  const dir = join(control, (await readdir(control))[0]);
  assert.ok(!(await readdir(dir)).includes('completed.sha256'));
  const { session_id } = JSON.parse(await readFile(join(dir, 'binding.json')));
  const query = async () => JSON.parse((await exec(process.execPath, ['dist/task/managed.js', '--get-result'], {
    env: { ...env, DIAGENT_TASK_RESUME_SESSION: session_id },
  })).stdout);
  const release = async receipt => JSON.parse((await exec(process.execPath, ['dist/task/managed.js', '--release'], {
    env: { ...env, DIAGENT_TASK_RESUME_SESSION: session_id, DIAGENT_TASK_RECEIPT: receipt, DIOS_TOOL_SOCKET: '' },
  })).stdout);
  return { dir, stdout: first.stdout, query, release };
}

test('managed queries and release reject swapped bindings and seals before cleanup', async context => {
  const { dir, query, release } = await managedStopFixture(context, '', { DIAGENT_TASK_MODEL_REFRESH_PATH: '/missing/refresh' });
  const binding = join(dir, 'binding.json');
  const original = JSON.parse(await readFile(binding, 'utf8'));
  const seal = join(dir, 'failed.sha256');
  const digest = await readFile(seal, 'utf8');
  const receipt = 'sha256:' + digest;
  const failure = await query();
  assert.deepEqual(failure.evidence, [receipt]);

  const rejected = error => error.code === 1 &&
    JSON.parse(error.stdout).code === 'AGENT_EXECUTION_REJECTED';
  for (const change of [{ attempt: 'another' }, { session_id: '' }, { hash: 'changed' }]) {
    await writeFile(binding, JSON.stringify({ ...original, ...change }));
    await assert.rejects(query(), rejected);
    await assert.rejects(release(receipt), rejected);
  }
  await writeFile(binding, JSON.stringify(original));
  await writeFile(seal, receipt);
  await assert.rejects(query(), rejected);
  await assert.rejects(release(receipt), rejected);
  await writeFile(seal, digest);
  await assert.rejects(release(digest), rejected);
  assert.deepEqual(await query(), failure);
  assert.ok(!(await readdir(dir)).includes('release'));
  assert.deepEqual(await readdir(join(dir, 'private')), []);
});

test('managed release never retries cleanup after an exclusive claim without a valid outcome', async context => {
  const { dir, query, release } = await managedStopFixture(context, '', { DIAGENT_TASK_MODEL_REFRESH_PATH: '/missing/refresh' });
  const [receipt] = (await query()).evidence;
  const digest = receipt.slice('sha256:'.length);
  const marker = join(dir, 'release');
  const outcome = join(marker, 'outcome.json');
  const scratch = join(dir, 'private');
  // Simulate exit between exclusive mkdir and outcome publication.
  await mkdir(marker);
  assert.equal((await release(receipt)).status, 'incomplete');
  await writeFile(outcome, '');
  assert.equal((await release(receipt)).status, 'incomplete');
  for (const prior of [
    { receipt: 'other', status: 'released' },
    { receipt: digest, status: 'completed' },
  ]) {
    await writeFile(outcome, JSON.stringify(prior));
    await assert.rejects(release(receipt), error =>
      JSON.parse(error.stdout).code === 'AGENT_EXECUTION_REJECTED');
    assert.deepEqual(JSON.parse(await readFile(outcome)), prior);
  }
  assert.deepEqual(await readdir(scratch), []);
});

test('managed release requires isolation when model broker cleanup is unconfirmed', async context => {
  const { dir, query, release } = await managedStopFixture(context, '', { DIAGENT_TASK_MODEL_REFRESH_PATH: '/missing/refresh' });
  const failure = await query();
  assert.equal(failure.status, 'failed');
  assert.equal((await release(failure.evidence[0])).status, 'quarantined');
  const record = join(dir, 'release', 'outcome.json');
  const prior = await readFile(record, 'utf8');
  assert.equal((await release(failure.evidence[0])).status, 'quarantined');
  assert.equal(await readFile(record, 'utf8'), prior);
  await rename(record, record + '.pending');
  assert.equal((await release(failure.evidence[0])).status, 'incomplete');
  await writeFile(record, '{}');
  await assert.rejects(release(failure.evidence[0]));
});

for (const cause of ['signal', 'timeout']) {
  test('managed cancel leaves unconfirmed ' + cause + ' stop pending on replay', async context => {
    const { dir, stdout, query } = await managedStopFixture(context, `
      const deadline = new AbortController();
      AbortSignal.timeout = () => deadline.signal;
      DeepSeekHarness.prototype.start = async () => {
        if ('${cause}' === 'timeout') deadline.abort(new DOMException('timeout', 'TimeoutError'));
        else { process.emit('SIGTERM'); process.emit('SIGINT'); }
        throw new Error('startup interrupted');
      };
      DeepSeekHarness.prototype.close = async () => { throw new Error('unconfirmed'); };
    `);
    assert.match(stdout, /RESULT_INCOMPLETE/);
    const files = await readdir(dir);
    assert.ok(files.includes('stop_pending') && !files.includes('result.json'));
    assert.equal((await query()).status, 'incomplete');
  });
}

test('managed cancel before Harness startup needs no child exit proof', async context => {
  const { dir, query, release } = await managedStopFixture(context, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const mkdtemp = fs.mkdtemp;
    fs.mkdtemp = async (...args) => {
      if (args[0].includes('diagent-dsh-')) process.emit('SIGTERM');
      return mkdtemp(...args);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(JSON.parse(await readFile(join(dir, 'result.json'))).error_code, 'interrupted');
  assert.ok((await readdir(dir)).includes('stopped'));
  const failure = await query();
  assert.equal(failure.status, 'failed');
  assert.equal(failure.error_code, 'interrupted');
  assert.match(failure.output_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(await query(), failure);
  const residue = join(dir, 'private', 'residue');
  await writeFile(residue, 'unresolved');
  const outcome = await release(failure.evidence[0]);
  assert.equal(outcome.status, 'quarantined');
  await rm(residue);
  assert.deepEqual(await release(failure.evidence[0]), outcome);
  assert.deepEqual(await query(), failure);
  await writeFile(join(dir, 'stopped'), 'wrong-session');
  await assert.rejects(release(failure.evidence[0]));
  await assert.rejects(query);
});

test('managed cancel stops DSH during SDK approval wait without repeating the tool request',
  { skip: process.env.DIAGENT_TEST_DIOS_SDK !== '1' }, async context => {
    const { workspace, control } = await protocolFixture(context);
    const socket = join(workspace, 'sdk.sock');
    const calls = [];
    const waiting = Promise.withResolvers();
    const channel = socketServer(client => client.once('data', data => {
      const { method, params } = JSON.parse(data);
      calls.push(method);
      let value;
      if (method === 'ready') value = params;
      if (method === 'describe') value = { tools: [{ name: 'lookup', description: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
      if (method === 'request' || method === 'advance') value = { id: 'x', state: 'awaiting_approval', expired: false };
      client.end(JSON.stringify({ ok: !!value, value }) + '\n');
      if (method === 'advance') waiting.resolve();
    }));
    await new Promise(resolve => channel.listen(socket, resolve));
    context.after(() => channel.close());
    const server = createServer((req, res) => {
      req.resume();
      const tool = { index: 0, type: 'function', id: 'call-1', function: { name: 'mcp__dios__lookup', arguments: '{}' } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [tool] }, finish_reason: 'tool_calls' }],
      }) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => { server.closeAllConnections(); server.close(); });
    const path = join(workspace, 'task.json');
    await writeFile(path, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
      provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:' + server.address().port + '/v1', api_key: 'fixture',
    } } }, task: { task: 'placeholder', workspace, tool_selection: { tool_ids: [] } } }));
    const env = { ...process.env, TASK_CONFIG: path, DIAGENT_TASK_PROTOCOL_DIR: control, DIOS_TOOL_SOCKET: socket,
      DIOS_RUN_ID: 'run', DIOS_ATTEMPT_ID: 'attempt', DIOS_WORK_INPUT: '{"prompt":"hello"}',
      DIAGENT_TASK_RESUME_SESSION: '' };
    const task = exec(process.execPath, ['dist/task/managed.js'], { env, timeout: 30000, killSignal: 'SIGKILL' });
    context.after(() => task.child.kill('SIGKILL'));
    await Promise.race([waiting.promise, task]);
    const binding = join(control, (await readdir(control))[0], 'binding.json');
    const { session_id } = JSON.parse(await readFile(binding, 'utf8'));
    const reply = await exec(process.execPath, ['dist/task/managed.js', '--get-result'], {
      env: { ...env, DIAGENT_TASK_RESUME_SESSION: session_id },
    });
    assert.equal(JSON.parse(reply.stdout).status, 'incomplete');
    task.child.kill('SIGTERM');
    setTimeout(() => task.child.kill('SIGINT'), 100).unref();
    const interrupted = e => e.code === 1 && e.stdout.includes('AGENT_EXECUTION_REJECTED') && !e.stdout.includes('"type":"result"');
    await assert.rejects(task, interrupted);
    await assert.rejects(exec(process.execPath, ['dist/task/managed.js'], { env }), interrupted);
    assert.equal(calls.filter(method => method === 'request').length, 1);
    const dir = join(control, (await readdir(control))[0]);
    assert.equal(await readFile(join(dir, 'stopped'), 'utf8'), JSON.parse(await readFile(join(dir, 'binding.json'))).session_id);
    assert.equal(JSON.parse(await readFile(join(dir, 'result.json'))).error_code, 'interrupted');
    await new Promise(resolve => channel.close(resolve));
    const revoked = { ...env, TASK_CONFIG: '', DIAGENT_TASK_RESUME_SESSION: session_id };
    const failure = await exec(process.execPath, ['dist/task/managed.js', '--get-result'], { env: revoked });
    const cleanup = await exec(process.execPath, ['dist/task/managed.js', '--release'], {
      env: { ...revoked, DIAGENT_TASK_RECEIPT: JSON.parse(failure.stdout).evidence[0] },
    });
    assert.equal(JSON.parse(cleanup.stdout).status, 'released');
    assert.ok(!(await readdir(dir)).includes('completed.sha256'));
  });

test('managed DSH waits for the SDK session and refuses a conflicting owner before discovery',
  { skip: process.env.DIAGENT_TEST_DIOS_SDK !== '1' }, async context => {
    const { workspace, control } = await protocolFixture(context);
    const calls = [];
    const socket = join(workspace, 'sdk.sock');
    const server = socketServer(client => client.once('data', data => {
      calls.push(JSON.parse(data));
      const error = calls.length === 1 ? 'TOOL_SESSION_NOT_READY' : 'SESSION_CHANGED';
      client.end(JSON.stringify({ ok: false, error }) + '\n');
    }));
    await new Promise(resolve => server.listen(socket, resolve));
    context.after(() => server.close());
    const path = join(workspace, 'task.json');
    await writeFile(path, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
      provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture',
    } } }, task: { task: 'placeholder', workspace, tool_selection: { tool_ids: [] } } }));
    await assert.rejects(exec(process.execPath, ['dist/task/managed.js'], { timeout: 50000, env: {
      ...process.env, TASK_CONFIG: path, DIAGENT_TASK_PROTOCOL_DIR: control, DIOS_TOOL_SOCKET: socket,
      DIOS_RUN_ID: 'run', DIOS_ATTEMPT_ID: 'attempt', DIOS_WORK_INPUT: '{"prompt":"hello"}',
    } }), e => {
      const [session, failure] = e.stdout.trim().split('\n').map(line => JSON.parse(line));
      assert.equal(failure.code, 'AGENT_EXECUTION_REJECTED');
      assert.deepEqual(calls, Array(2).fill({ method: 'ready', params: { session_id: session.session_id } }));
      return true;
    });
  });

for (const suffix of ['', 'output']) {
  test(`protocol accepts output inside its own directory: ${suffix || 'root'}`, async context => {
    const { workspace, control, config } = await protocolFixture(context);
    const protocol = await TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: control },
      { ...config, outputDir: join(control, suffix) });
    await writeFile(join(protocol.runDirectory, 'private.txt'), 'protocol-owned');
    await protocol.finish('completed', config, 'Done');
    assert.deepEqual(JSON.parse(await readFile(join(control, 'result.json'), 'utf8')).artifacts, []);
    assert.deepEqual(await readdir(workspace), []);
  });
}

test('protocol rejects output outside both authorized directories', async context => {
  const { workspace, control, config } = await protocolFixture(context);
  await assert.rejects(TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: control },
    { ...config, outputDir: resolve(workspace, '../outside') }), TaskConfigError);
});

test('workspace output collects artifacts and tolerates a removed run directory', async context => {
  const { workspace, control, config } = await protocolFixture(context);
  const protocol = await TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: control },
    { ...config, outputDir: join(workspace, 'output') });
  await writeFile(join(protocol.runDirectory, 'deliverable.txt'), 'artifact');
  await protocol.finish('completed', config, 'Done');
  assert.deepEqual(JSON.parse(await readFile(join(control, 'result.json'), 'utf8')).artifacts,
    ['output/run-task/deliverable.txt']);
  await rm(protocol.runDirectory, { recursive: true });
  await protocol.finish('completed', config, 'Done');
  assert.deepEqual(JSON.parse(await readFile(join(control, 'result.json'), 'utf8')).artifacts, []);
});

for (const mode of ['isolated', 'deleted', 'blocked-text', 'failed-blocked-text', 'shell-deleted', 'linked-files', 'hardlinked-files', 'linked-directory']) {
  test(`main preserves protocol status and steps with ${mode} output`, {
    timeout: 60_000, skip: (mode === 'linked-files' && process.platform === 'win32') || (mode === 'shell-deleted' && process.platform !== 'linux'),
  }, async context => {
    const { workspace, control } = await protocolFixture(context);
    const outputDir = mode === 'isolated' ? control : join(workspace, 'output');
    const runDirectory = join(outputDir, 'run-task');
    const victim = join(workspace, 'protected.txt');
    const outside = join(workspace, 'outside');
    await writeFile(victim, 'protected');
    await mkdir(outside);
    await writeFile(join(outside, 'task_result.txt'), 'protected');
    await writeFile(join(outside, 'task.log'), 'protected');
    let requests = 0;
    let toolResults = '';
    const server = createServer(async (request, response) => {
      requests++;
      let raw = '';
      for await (const chunk of request) raw += chunk;
      toolResults = JSON.stringify(JSON.parse(raw).messages.filter(message => message.role === 'tool'));
      if (mode === 'linked-files' || mode === 'hardlinked-files') {
        await rm(join(runDirectory, 'task.log'));
        const makeLink = mode === 'hardlinked-files' ? link : symlink;
        await makeLink(victim, join(runDirectory, 'task_result.txt'));
        await makeLink(victim, join(runDirectory, 'task.log'));
      }
      if (mode === 'linked-directory') {
        await rm(runDirectory, { recursive: true });
        await symlink(outside, runDirectory, process.platform === 'win32' ? 'junction' : 'dir');
      }
      if (mode === 'deleted') await rm(runDirectory, { recursive: true, force: true });
      if (mode.includes('blocked-text')) {
        await mkdir(join(runDirectory, 'task_result.txt'), { recursive: true });
        await rm(join(runDirectory, 'task.log'), { force: true });
        await mkdir(join(runDirectory, 'task.log'));
      }
      if (mode === 'failed-blocked-text') { response.writeHead(400).end('Model rejected'); return; }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const deleting = mode === 'shell-deleted' && requests === 1;
      response.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', ...(deleting ? {
          tool_calls: [{ index: 0, type: 'function', id: 'delete-run', function: { name: 'shell',
            arguments: JSON.stringify({ command: 'rm -rf output/run-task' }) } }],
        } : { content: 'Done' }) }, finish_reason: deleting ? 'tool_calls' : 'stop' }],
      }) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    context.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const configPath = join(workspace, 'task.json');
    await writeFile(configPath, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
      provider: 'openai', model: 'fixture', base_url: `http://127.0.0.1:${server.address().port}/v1`,
    } } }, task: { task: 'Inspect inputs', workspace, append_output_dir_hint: false } }));
    const execution = exec(process.execPath, ['--disable-sigusr1', 'dist/task/main.js'], { timeout: 50_000, env: {
      ...process.env, TASK_CONFIG: configPath, OUTPUT_DIR: outputDir, TRIGGER_MODE: 'once',
      DIAGENT_TASK_PROTOCOL_DIR: control, DIAGENT_TASK_PAUSE_ON_LIMIT: 'false', DIAGENT_TASK_RESUME_SESSION: '',
      DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_TIMEOUT_MS: '40000',
      DIAGENT_TASK_MODEL_SOCKET: '', DIAGENT_TASK_MODEL_REFRESH_PATH: '',
    } });
    if (mode === 'failed-blocked-text') await assert.rejects(execution, error => error.code === 1);
    else await execution;
    const result = JSON.parse(await readFile(join(control, 'result.json'), 'utf8'));
    assert.equal(result.status, mode === 'failed-blocked-text' ? 'failed' : 'completed');
    assert.equal(result.steps, mode === 'shell-deleted' ? 2 : 1);
    assert.equal(result.error_code, mode === 'failed-blocked-text' ? 'engine_error' : undefined);
    assert.deepEqual(result.artifacts, []);
    if (mode === 'isolated' || mode === 'deleted' || mode === 'shell-deleted') {
      assert.equal(await readFile(join(runDirectory, 'task_result.txt'), 'utf8'), 'Done');
      assert.match(await readFile(join(runDirectory, 'task.log'), 'utf8'), /complete/);
    }
    if (mode === 'shell-deleted') assert.match(toolResults, /exit_code: 0/);
    assert.equal(await readFile(victim, 'utf8'), 'protected');
    assert.equal(await readFile(join(outside, 'task_result.txt'), 'utf8'), 'protected');
    assert.equal(await readFile(join(outside, 'task.log'), 'utf8'), 'protected');
    if (mode === 'isolated') assert.deepEqual(await readdir(workspace), ['outside', 'protected.txt', 'task.json']);
  });
}

for (const surfaceOp of [undefined, 'append', { op: 'replace', startSeq: 17, endSeq: 17 }]) {
  test(`tool results only report executions for surfaceOp=${JSON.stringify(surfaceOp)}`, async context => {
    await mkdir(resolve('.cache'), { recursive: true });
    const directory = await mkdtemp(resolve('.cache/protocol-events-'));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const protocol = await TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: directory }, {
      workspace: directory, outputDir: join(directory, 'output'), subagents: [],
    });
    await protocol.observe({ type: 'tool/result', surfaceOp, data: {
      message: { toolCallId: 'original-call', isError: false },
    } });
    const events = (await readFile(join(directory, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
    const finished = events.filter(event => event.type === 'tool_finished');
    assert.deepEqual(finished.map(event => ({ call_id: event.call_id, success: event.success })),
      typeof surfaceOp === 'object' ? [] : [{ call_id: 'original-call', success: true }]);
    assert.equal(events.length, typeof surfaceOp === 'object' ? 1 : 2);
  });
}

test('a config failure publishes a stable result code', async () => {
  const directory = await mkdtemp(resolve('.task-protocol-failure-'));
  try {
    await writeFailureResult({ DIAGENT_TASK_PROTOCOL_DIR: directory }, 'invalid_config');
    const result = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));

    assert.equal(result.version, 2);
    assert.equal(result.status, 'failed');
    assert.equal(result.error_code, 'invalid_config');
    assert.equal(result.error, 'invalid_config');
    assert.equal(result.steps, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const mode of ['fail', 'pause']) test(`${mode} mode stops before a second upstream request`, { timeout: 60_000 }, async context => {
  await mkdir(resolve('.cache'), { recursive: true });
  const directory = await mkdtemp(resolve('.cache/protocol-step-limit-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'work');
  const control = join(directory, 'control');
  await mkdir(workspace);
  await writeFile(join(workspace, 'input.txt'), 'fixture input');
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'read-input',
        function: { name: 'read', arguments: JSON.stringify({ file_path: join(workspace, 'input.txt') }) },
      }] }, finish_reason: 'tool_calls' }],
    }) + '\n\n');
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const configPath = join(directory, 'task.json');
  await writeFile(configPath, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture-model', base_url: `http://127.0.0.1:${server.address().port}/v1`,
  } } }, task: { task: 'Read input', workspace, recursion_limit: 1, on_step_limit: mode,
    ...(mode === 'pause' ? { tool_selection: { tool_ids: [] } } : {}) } }));
  const execution = exec(process.execPath, ['--disable-sigusr1', 'dist/task/main.js'], { timeout: 50_000, env: {
    ...process.env, TASK_CONFIG: configPath, OUTPUT_DIR: join(workspace, 'output'), TRIGGER_MODE: 'once',
    DIAGENT_TASK_PROTOCOL_DIR: control, DIAGENT_TASK_PAUSE_ON_LIMIT: 'true', DIAGENT_TASK_RESUME_SESSION: '',
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_TIMEOUT_MS: '40000',
    DIAGENT_TASK_MODEL_SOCKET: '', DIAGENT_TASK_MODEL_REFRESH_PATH: '',
  } });
  if (mode === 'fail') await assert.rejects(execution, error => error.code === 1);
  else await execution;
  const result = JSON.parse(await readFile(join(control, 'result.json'), 'utf8'));
  assert.equal(requests.length, 1);
  assert.equal(result.status, mode === 'pause' ? 'paused' : 'failed');
  assert.equal(result.error_code, mode === 'pause' ? undefined : 'step_limit');
});

test('pauses before a new model request and restores the completed shell result', {
  skip: process.platform !== 'linux',
  timeout: 60_000,
}, async () => {
  const directory = await mkdtemp(resolve('.task-protocol-'));
  const workspace = join(directory, 'work');
  const control = join(directory, 'control');
  await mkdir(workspace);
  await mkdir(control);
  const requests = [];
  const replyPrefix = '从原工作区完成任务';
  const longReply = replyPrefix + 'a'.repeat(4095 - replyPrefix.length) + '🙂';
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const hasToolResult = body.messages.some(message => message.role === 'tool'
      && message.content?.includes('fixture-written'));
    const delta = hasToolResult ? { content: longReply } : {
      tool_calls: [{ index: 0, type: 'function', id: 'write-fixture', function: {
        name: 'shell',
        arguments: JSON.stringify({ command: "printf x >> effect.txt; printf fixture-written" }),
      } }],
    };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, reason] of [[{ role: 'assistant' }, null], [delta, null], [{}, hasToolResult ? 'stop' : 'tool_calls']]) {
      response.write('data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
        choices: [{ index: 0, delta: part, finish_reason: reason }],
      }) + '\n\n');
    }
    response.end('data: [DONE]\n\n');
  });
  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', accept);
  });

  const configPath = join(control, 'task.json');
  const refreshPath = join(control, 'refresh.json');
  const env = {
    ...process.env,
    TASK_CONFIG: configPath,
    OUTPUT_DIR: join(workspace, 'output'),
    TRIGGER_MODE: 'once',
    DIAGENT_ENABLE_DIOS_EVENTS: 'false',
    DIAGENT_TASK_MODEL_REFRESH_PATH: refreshPath,
    DIAGENT_TASK_PROTOCOL_DIR: control,
    DIAGENT_TASK_PAUSE_ON_LIMIT: 'true',
    DIAGENT_TASK_TIMEOUT_MS: '20000',
  };

  async function segment(stepLimit, checkpoint = '') {
    await writeFile(configPath, JSON.stringify({
      models: { default_model: 'fixture', models: { fixture: {
        provider: 'openai', model: 'fixture-model',
        base_url: 'http://127.0.0.1:' + server.address().port + '/v1', api_key: 'fixture-key',
      } } },
      task: { task: '运行一次写入工具', workspace, recursion_limit: stepLimit, tool_selection: { tool_ids: ['shell'] } },
    }));
    await writeFile(refreshPath, JSON.stringify({ refresh_token: 'a'.repeat(43) }));
    await exec(process.execPath, ['--disable-sigusr1', 'dist/task/main.js'], {
      env: { ...env, DIAGENT_TASK_RESUME_SESSION: checkpoint }, timeout: 25000,
    });
    return JSON.parse(await readFile(join(control, 'result.json'), 'utf8'));
  }

  try {
    const first = await segment(1);
    assert.equal(first.status, 'paused');
    assert.equal(first.steps, 1);
    assert.equal(requests.length, 1);
    assert.equal(await readFile(join(workspace, 'effect.txt'), 'utf8'), 'x');
    const events = (await readFile(join(control, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(event => event.type === 'tool_started' && event.tool === 'shell'));
    assert.ok(events.some(event => event.type === 'tool_finished' && event.success));

    const second = await segment(2, first.checkpoint_ref);
    assert.equal(second.status, 'completed');
    assert.match(second.summary, /从原工作区完成任务/);
    assert.equal(second.summary.length, 4096);
    assert.ok(second.summary.isWellFormed());
    assert.equal(requests.length, 2);
    assert.ok(requests[1].messages.some(message => message.role === 'tool'));
    assert.equal(await readFile(join(workspace, 'effect.txt'), 'utf8'), 'x');
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
