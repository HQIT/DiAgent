/** 校验发布给调度器的 Task 与 Service 契约。 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';

const root = fileURLToPath(new URL('../', import.meta.url));
const ajv = new Ajv({ allErrors: true, strict: false });

async function schema(name) {
  return JSON.parse(await readFile(join(root, 'schema', name), 'utf8'));
}

test('subagent tool selection rejects patch mutation tools', async () => {
  const validate = new Ajv({ allErrors: true, strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data', subagents: [{
    name: 'reviewer', description: 'Review inputs', prompt: 'Read inputs',
    tool_selection: { tool_ids: ['read'] },
  }] } };
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
  config.task.subagents[0].tool_selection.tool_ids = ['apply_patch'];
  assert.equal(validate(config), false);
});

test('the task schema accepts optional runtime controls and rejects invalid field bounds', async () => {
  const validate = new Ajv({ allErrors: true, strict: false }).compile(await schema('task-config.schema.json'));
  const config = {
    models: { default_model: 'fixture', models: { fixture: {
      provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1', max_tokens: 4096,
    } } },
    task: { task: 'Inspect data', max_parallel_tools: 4, append_output_dir_hint: false,
      read_only_paths: ['/skills', 'reference'], temperature: 0 },
  };
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
  for (const patch of [{ max_parallel_tools: 0 }, { max_parallel_tools: 129 }, { max_parallel_tools: 1.5 },
    { max_parallel_tools: '4' }, { append_output_dir_hint: 'false' }, { read_only_paths: '/skills' },
    { read_only_paths: [1] }, { read_only_paths: [''] }, { read_only_paths: [' '] }, { read_only_paths: ['bad\0path'] },
    { temperature: -1 }, { temperature: 3 }]) {
    assert.equal(validate({ ...config, task: { ...config.task, ...patch } }), false, JSON.stringify(patch));
  }
  for (const max_tokens of [0, -1, 1.5, '4096', 9007199254740992]) {
    assert.equal(validate({ ...config, models: { models: { fixture: {
      ...config.models.models.fixture, max_tokens,
    } } } }), false, String(max_tokens));
  }
});

test('the bundled DSH task config satisfies the published schema', async () => {
  const validate = ajv.compile(await schema('task-config.schema.json'));
  const config = JSON.parse(await readFile(join(root, 'workspace/agent-task.dsh.json'), 'utf8'));

  assert.equal(validate(config), true, JSON.stringify(validate.errors));
});

test('the task schema accepts compaction overrides and rejects invalid bounds', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data', compaction: { auto: false, threshold_ratio: 0.98, headroom_tokens: 0 } } };
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
  for (const compaction of [null, [], { auto: 'false' }, { threshold_ratio: 0.09 }, { threshold_ratio: 0.99 },
    { headroom_tokens: -1 }, { headroom_tokens: 1.5 }, { headroom_tokens: 9007199254740992 }, { typo: true }]) {
    assert.equal(validate({ ...config, task: { ...config.task, compaction } }), false, JSON.stringify(compaction));
  }
});

test('a failed result requires a stable error code', async () => {
  const validate = ajv.compile(await schema('task-result.schema.json'));
  const failed = { version: 2, status: 'failed', summary: '', artifacts: [], steps: 1 };

  assert.equal(validate(failed), false);
  assert.equal(validate({ ...failed, error_code: 'step_limit', error: 'step_limit' }), true,
    JSON.stringify(validate.errors));
});

test('task schema accepts explicit step limit modes and rejects other values', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data' } };
  for (const on_step_limit of ['fail', 'pause']) {
    assert.equal(validate({ ...config, task: { ...config.task, on_step_limit } }), true, JSON.stringify(validate.errors));
  }
  for (const on_step_limit of [null, false, 'stop', 1]) {
    assert.equal(validate({ ...config, task: { ...config.task, on_step_limit } }), false);
  }
});

test('task schema accepts optional loop guard controls and bounds their memory cost', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data', loop_guard: { enabled: false, warn_threshold: 2, block_threshold: 128 } } };
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
  for (const loop_guard of [null, [], false, { enabled: 'false' }, { warn_threshold: 1 }, { warn_threshold: 128 },
    { warn_threshold: 2.5 }, { block_threshold: 2 }, { block_threshold: 129 }, { block_threshold: '5' }, { unknown: true }]) {
    assert.equal(validate({ ...config, task: { ...config.task, loop_guard } }), false, JSON.stringify(loop_guard));
  }
});

test('task schema accepts shell guard opt-out and rejects unknown fields', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data', shell_guard: { enabled: false } } };
  assert.equal(validate(config), true, JSON.stringify(validate.errors));
  for (const shell_guard of [null, [], false, { enabled: 'false' }, { typo: true }]) {
    assert.equal(validate({ ...config, task: { ...config.task, shell_guard } }), false, JSON.stringify(shell_guard));
  }
});

test('task schema bounds the consecutive denial limit', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('task-config.schema.json'));
  const config = { models: { models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://model.test/v1',
  } } }, task: { task: 'Inspect data' } };
  for (const max_consecutive_denies of [1, 2, 6, 128]) {
    assert.equal(validate({ ...config, task: { ...config.task, loop_guard: { max_consecutive_denies } } }), true,
      JSON.stringify(validate.errors));
  }
  for (const max_consecutive_denies of [null, 0, 129, 1.5, '2']) {
    assert.equal(validate({ ...config, task: { ...config.task, loop_guard: { max_consecutive_denies } } }), false);
  }
});

test('task events carry their type-specific fields', async () => {
  const validate = ajv.compile(await schema('task-events.schema.json'));
  const events = [
    { version: 1, seq: 1, at: 1, type: 'started' },
    { version: 1, seq: 2, at: 2, type: 'step_started', steps: 1 },
    { version: 1, seq: 3, at: 3, type: 'tool_started', tool: 'shell', call_id: 'call-1' },
    { version: 1, seq: 4, at: 4, type: 'tool_finished', success: true, call_id: 'call-1' },
    { version: 1, seq: 5, at: 5, type: 'finished', status: 'failed', error: 'step_limit' },
  ];

  for (const event of events) {
    assert.equal(validate(event), true, JSON.stringify({ event, errors: validate.errors }));
  }
  assert.equal(validate({ version: 1, seq: 6, at: 6, type: 'tool_started' }), false);
});

test('contract 0.2 accepts a Service HTTP adapter without Task capabilities', async () => {
  const validate = new Ajv({ strict: false }).compile(await schema('adapter.schema.json'));
  const adapter = {
    contract_version: '0.2', id: 'example', version: '1.0',
    harness: 'fixture', harness_version: '1.0', transport: 'service-http-v1', max_input_bytes: null,
  };
  for (const patch of [{}, { max_input_bytes: 128 }, { transport: 'task-files' }, { transport: 'jsonl-v1' }]) {
    assert.ok(validate({ adapter: { ...adapter, ...patch }, capabilities: [] }), ajv.errorsText(validate.errors));
  }
  for (const patch of [
    { transport: 'service-http-v2' }, { contract_version: '0.1' },
    ...[0, -1, 1.5, true].map(max_input_bytes => ({ max_input_bytes })),
  ]) assert.equal(validate({ adapter: { ...adapter, ...patch }, capabilities: [] }), false, JSON.stringify(patch));
  assert.equal(validate({ adapter, capabilities: ['service-http-v1'] }), false);
});

describe('service-http-v1 text chat', { timeout: 10000 }, async () => {
  const contract = await schema('service-http.schema.json');
  const { request, response, stream, failure } = await schema('service-http.example.json');
  ajv.addSchema(contract);
  const input = ajv.getSchema(contract.$id);
  const reply = ajv.getSchema(contract.$id + '#/definitions/response');
  const chunk = ajv.getSchema(contract.$id + '#/definitions/chunk');
  const { message } = response.choices[0];
  const streaming = { ...request, stream: true };

  test('multi-turn request and optional model reference', () => {
    assert.deepEqual(request.messages.map(m => m.role), ['user', 'assistant', 'user']);
    assert.equal(typeof request.model, 'string');
    for (const invalid of [
      { ...request, model: 42 }, { ...request, stream: 'false' }, { messages: [] },
      { messages: [{ role: 'user' }] }, { messages: [{ role: 'bogus', content: 'text' }] },
    ]) assert.equal(input(invalid), false, JSON.stringify(invalid));
  });

  test('JSON requires nonblank text and an explicit stop', () => {
    assert.ok(reply(response), ajv.errorsText(reply.errors));
    for (const choice of [
      { message }, { message, finish_reason: null }, { message, finish_reason: 'length' },
      { message: { ...message, content: '  ' }, finish_reason: 'stop' },
    ]) assert.equal(reply({ choices: [choice] }), false, JSON.stringify(choice));
    assert.equal(reply({ choices: [] }), false);
    assert.equal(chunk(response), false);
  });

  test('SSE accepts nullable roles in split content and stop frames', () => {
    for (const frame of [stream[1], stream.at(-2)]) {
      assert.equal(frame.choices[0].delta.role, null);
      assert.ok(chunk(frame), ajv.errorsText(chunk.errors));
    }
    assert.ok(chunk({ choices: [{ delta: { content: '收' } }] }));
    assert.equal(chunk({ choices: [{ delta: { role: 'user' } }] }), false);
  });

  test('errors invalidate both JSON and chunks regardless of wording', () => {
    assert.ok(failure.error);
    for (const [validate, sample] of [[reply, response], [chunk, stream[0]]]) {
      assert.equal(validate(failure), false);
      for (const error of ['interrupted', { message: '模型超时' }]) {
        assert.equal(validate({ ...sample, error }), false);
      }
    }
  });

  const event = frame => 'data: ' + (frame === '[DONE]' ? frame : JSON.stringify(frame)) + '\n\n';
  const wire = stream.map(event).join('');
  const partial = stream.slice(0, 2).map(event).join('');
  const stop = event(stream.at(-2));
  const done = event('[DONE]');

  // Check the text fixture's SSE events, not individual TCP reads.
  function replay(body) {
    const events = body.split('\n\n');
    assert.equal(events.pop(), '');
    assert.equal(events.pop(), 'data: [DONE]');
    let text = '';
    for (const [i, line] of events.entries()) {
      assert.ok(line.startsWith('data: '));
      assert.notEqual(line, 'data: [DONE]');
      const frame = JSON.parse(line.slice(6));
      assert.ok(chunk(frame), ajv.errorsText(chunk.errors));
      const choice = frame.choices[0];
      assert.equal(choice.finish_reason === 'stop', i === events.length - 1);
      text += choice.delta.content ?? '';
    }
    assert.ok(text.trim());
    return text;
  }

  test('SSE allows a combined text/stop chunk and requires stop before DONE', () => {
    const combined = { choices: [{ delta: message, finish_reason: 'stop' }] };
    assert.equal(replay(event(combined) + done), message.content);
    for (const invalid of [
      stop + done, partial, partial + stop, partial + done, partial + stop + stop + done,
      partial + done + stop, partial + done + stop + done, wire.slice(0, -1),
      partial + event(failure) + done, partial + event(failure) + stop + done,
    ]) assert.throws(() => replay(invalid), assert.AssertionError, invalid);
  });

  // Loopback only. No model, credentials or Worker are involved.
  async function post(t, body, send, signal) {
    assert.ok(input(body), ajv.errorsText(input.errors));
    const server = createServer();
    server.listen(0, '127.0.0.1');
    t.after(() => { server.closeAllConnections(); server.close(); });
    await once(server, 'listening');
    const served = once(server, 'request').then(async ([req, res]) => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      assert.deepEqual(await json(req), body);
      res.setHeader('Content-Type', body.stream ? 'text/event-stream' : 'application/json');
      if (body.stream) res.write(partial);
      send(res);
    });
    const requestResult = fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', {
      method: 'POST', signal, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    });
    const [result] = await Promise.all([requestResult, served]);
    return result;
  }

  for (const body of [request, { messages: request.messages }]) {
    test('JSON matches split SSE ' + (body.model ? 'with model' : 'without model'), async t => {
      const result = await post(t, body, res => res.end(JSON.stringify(response)));
      assert.equal(result.headers.get('content-type'), 'application/json');
      const complete = await result.json();
      assert.ok(reply(complete));
      const sse = await post(t, { ...body, stream: true }, res => res.end(wire.slice(partial.length)));
      assert.equal(sse.headers.get('content-type'), 'text/event-stream');
      assert.equal(replay(await sse.text()), complete.choices[0].message.content);
    });
  }

  test('HTTP timeout before and after streaming begins', async t => {
    const timeout = await post(t, request, res => res.writeHead(504).end(JSON.stringify({ detail: failure.error })));
    assert.equal(timeout.status, 504);
    assert.equal(reply(await timeout.json()), false);
    const interrupted = await post(t, streaming, res => res.end(event(failure)));
    assert.equal(interrupted.status, 200);
    const failed = await interrupted.text();
    assert.equal(failed, partial + event(failure));
    assert.throws(() => replay(failed), assert.AssertionError);
  });

  for (const [cause, name] of [['disconnect', 'TypeError'], ['cancel', 'AbortError']]) {
    test('partial SSE fails on ' + cause, async t => {
      const controller = new AbortController();
      let pending;
      const held = await post(t, streaming, res => {
        pending = { res, closed: once(res, 'close') };
      }, controller.signal);
      const reader = held.body.pipeThrough(new TextDecoderStream()).getReader();
      let received = '';
      while (received.length < partial.length) {
        const part = await reader.read();
        assert.equal(part.done, false);
        received += part.value;
      }
      assert.equal(received, partial);
      assert.throws(() => replay(received), assert.AssertionError);
      if (cause === 'cancel') controller.abort();
      else pending.res.destroy();
      await assert.rejects(reader.read(), { name });
      await pending.closed;
    });
  }
});

test('DSH declaration pins the shipped versions and only the existing task formats', async () => {
  const validate = ajv.compile(await schema('adapter.schema.json'));
  const pkg = await schema('../package.json');
  const declaration = await schema('dsh-adapter.json');
  assert.ok(validate(declaration), ajv.errorsText(validate.errors));
  const resident = await schema('dsh-resident-adapter.json');
  assert.ok(validate(resident), ajv.errorsText(validate.errors));
  assert.equal(resident.adapter.harness_version, pkg.dependencies['@deepseek-ai/dsh']);
  assert.equal(resident.adapter.transport, 'jsonl-v1');
  assert.ok(resident.capabilities.includes('resident-jsonl-v1'));
  assert.ok(resident.capabilities.includes('resident-tools-v1'));
  assert.ok(resident.capabilities.includes('model-socket-v1'));
  const { adapter, capabilities } = declaration;
  assert.equal(adapter.version, pkg.version);
  assert.equal(adapter.harness_version, pkg.dependencies['@deepseek-ai/dsh']);
  assert.equal(adapter.transport, 'task-files');
  assert.deepEqual(capabilities, ['task-events-v1', 'task-result-v2']);
  for (const key of Object.keys(adapter)) {
    const missing = structuredClone(declaration);
    delete missing.adapter[key];
    assert.equal(validate(missing), false, key);
  }
  assert.equal(validate({ adapter, capabilities: ['unknown'] }), false);
  assert.equal(validate({ adapter, capabilities: [...capabilities, capabilities[0]] }), false);
  assert.equal(validate({ ...declaration, adapter: { ...adapter, contract_version: '0.3' } }), false);
});

test('turn end, paused segment and completed task have distinct evidence', async () => {
  const { input, turn, paused, completed } = await schema('dsh-task.example.json');
  const compile = async name => new Ajv({ strict: false }).compile(await schema(name + '.schema.json'));
  const config = await compile('task-config');
  const event = await compile('task-events');
  const result = await compile('task-result');
  assert.ok(config(input), ajv.errorsText(config.errors));
  assert.ok(input.models.models[input.models.default_model]);
  assert.equal(input.task.on_step_limit, 'pause');
  assert.deepEqual(input.task.tool_selection.tool_ids, []);
  assert.equal(paused.result.steps, input.task.recursion_limit);
  assert.equal(turn.type, 'turn/end');
  assert.equal(result(turn), false);
  for (const [status, sample] of Object.entries({ paused, completed })) {
    assert.equal(sample.events.filter(e => e.type === 'step_started').length, sample.result.steps);
    assert.deepEqual(sample.events.map(e => e.seq), [1, 2, 3]);
    for (const line of sample.events) assert.ok(event(line), ajv.errorsText(event.errors));
    assert.equal(sample.events.at(-1).type, 'finished');
    assert.equal(sample.events.at(-1).status, status);
    assert.ok(result(sample.result), ajv.errorsText(result.errors));
    assert.equal(sample.result.status, status);
  }
  assert.ok(paused.result.checkpoint_ref);
  assert.ok(completed.result.summary);
});
