/** 通过 Cordis 工具钩子验证循环告警、执行拒绝和进展恢复。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { loadTaskConfig } from '../dist/task/config.js';
import { DshTurnError, runDshTask } from '../dist/dsh/task-runtime.js';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { apply } from '../dist/dsh/plugins/loop-guard.js';

function guard(config = {}) {
  const handlers = new Map();
  apply({ on(event, handler) { handlers.set(event, handler); } }, config);
  const agent = {};
  const run = async (name, args, text = 'unchanged output', isError = false, owner = agent, parent = undefined, beforePost = undefined) => {
    const execution = { agent: owner, name, arguments: args, token: {}, ...(parent === undefined ? {} : { parent }) };
    const decision = await (handlers.get('tools/pre-execute')?.(execution, async () => ({ kind: 'allow' }))
      ?? { kind: 'allow' });
    if (decision.kind !== 'allow') {
      await handlers.get('tools/post-execute')?.(execution, {
        isError: true, content: [{ type: 'text', text: decision.reason }],
      }, async () => ({ kind: 'accept' }));
      return decision;
    }
    await beforePost;
    const result = { isError, content: [{ type: 'text', text }] };
    return await (handlers.get('tools/post-execute')?.(execution, result, async () => ({ kind: 'accept' }))
      ?? { kind: 'accept' });
  };
  run.request = (owner = agent, next = async () => ({ model: 'fixture' })) =>
    handlers.get('agent/request')?.({ agent: owner, step: 1 }, next) ?? next();
  return run;
}

test('consecutive denials trip only their agent before the next request', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3, maxConsecutiveDenies: 2 });
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  assert.equal((await run('inspect', {})).kind, 'deny');
  await run.request();
  assert.equal((await run('inspect', {})).kind, 'deny');
  let requests = 0;
  await assert.rejects(run.request(undefined, async () => { requests++; }),
    error => error instanceof HarnessError && error.code === 'DIAGENT_LOOP_GUARD');
  assert.equal(requests, 0);
  assert.deepEqual(await run.request({}), { model: 'fixture' });
});

test('a non-denied top-level completion resets the denial counter', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3, maxConsecutiveDenies: 2 });
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  await run('inspect', {});
  await run.request();
  await run('edit', {}, 'new evidence');
  await run.request();
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  assert.equal((await run('inspect', {})).kind, 'deny');
  assert.deepEqual(await run.request(), { model: 'fixture' });
  await run('inspect', {});
  await assert.rejects(run.request(), error => error.code === 'DIAGENT_LOOP_GUARD');
});

test('nested completions cannot reset top-level denials', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3, maxConsecutiveDenies: 2 });
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  await run('inspect', {});
  await run.request();
  await run('bash', {}, 'ok', false, undefined, {});
  await run('inspect', {});
  await assert.rejects(run.request(), error => error.code === 'DIAGENT_LOOP_GUARD');
});

test('the default circuit breaker tolerates five denials and trips on the sixth', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3 });
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  for (let count = 0; count < 5; count++) {
    assert.equal((await run('inspect', {})).kind, 'deny');
    assert.deepEqual(await run.request(), { model: 'fixture' });
  }
  await run('inspect', {});
  await assert.rejects(run.request(), error => error instanceof HarnessError && error.code === 'DIAGENT_LOOP_GUARD');
});

for (const progressFirst of [false, true]) {
  test(`parallel progress ${progressFirst ? 'before' : 'after'} a denial prevents aborting the next step`, async () => {
    const run = guard({ warnThreshold: 2, blockThreshold: 3, maxConsecutiveDenies: 1 });
    await run('inspect', {});
    await run.request();
    // 同一步的调用已进入 pre-execute 后，控制合法调用完成和拒绝的相对顺序。
    let complete;
    const waiting = new Promise(resolve => { complete = resolve; });
    const progress = run('inspect', {}, 'unchanged output', false, undefined, undefined, waiting);
    await run('inspect', {});
    if (progressFirst) { complete(); await progress; }
    assert.equal((await run('inspect', {})).kind, 'deny');
    if (!progressFirst) { complete(); await progress; }
    assert.deepEqual(await run.request(), { model: 'fixture' });
  });
}

test('parallel denials count once per step and abort after consecutive denied steps', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3, maxConsecutiveDenies: 2 });
  await run('inspect', {});
  await run('inspect', {});
  await run.request();
  const first = await Promise.all([run('inspect', {}), run('inspect', {}), run('inspect', {})]);
  assert.deepEqual(first.map(result => result.kind), ['deny', 'deny', 'deny']);
  assert.deepEqual(await run.request(), { model: 'fixture' });
  await Promise.all([run('inspect', {}), run('inspect', {})]);
  let requests = 0;
  await assert.rejects(run.request(undefined, async () => { requests++; }),
    error => error instanceof HarnessError && error.code === 'DIAGENT_LOOP_GUARD');
  assert.equal(requests, 0);
});

test('incrementing filenames warn on the third result and block the fifth call', async () => {
  const run = guard();
  const results = [];
  for (let number = 18; number <= 22; number++) {
    results.push(await run('process', { path: `t${number}.xlsx` }));
  }
  assert.deepEqual(results.map(result => result.kind), ['accept', 'accept', 'accept', 'accept', 'deny']);
  assert.equal(results[1].additionalContexts, undefined);
  assert.equal(results[2].additionalContexts.length, 1);
  assert.match(results[2].additionalContexts[0].content[0].text, /loop|repeat/i);
  assert.equal(results[3].additionalContexts, undefined);
});

test('different tool outputs continually reset repetition without warnings or denials', async () => {
  const run = guard();
  const results = [];
  for (const text of ['syntax error', 'missing import', 'type mismatch', 'tests failing', 'tests passing', 'build passing']) {
    results.push(await run('debug', { path: 'input.txt' }, text));
  }
  assert.ok(results.every(result => result.kind === 'accept' && result.additionalContexts === undefined));
});

test('a different tool resets the consecutive call streak', async () => {
  const run = guard();
  await run('inspect', {});
  await run('inspect', {});
  await run('inspect', {});
  await run('inspect', {});
  await run('edit', {});
  assert.equal((await run('inspect', {})).kind, 'accept');
});

test('digits in tool names do not make different tools share a call signature', async () => {
  const run = guard();
  await run('inspect1', {});
  await run('inspect1', {});
  await run('inspect1', {});
  await run('inspect1', {});
  assert.equal((await run('inspect2', {})).kind, 'accept');
});

test('identical tool errors warn at three and block the fourth attempt', async () => {
  const run = guard();
  await run('inspect', { line: 10 }, 'Error at line 10', true);
  await run('inspect', { line: 20 }, 'Error at line 20', true);
  const warning = await run('inspect', { line: 30 }, 'Error at line 30', true);
  assert.equal(warning.additionalContexts.length, 1);
  assert.equal((await run('inspect', { line: 40 }, 'Error at line 40', true)).kind, 'deny');
});

test('ping-pong warns at three cycles and denies the eighth call', async () => {
  const run = guard();
  const results = [];
  for (const tool of ['inspect', 'edit', 'inspect', 'edit', 'inspect', 'edit', 'inspect', 'edit']) {
    results.push(await run(tool, {}, `${tool} unchanged`));
  }
  assert.ok(results.slice(0, 5).every(result => result.kind === 'accept' && !result.additionalContexts));
  assert.equal(results[5].additionalContexts.length, 1);
  assert.equal(results[6].kind, 'accept');
  assert.equal(results[6].additionalContexts, undefined);
  assert.equal(results[7].kind, 'deny');
});

test('disabling the guard leaves repeated calls untouched', async () => {
  const run = guard({ enabled: false });
  const results = [];
  for (let count = 0; count < 20; count++) results.push(await run('inspect', {}, 'identical error', true));
  assert.ok(results.every(result => result.kind === 'accept' && !result.additionalContexts));
});

test('custom thresholds apply to repeated calls', async () => {
  const run = guard({ warnThreshold: 2, blockThreshold: 3 });
  await run('inspect', {});
  assert.equal((await run('inspect', {})).additionalContexts.length, 1);
  assert.equal((await run('inspect', {})).kind, 'deny');
});

test('raising only the warning threshold still warns before repeated errors are blocked', async () => {
  const run = guard({ warnThreshold: 4 });
  await run('inspect', {}, 'identical error', true);
  await run('inspect', {}, 'identical error', true);
  await run('inspect', {}, 'identical error', true);
  assert.equal((await run('inspect', {}, 'identical error', true)).additionalContexts.length, 1);
  assert.equal((await run('inspect', {}, 'identical error', true)).kind, 'deny');
});

test('separate agents never share repetition history', async () => {
  const run = guard();
  const first = {};
  const second = {};
  await run('inspect', {}, 'same', false, first);
  await run('inspect', {}, 'same', false, first);
  await run('inspect', {}, 'same', false, first);
  await run('inspect', {}, 'same', false, first);
  assert.equal((await run('inspect', {}, 'same', false, second)).kind, 'accept');
  assert.equal((await run('inspect', {}, 'same', false, first)).kind, 'deny');
});

test('argument key ordering and output whitespace do not evade normalization', async () => {
  const run = guard();
  await run('inspect', { offset: 10, path: 'item1.data' }, '  same output \n');
  await run('inspect', { path: 'item2.data', offset: 20 }, 'same output');
  assert.equal((await run('inspect', { offset: 30, path: 'item3.data' }, '\tsame output  ')).additionalContexts.length, 1);
});

test('sequential numeric progress in non-error outputs does not trigger loop protection', async () => {
  const run = guard();
  const results = [];
  for (let i = 1; i <= 6; i++) {
    results.push(await run('shell', { command: `python gen_chart.py ${i}` }, `Saved chart_${i}.png (${40000 + i * 123} bytes)`, false));
  }
  assert.ok(results.every(result => result.kind === 'accept' && !result.additionalContexts));
});

test('nested child tool delegations do not pollute history or trigger false ping-pong', async () => {
  const run = guard();
  const parentToken = {};
  const results = [];
  for (let i = 1; i <= 4; i++) {
    // Inner delegated bash call carries parent token; only top-level shell calls are counted.
    await run('bash', { command: `echo step ${i}` }, 'ok', false, undefined, parentToken);
    results.push(await run('shell', { command: `echo step ${i}` }, 'ok', false));
  }
  assert.equal(results[1].additionalContexts, undefined);
  assert.equal(results[2].additionalContexts.length, 1);
  assert.equal(results[3].kind, 'accept');
  assert.equal((await run('shell', { command: 'echo step 5' }, 'ok', false)).kind, 'deny');
});

test('a meaningful output change resets an established streak', async () => {
  const run = guard();
  await run('inspect', {});
  await run('inspect', {});
  await run('inspect', {}, 'new evidence');
  const result = await run('inspect', {}, 'new evidence');
  assert.equal(result.kind, 'accept');
  assert.equal(result.additionalContexts, undefined);
});

test('denied attempts keep the same pattern blocked until another tool makes progress', async () => {
  const run = guard();
  await run('inspect', {});
  await run('inspect', {});
  await run('inspect', {});
  await run('inspect', {});
  assert.equal((await run('inspect', {})).kind, 'deny');
  assert.equal((await run('inspect', {})).kind, 'deny');
  await run('edit', {}, 'new evidence');
  assert.equal((await run('inspect', {})).kind, 'accept');
});

test('parallel calls with different outputs do not trigger loop protection', async () => {
  const run = guard();
  const results = await Promise.all(['first', 'second', 'third', 'fourth', 'fifth', 'sixth']
    .map(output => run('inspect', {}, output)));
  assert.ok(results.every(result => result.kind === 'accept' && !result.additionalContexts));
});

test('thresholds above the default window still detect consecutive repetitions', async () => {
  const run = guard({ warnThreshold: 18, blockThreshold: 20 });
  const results = [];
  for (let count = 0; count < 20; count++) results.push(await run('inspect', {}));
  assert.equal(results[17].additionalContexts.length, 1);
  assert.equal(results[19].kind, 'deny');
});

test('large outputs with changes beyond the bounded text sample are never treated as unchanged', async () => {
  const run = guard();
  const results = [];
  for (const tail of ['first', 'second', 'third', 'fourth', 'fifth', 'sixth']) {
    results.push(await run('inspect', {}, 'x'.repeat(8192) + tail));
  }
  assert.ok(results.every(result => result.kind === 'accept' && !result.additionalContexts));
});

test('an output of exactly 8192 characters still participates in loop detection', async () => {
  const run = guard();
  const text = 'x'.repeat(8192);
  await run('inspect', {}, text);
  await run('inspect', {}, text);
  assert.equal((await run('inspect', {}, text)).additionalContexts.length, 1);
});

test('changing either ping-pong output resets the alternating streak', async () => {
  const run = guard();
  const results = [];
  for (const [tool, output] of [['inspect', 'old'], ['edit', 'old'], ['inspect', 'old'], ['edit', 'new'],
    ['inspect', 'old'], ['edit', 'new'], ['inspect', 'old'], ['edit', 'new']]) {
    results.push(await run(tool, {}, output));
  }
  assert.ok(results.every(result => result.kind === 'accept'));
  assert.equal(results[5].additionalContexts, undefined);
  assert.equal(results[7].additionalContexts.length, 1);
});

for (const mode of ['recover', 'stubborn', 'parallel-denials', 'progress-first', 'progress-last', 'limit-collision', 'limit-collision-uncheckpointed']) {
test(`real DSH loop guard: ${mode}`, { timeout: 60_000 }, async context => {
  const stubborn = ['stubborn', 'parallel-denials'].includes(mode) || mode.startsWith('limit-collision');
  const mixed = mode.startsWith('progress-');
  const mixedStep = mode === 'progress-first' ? 4 : 5;
  await mkdir(resolve('.cache'), { recursive: true });
  const directory = await mkdtemp(resolve('.cache/loop-guard-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push(JSON.parse(raw));
    const number = requests.length;
    const toolCall = number <= (mixed ? mixedStep : stubborn ? 6 : 5);
    const repeated = { index: 0, type: 'function', id: `read-${number}`, function: {
      name: 'read', arguments: JSON.stringify({ file_path: join(directory, 'input.txt') }),
    } };
    const progress = { index: 1, type: 'function', id: `progress-${number}`, function: {
      name: 'read', arguments: JSON.stringify({ file_path: join(directory, 'progress.txt') }),
    } };
    let calls = [repeated];
    if (number >= 5 && mode === 'parallel-denials') calls = [repeated,
      { ...repeated, index: 1, id: `second-${number}` }, { ...repeated, index: 2, id: `third-${number}` }];
    if (number === mixedStep && mixed) calls = mode === 'progress-first'
      ? [{ ...repeated, id: `progress-${number}` }, { ...repeated, index: 1 }]
      : [repeated, progress];
    const delta = toolCall ? { tool_calls: calls } : { content: 'Stopped repeating' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
    }) + '\n\n');
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await writeFile(join(directory, 'input.txt'), 'same evidence');
  await writeFile(join(directory, 'progress.txt'), 'new evidence');
  const configPath = join(directory, 'task.json');
  await writeFile(configPath, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: `http://127.0.0.1:${server.address().port}/v1`,
  } } }, task: { task: 'Inspect inputs', workspace: directory,
    ...(mode.startsWith('limit-collision') ? { recursion_limit: 6 } : {}),
    ...(mode === 'progress-first' ? { max_parallel_tools: 1 } : {}),
    ...(stubborn || mixed ? { loop_guard: { max_consecutive_denies: mixed ? 1 : 2 } } : {}) } }));
  const config = await loadTaskConfig({ TASK_CONFIG: configPath, DIAGENT_ENABLE_DIOS_EVENTS: 'false' });
  const turnEvents = [];
  const turn = runDshTask(config, directory, AbortSignal.timeout(50_000), () => {}, mode.endsWith('uncheckpointed') ? undefined : {
    home: join(directory, 'home'), sessionId: '11111111-1111-1111-1111-111111111111',
    resume: false, budgetMarker: join(directory, 'limit'),
  }, event => { if (event.type === 'turn/end') turnEvents.push(event); });
  if (stubborn) await assert.rejects(turn, error => {
    assert.ok(error instanceof DshTurnError);
    assert.equal(error.code, 'DIAGENT_LOOP_GUARD', JSON.stringify(turnEvents));
    return true;
  });
  else assert.equal(await turn, 'Stopped repeating');
  assert.equal(requests.length, mixed ? mixedStep + 1 : 6);
  assert.match(JSON.stringify(requests[3].messages), /Loop guard/);
  const deniedStep = mixed ? mixedStep : 5;
  assert.ok(requests[deniedStep].messages.some(message => message.role === 'tool'
    && message.tool_call_id === `read-${deniedStep}` && /Loop guard/.test(JSON.stringify(message.content))));
  if (mixed) assert.ok(requests[mixedStep].messages.some(message => message.role === 'tool'
    && message.tool_call_id === `progress-${mixedStep}`
    && new RegExp(mode === 'progress-first' ? 'same evidence' : 'new evidence').test(JSON.stringify(message.content))));
});
}
