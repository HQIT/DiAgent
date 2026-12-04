/** 通过文件协议验证全会话树轨迹与进度兼容性。 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runDshTask } from '../dist/dsh/task-runtime.js';
import { writeTaskProfile } from '../dist/dsh/profile.js';
import { apply } from '../dist/dsh/plugins/task-trace-stream.js';
import { TaskResultProtocol } from '../dist/task/result-protocol.js';
import { TaskTrace } from '../dist/task/trace.js';

async function fixture(run, env = {}) {
  await mkdir('.cache', { recursive: true });
  const root = await mkdtemp(resolve('.cache/trace-'));
  const config = { workspace: root, outputDir: join(root, 'output'), model: { apiKey: 'private-key' }, subagents: [], stepLimit: 10 };
  try { await run(await TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: root, DIAGENT_TASK_TRACE_LEVEL: 'standard', ...env }, config), root, config); }
  finally { await rm(root, { recursive: true, force: true }); }
}
const lines = async (root, name = 'trace') => (await readFile(join(root, name + '.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);

for (const code of ['EACCES', 'ENOSPC']) test(`trace ${code} does not reject execution or erase observed steps`, () => fixture(async (protocol, root, config) => {
  const append = fs.appendFile;
  const failure = mock.method(fs, 'appendFile', async (file, ...args) => {
    if (String(file).endsWith('trace.ndjson')) throw Object.assign(new Error('fixture trace failure'), { code });
    return append(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const event = { type: 'step/start', data: { turn: 1, step: 1 } };
    await protocol.observeTrace({ sessionId: 'root', isRoot: true, event });
    await protocol.observe(event);
    await protocol.observeTrace({ sessionId: 'root', isRoot: true, event });
    await protocol.finish('completed', config, 'done');
    const result = JSON.parse(await readFile(join(root, 'result.json'), 'utf8'));
    assert.equal(result.status, 'completed');
    assert.equal(result.steps, 1);
  } finally { failure.mock.restore(); syncBuiltinESMExports(); }
}));

test('trace initialization write failure disables optional tracing', () => fixture(async (_protocol, root) => {
  const trace = new TaskTrace(root, 'full', 'private-key');
  await trace.open('root', true);
  await trace.write('root', true, 'finished', {});
}));

test('trace redacts secrets split across token deltas and raw stream chunks', () => fixture(async (protocol, root, config) => {
  const delta = (sessionId, kind, text) => protocol.observeTrace({ sessionId, isRoot: sessionId === 'root',
    event: { type: 'plugin:diagent/task-trace-delta', ignorable: true, data: { kind, text } } });
  await delta('root', 'text', 'safe pri');
  await delta('child', 'text', 'child: ');
  await delta('root', 'reasoning', 'reason: pri');
  await delta('root', 'text', 'vate-');
  await delta('root', 'reasoning', 'vate-key done');
  await delta('root', 'text', 'key reply');
  await delta('child', 'text', 'pri');
  await delta('child', 'text', 'vate-key done');
  await delta('root', 'text', ' partial pri');
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'assistant/attempt', data: {
    turn: 1, step: 1, stream: [
      { type: 'text-chunks', index: 0, time0: 1, texts: ['pri', 'vate-'], dt: [1] },
      { type: 'chunk', time: 3, chunk: { type: 'text-delta', index: 0, text: 'key' } },
      { type: 'tool-call-chunks', index: 1, id: 'call', time0: 1, args: ['pri', 'vate-'], dt: [1] },
      { type: 'chunk', time: 3, chunk: { type: 'tool-call-delta', index: 1, argumentsDelta: 'key' } },
    ],
  } } });
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } });
  await protocol.finish('completed', config, 'done');
  const trace = await lines(root);
  const tokens = (sessionId, kind) => trace.filter(row => row.type === 'assistant_delta' && row.session_id === sessionId && row.data.kind === kind).map(row => row.data.text).join('');
  assert.equal(tokens('root', 'text'), 'safe [redacted] reply partial pri');
  assert.equal(tokens('root', 'reasoning'), 'reason: [redacted] done');
  assert.equal(tokens('child', 'text'), 'child: [redacted] done');
  const stream = trace.find(row => row.type === 'assistant_attempt').data.stream;
  assert.equal(stream.flatMap(row => row.texts ?? [row.chunk?.text ?? '']).join(''), '[redacted]');
  assert.equal(stream.flatMap(row => row.args ?? [row.chunk?.argumentsDelta ?? '']).join(''), '[redacted]');
}, { DIAGENT_TASK_TRACE_LEVEL: 'full', DIAGENT_TASK_TRACE_STREAM_TOKENS: 'true' }));

test('standard trace records child steps and redacts output without changing progress', () => fixture(async (protocol, root, config) => {
  await protocol.observeTrace({ sessionId: 'child', isRoot: false, event: { type: 'step/start', data: { turn: 1, step: 1 } } });
  await protocol.observeTrace({ sessionId: 'child', isRoot: false, event: { type: 'assistant/message', data: {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: 'private-key result' }] }, stream: [],
  } } });
  await protocol.finish('failed', config, '', 'engine_error');
  const trace = await lines(root);
  assert.deepEqual(trace.map(row => row.type), ['started', 'step_started', 'assistant_message', 'finished']);
  assert.equal(trace[1].session_id, 'child');
  assert.equal(trace[1].is_root, false);
  assert.equal(trace[2].data.text, '[redacted] result');
  assert.equal(trace[2].data.stream, undefined);
  assert.deepEqual((await lines(root, 'events')).map(row => row.type), ['started', 'finished']);
}));

for (const env of [
  { DIAGENT_TASK_TRACE_LEVEL: 'invalid' }, { DIAGENT_TASK_TRACE_STREAM_TOKENS: '1' },
  { DIAGENT_TASK_TRACE_LEVEL: 'off', DIAGENT_TASK_TRACE_STREAM_TOKENS: 'true' },
]) test('invalid container trace settings fail before execution ' + JSON.stringify(env), () => fixture(async () => {}, env).then(
  () => assert.fail('Expected invalid trace configuration'), error => assert.equal(error.constructor.name, 'TaskConfigError')));

test('unset container trace keeps the legacy progress-only behavior', () => fixture(async (protocol, root) => {
  assert.equal(protocol.traceStreamTokens, false);
  await assert.rejects(readFile(join(root, 'trace.ndjson')), { code: 'ENOENT' });
}, { DIAGENT_TASK_TRACE_LEVEL: undefined }));

for (const [level, limit] of [['standard', 16 * 1024], ['full', 256 * 1024]]) {
  test(level + ' bounds all nested strings and isolates tool timings by session', () => fixture(async (protocol, root) => {
    const observe = (type, data, sessionId = 'root') => protocol.observeTrace({ sessionId, isRoot: sessionId === 'root', event: { type, data } });
    await observe('turn/start', { turn: 1 });
    await observe('tool/call', { turn: 1, step: 1, callId: 'call', name: 'read', arguments: 'private-key' });
    await observe('tool/call', { turn: 1, step: 1, callId: 'call', name: 'write', arguments: '{}' }, 'child');
    await observe('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call', content: [{ type: 'text', text: 'private-key' }] }, meta: { nested: 'private-key' } }, 'child');
    await observe('tool/result', { turn: 1, step: 1, message: { toolCallId: 'call', content: [{ type: 'text', text: 'private-key' }], isError: true }, error: { code: 'failure', reason: 'private-key' } });
    await observe('system/message', { turn: 1, step: 1, message: { content: 'system prompt private-key' } });
    await observe('user/message', { content: [{ type: 'text', text: 'x'.repeat(limit + 1) }] });
    await observe('assistant/attempt', { turn: 1, step: 1, stream: [{ text: 'private-key' }] });
    await observe('assistant/message', { turn: 1, step: 1, message: { content: [
      { type: 'text', text: 'reply' }, { type: 'reasoning', text: 'reason' }, { type: 'tool-call', id: 'next', name: 'read', arguments: '{}' },
    ] }, stream: [{ text: 'private-key' }], usage: { total: 3 }, interrupted: true });
    await observe('step/end', { turn: 1, step: 1 });
    await observe('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await protocol.observeTrace({ sessionId: 'child', isRoot: false, event: { type: 'plugin:diagent/task-trace-delta', ignorable: true, data: { kind: 'reasoning', text: 'private-key token' } } });
    const trace = await lines(root);
    assert.doesNotMatch(JSON.stringify(trace), /private-key/);
    assert.equal(trace.find(row => row.type === 'tool_result' && !row.is_root).data.tool, 'write');
    assert.equal(trace.find(row => row.type === 'tool_result' && row.is_root).data.tool, 'read');
    assert.ok(trace.find(row => row.type === 'tool_result').data.duration_ms >= 0);
    assert.equal(trace.find(row => row.type === 'user_message').data.content[0].text, 'x'.repeat(limit) + '\n...[truncated]');
    assert.equal(trace.some(row => row.type === 'system_message'), level === 'full');
    assert.equal(trace.find(row => row.type === 'tool_result').data.meta?.nested, level === 'full' ? '[redacted]' : undefined);
    assert.equal(trace.find(row => row.type === 'assistant_attempt').data.chunks_count, 1);
    assert.equal(trace.find(row => row.type === 'assistant_message').data.stream?.[0].text, level === 'full' ? '[redacted]' : undefined);
    assert.deepEqual(trace.find(row => row.type === 'assistant_message').data.tool_calls, [{ id: 'next', name: 'read', arguments: '{}' }]);
    assert.equal(trace.at(-1).type, 'assistant_delta');
    assert.deepEqual(trace.map(row => row.seq), Array.from({ length: trace.length }, (_, index) => index + 1));
  }, { DIAGENT_TASK_TRACE_LEVEL: level }));
}

test('trace ignores tool result replacements and keeps normal and append results', () => fixture(async (protocol, root) => {
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'tool/call', data: {
    turn: 1, step: 1, callId: 'normal-call', name: 'read', arguments: '{}',
  } } });
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'tool/result', surfaceOp: undefined, data: {
    turn: 1, step: 1, message: { toolCallId: 'normal-call', content: [{ type: 'text', text: 'original result' }] },
  } } });
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'tool/result',
    surfaceOp: { op: 'replace', startSeq: 17, endSeq: 17 }, data: {
      turn: 1, step: 1, message: { toolCallId: 'normal-call', content: [{ type: 'text', text: 'compacted result' }] },
    } } });
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'tool/call', data: {
    turn: 1, step: 2, callId: 'append-call', name: 'write', arguments: '{}',
  } } });
  await protocol.observeTrace({ sessionId: 'root', isRoot: true, event: { type: 'tool/result', surfaceOp: 'append', data: {
    turn: 1, step: 2, message: { toolCallId: 'append-call', content: [{ type: 'text', text: 'appended result' }] },
  } } });

  const trace = await lines(root);
  assert.deepEqual(trace.map(row => row.type), ['started', 'tool_call', 'tool_result', 'tool_call', 'tool_result']);
  const results = trace.filter(row => row.type === 'tool_result');
  assert.deepEqual(results.map(row => [row.data.call_id, row.data.tool, row.data.output]), [
    ['normal-call', 'read', [{ type: 'text', text: 'original result' }]],
    ['append-call', 'write', [{ type: 'text', text: 'appended result' }]],
  ]);
  assert.ok(results.every(row => Number.isFinite(row.data.duration_ms) && row.data.duration_ms >= 0));
  assert.deepEqual(trace.map(row => row.seq), [1, 2, 3, 4, 5]);
}));

test('trace cap writes exactly one truncation marker and execution still finishes', () => fixture(async (protocol, root, config) => {
  const content = Array.from({ length: 4096 }, () => ({ type: 'text', text: 'x'.repeat(16 * 1024) }));
  await protocol.observeTrace({ sessionId: 'private-key', isRoot: false, event: { type: 'user/message', data: { content } } });
  await protocol.observeTrace({ sessionId: 'child', isRoot: false, event: { type: 'step/start', data: { turn: 1, step: 1 } } });
  await protocol.finish('failed', config, '', 'engine_error');
  assert.deepEqual((await lines(root)).map(row => row.type), ['started', 'trace_truncated']);
  assert.doesNotMatch(await readFile(join(root, 'trace.ndjson'), 'utf8'), /private-key/);
  assert.ok((await stat(join(root, 'trace.ndjson'))).size <= 64 * 1024 * 1024);
  assert.equal(JSON.parse(await readFile(join(root, 'result.json'), 'utf8')).status, 'failed');
}));

test('trace plugin registers a global stream listener and no request-error interceptor', () => {
  const listeners = [];
  apply({ on: (...args) => listeners.push(args) });
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0][0], 'agent/assistant-stream');
  assert.deepEqual(listeners[0][2], { global: true });
});

test('token trace plugin is inserted only when explicitly enabled', () => fixture(async (_protocol, root) => {
  const config = { model: { name: 'fixture', apiKey: 'fixture', baseURL: 'http://fixture' }, workspace: root,
    systemPrompt: 'Fixture', temperature: 0, toolIds: [], subagents: [], mcpToolNames: [], skillNames: [], skillsDir: root };
  const enabled = JSON.parse(await readFile(await writeTaskProfile(config, root, root, undefined, true), 'utf8'));
  assert.ok(enabled.at(-1).insert.some(row => row.id === 'diagent-task-trace-stream'));
  const disabled = JSON.parse(await readFile(await writeTaskProfile(config, root, root), 'utf8'));
  assert.equal(disabled.at(-1).insert.some(row => row.id === 'diagent-task-trace-stream'), false);
}));

test('real DSH streams root and child reasoning/text before completion', { timeout: 60_000 }, () => fixture(async (protocol, root, base) => {
  const requests = [];
  const model = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    const child = body.messages.some(message => message.role === 'system' && message.content?.includes('Child trace persona'));
    const done = body.messages.some(message => message.role === 'user' && message.content?.includes('child-trace-result'));
    const tools = body.messages.filter(message => message.role === 'tool');
    const call = child || done ? undefined : tools.length ? ['wait_agent', { timeout_ms: 10000 }]
      : ['delegate_reviewer', { name: 'reviewer', description: 'Review', prompt: 'Return child-trace-result' }];
    const delta = call ? { tool_calls: [{ index: 0, id: 'call-' + requests.length, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
      : { content: child ? 'child-trace-result' : 'root-trace-result' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0, delta: { reasoning_content: 'trace reasoning' }, finish_reason: null }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const config = { ...base, model: { name: 'fixture', apiKey: 'private-key', baseURL: 'http://127.0.0.1:' + model.address().port + '/v1' },
    prompt: 'Delegate one review', systemPrompt: 'Root trace persona', temperature: 0, toolIds: [], mcpToolNames: [], skillNames: [], skillsDir: root,
    subagents: [{ name: 'reviewer', description: 'Review', prompt: 'Child trace persona', toolIds: [], skillNames: [] }] };
  const seen = [];
  try {
    const reply = await runDshTask(config, protocol.runDirectory, AbortSignal.timeout(55_000), () => {}, undefined,
      event => protocol.observe(event), { traceStreamTokens: true, sessionId: protocol.traceSessionId,
        onTraceEvent: async info => { seen.push(info); await protocol.observeTrace(info); } });
    assert.equal(reply, 'root-trace-result');
    await protocol.finish('completed', config, reply);
    const trace = await lines(root);
    assert.ok(trace.some(row => row.type === 'assistant_delta' && !row.is_root && row.data.text === 'child-trace-result'));
    assert.ok(trace.some(row => row.type === 'assistant_delta' && row.is_root && row.data.kind === 'reasoning'));
    assert.ok(trace.some(row => row.type === 'step_started' && !row.is_root));
    assert.equal(trace[0].session_id, trace.find(row => row.type === 'step_started' && row.is_root).session_id);
    assert.equal(trace.at(-1).type, 'finished');
    assert.ok(seen.some(info => !info.isRoot));
  } finally { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); }
}, { DIAGENT_TASK_TRACE_STREAM_TOKENS: 'true' }));
