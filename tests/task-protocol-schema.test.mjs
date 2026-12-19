/** 校验发布给调度器的 Task 配置、结果和事件 schema。 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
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
