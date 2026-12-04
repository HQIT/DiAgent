/** 回放两个独立 Task 进程使用同一个检查点。 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink, link } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { TaskResultProtocol, writeFailureResult } from '../dist/task/result-protocol.js';
import { TaskConfigError } from '../dist/task/config.js';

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
