/** 验证 DiOS 用来探测常驻 DiAgent 的 HTTP 契约。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, mkdtempDisposable, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { writeChatProfile } from '../dist/dsh/profile.js';
import { completeChat } from '../dist/service/chat.js';
import { createServiceServer } from '../dist/service/server.js';
import * as serviceServer from '../dist/service/server.js';
import { assertProfile } from './profile-contract.mjs';
import { LegacySessions } from '../dist/service/legacy-sessions.js';

test('session byte budget evicts oldest messages using UTF-8 size', () => {
  const older = { role: 'user', content: '旧'.repeat(20) };
  const latest = { role: 'assistant', content: '新'.repeat(20) };
  const sessions = new LegacySessions({ MAX_HISTORY_BYTES: String(Buffer.byteLength(JSON.stringify([latest]))) });
  sessions.append('session', [], [older, latest]);
  assert.deepEqual(sessions.get('session'), [latest]);
  sessions.append('oversized', [], [{ role: 'user', content: '🙂'.repeat(100) }]);
  assert.deepEqual(sessions.get('oversized'), []);
  assert.deepEqual(sessions.list().map(row => row.session_id), ['session']);
});

test('global byte budget evicts least recently used sessions and releases deleted bytes', () => {
  const message = { role: 'user', content: '消息🙂' };
  const budget = Buffer.byteLength(JSON.stringify([message])) * 2;
  const sessions = new LegacySessions({ MAX_TOTAL_HISTORY_BYTES: String(budget) });
  sessions.append('oldest', [], [message]);
  sessions.append('second', [], [message]);
  sessions.get('oldest');
  sessions.append('third', [], [message]);
  assert.deepEqual(sessions.list().map(row => row.session_id), ['oldest', 'third']);
  sessions.delete('oldest');
  sessions.append('fourth', [], [message]);
  assert.deepEqual(sessions.list().map(row => row.session_id), ['third', 'fourth']);
});

test('reading session history cannot mutate retained messages or bypass byte accounting', () => {
  const message = { role: 'user', content: 'saved' };
  const sessions = new LegacySessions({});
  sessions.append('session', [], [message]);
  const history = sessions.get('session');
  history[0].content = 'changed';
  history.push({ role: 'assistant', content: 'injected' });
  assert.deepEqual(sessions.get('session'), [message]);
});

test('unexpected request failure closes the response without rejecting cleanup', { timeout: 5_000 }, async () => {
  const service = createServiceServer();
  service.prependListener('request', (_request, response) => {
    response.end = () => { throw new Error('fixture response failure'); };
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  try {
    await assert.rejects(fetch('http://127.0.0.1:' + service.address().port + '/v1/sessions',
      { signal: AbortSignal.timeout(1_000) }), /fetch failed/);
  } finally { await service.shutdown(100); }
});

test('service shutdown bounds cleanup of an unfinished request body', { timeout: 5_000 }, async () => {
  const service = createServiceServer();
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const incoming = once(service, 'request');
  const request = httpRequest('http://127.0.0.1:' + service.address().port + '/v1/chat/completions', { method: 'POST' });
  const disconnected = new Promise(resolve => request.once('error', resolve));
  request.write('{');
  await incoming;
  try {
    await service.shutdown(25);
    await disconnected;
    assert.equal(service.listening, false);
  } finally { request.destroy(); await service.shutdown(); }
});

for (const signal of ['SIGTERM', 'SIGINT']) test(`service entrypoint exits cleanly after ${signal}`, { timeout: 10_000 }, async context => {
  const hook = `import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(_port, ...args) {
      this.once('listening', () => process.send({ port: this.address().port }));
      return listen.call(this, 0, ...args);
    };
    process.on('message', signal => process.emit(signal));`;
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), 'dist/service/server.js'], {
    env: { ...process.env, DIAGENT_SERVICE_HOST: '127.0.0.1', DIAGENT_SERVICE_PORT: '8000' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  context.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, 'exit');
  const [{ port }] = await once(child, 'message');
  assert.equal((await fetch('http://127.0.0.1:' + port + '/health')).status, 200);
  // Windows 不投递 POSIX 信号，通过 IPC 触发同一个进程信号监听器。
  if (process.platform === 'win32') child.send(signal);
  else child.kill(signal);
  assert.deepEqual(await exited, [0, null]);
});

for (const connection of [
  { url: 'http://127.0.0.1:1', headers: { Authorization: 'Bearer fixture' } },
  { url: 'http://user:fixture@127.0.0.1:1' },
  { url: 'http://127.0.0.1:1?key=fixture' },
]) test('managed shell refuses local MCP credentials ' + JSON.stringify(connection), () => withChatFixture(async (_send, received, _base, env) => {
  const config = join(env.AGENT_WORKSPACE, 'mcp.json');
  await writeFile(config, JSON.stringify({ local: { transport: 'streamable_http', ...connection } }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let completion;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    completion = completeChat({ model: 'fixture-model', messages: [{ role: 'user', content: 'Inspect' }], tool_selection: { tool_ids: ['shell'] } },
      { ...env, MCP_CONFIG_PATH: config }, AbortSignal.timeout(15000), { token: 'fixture-model-grant' });
  } finally { Object.defineProperty(process, 'platform', platform); }
  await assert.rejects(completion, error => error.status === 400 && /locally configured MCP connection credentials/.test(error.message));
  assert.equal(received.length, 0);
}, { modelProxy: true }));

async function chatProfileRows(toolIds = [], skillNames = []) {
  await mkdir('.cache', { recursive: true });
  await using home = await mkdtempDisposable(join(process.cwd(), '.cache', 'diagent-chat-profile-'));
  const path = await writeChatProfile({
    model: { name: 'fixture-model', baseURL: 'http://model.test/v1', apiKey: 'fixture' },
    personaPrefix: 'Fixture assistant', temperature: 0.7, stepLimit: 100,
    skillsDir: join(home.path, 'skills'), skillNames, toolIds,
    mcpPlugins: [], history: [], streamText: false,
  }, home.path);
  return JSON.parse(await readFile(path, 'utf8'));
}

test('the default Chat profile gives DSH an explicit empty tool and Skill selection', async () => {
  const rows = await chatProfileRows();
  const entries = rows.flatMap(row => row.insert ?? []);
  const selection = entries.find(row => row.id === 'diagent-tool-selection');
  assertProfile(rows);
  assert.deepEqual(selection.config, { toolIds: [], mcpServerNames: [] });
  assert.equal(rows.find(row => row.id === 'session-log-deepseek').disabled, true);
  assert.deepEqual(entries.map(row => row.id), ['diagent-tool-selection', 'diagent-model-request']);
});

test('a Chat skill grant enables only the skills capability', async () => {
  assertProfile(await chatProfileRows(['skill']), ['skills']);
});

test('a Chat without a skill grant never resolves unselected skill directories', async () => {
  assertProfile(await chatProfileRows([], ['unavailable-skill']));
});

test('a Chat shell grant enables only the shell capability', async () => {
  assertProfile(await chatProfileRows(['shell']), ['shell']);
});

test('GET /health reports the service is alive', async () => {
  const server = createServiceServer();
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/health');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'healthy' });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

async function withChatFixture(run, {
  beforeFinish, interrupt = false, fixtureTool, env, catalogCredential, legacyCatalog, modelProxy,
  replyFor = () => 'A2A reply', onModelClose, onGrantCheck, skills = {}, mcp,
} = {}) {
  await mkdir('.cache', { recursive: true });
  const workspacePath = await mkdtemp(join(process.cwd(), '.cache', 'diagent-chat-'));
  await using workspace = { path: workspacePath, async [Symbol.asyncDispose]() {
    // Windows 可能短暂保留已取消子进程的工作目录句柄，回收时需等待释放。
    await rm(workspacePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
  const received = [];
  const modelProxyPath = mcp?.proxyPath ?? (mcp ? '/api/internal/model-proxy/v1' : '/v1');
  const skillsRoot = join(workspace.path, 'skills');
  for (const [name, instructions] of Object.entries(skills)) {
    const path = join(skillsRoot, name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} catalog fixture\n---\n${instructions}\n`);
  }
  await using model = createServer(async (request, response) => {
    if (onModelClose) response.once('close', () => onModelClose(response.writableEnded));
    if (mcp && request.url === (mcp.path ?? '/api/internal/e2ag/mcp/' + mcp.grantId)) {
      await mcp.handle(request, response);
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (modelProxy && request.url === modelProxyPath + '/grants/check') {
      assert.deepEqual(input, { agent_id: 'fixture-agent', model: 'fixture-model' });
      if (onGrantCheck) {
        await onGrantCheck(request, response);
        return;
      }
      if (mcp && request.headers.authorization === 'Bearer fixture-model-grant') {
        response.setHeader('Content-Type', 'application/json');
        const claim = mcp.claim ? mcp.claim('http://127.0.0.1:' + model.address().port)
          : { grant_id: mcp.grantId, token: mcp.token };
        response.end(JSON.stringify({ mcp_servers: { ledger: claim } }));
        return;
      }
      response.writeHead(request.headers.authorization === 'Bearer fixture-model-grant' ? 204 : 403).end();
      return;
    }
    received.push({ ...input, authorization: request.headers.authorization });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const base = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    const writeChunk = (delta, finish_reason) => response.write('data: ' + JSON.stringify({ ...base,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    const completedTools = input.messages.filter(message => message.role === 'tool').length;
    if (fixtureTool && (!mcp || input.tools?.some(tool => tool.function.name === fixtureTool.name))
      && completedTools < (fixtureTool.rounds ?? 1)) {
      if (fixtureTool.preamble) writeChunk({ role: 'assistant', content: fixtureTool.preamble }, null);
      writeChunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-chat-tool-' + completedTools, type: 'function',
        function: { name: fixtureTool.name, arguments: JSON.stringify(fixtureTool.arguments) },
      }] }, null);
      writeChunk({}, 'tool_calls');
      response.end('data: [DONE]\n\n');
      return;
    }
    writeChunk({ role: 'assistant', content: replyFor(input) }, null);
    if (beforeFinish) {
      await beforeFinish;
      if (interrupt) {
        response.destroy();
        return;
      }
      writeChunk({ content: ' continued' }, null);
    }
    writeChunk({}, 'stop');
    response.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const modelsPath = join(workspace.path, legacyCatalog ? 'active-models.yaml' : 'models.yaml');
  if (legacyCatalog) await writeFile(join(workspace.path, 'models.yaml'), JSON.stringify(legacyCatalog));
  if (!modelProxy) await writeFile(modelsPath, JSON.stringify({ models: { 'fixture-model': {
    provider: 'openai', model: 'fixture-model', base_url: 'http://127.0.0.1:' + model.address().port + '/v1',
    api_key: catalogCredential,
  } } }));

  const serviceEnv = {
    AGENT_WORKSPACE: workspace.path,
    ...(modelProxy ? { DIAGENT_MODEL_PROXY_URL: 'http://127.0.0.1:' + model.address().port + modelProxyPath,
      DIAGENT_MODEL_PROXY_AGENT_ID: 'fixture-agent' }
      : { LLM_MODELS_CONFIG_PATH: modelsPath }),
    AGENT_SYSTEM_PROMPT: 'Reviewer role',
    SKILLS_DIR: skillsRoot,
    ...env,
  };
  await using service = createServiceServer(serviceEnv);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const send = (messages, stream = false, signal, toolSelection, modelGrant) => fetch('http://127.0.0.1:' + service.address().port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(modelGrant ? { 'X-DiAgent-Model-Grant': modelGrant } : {}) },
    body: JSON.stringify({ model: 'fixture-model', stream, messages, tool_selection: toolSelection }), signal,
  });
  await run(send, received, 'http://127.0.0.1:' + service.address().port, serviceEnv, service);
}

test('the configured Chat timeout cancels a pending grant check with HTTP 504', { timeout: 5_000 }, () =>
  withChatFixture(async (send, received) => {
    const response = await send([{ role: 'user', content: 'Review' }], false, AbortSignal.timeout(1_500),
      undefined, 'fixture-model-grant');
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { detail: 'Chat execution timed out' });
    assert.equal(received.length, 0);
  }, { modelProxy: true, env: { DIAGENT_CHAT_TIMEOUT_MS: '25' },
    onGrantCheck: async (_request, response) => { await once(response, 'close'); },
  }));

for (const value of ['', '0', '-1', '1.5', 'NaN', 'Infinity', '2147483648', '9007199254740992', 'abc']) {
  test('service creation rejects invalid Chat timeout ' + JSON.stringify(value), () => {
    assert.throws(() => createServiceServer({ DIAGENT_CHAT_TIMEOUT_MS: value }), /DIAGENT_CHAT_TIMEOUT_MS/);
  });
}

test('service creation accepts the maximum Chat timeout', () => {
  const server = createServiceServer({ DIAGENT_CHAT_TIMEOUT_MS: '2147483647' });
  assert.equal(server.listening, false);
});

test('the service listens on the legacy address by default', () => {
  assert.deepEqual(serviceServer.serviceListenAddress({}), { host: '0.0.0.0', port: 8000 });
});

for (const port of ['1', '8088', '65535']) {
  test('the service accepts deployment host and port ' + port, () => {
    assert.deepEqual(serviceServer.serviceListenAddress({ DIAGENT_SERVICE_HOST: '127.0.0.1', DIAGENT_SERVICE_PORT: port }),
      { host: '127.0.0.1', port: Number(port) });
  });
}

for (const port of ['', ' ', '0', '-1', '1.5', '65536', 'NaN', 'Infinity', 'abc', '1e3', '0x50']) {
  test('the service rejects invalid deployment port ' + JSON.stringify(port), () => {
    assert.throws(() => serviceServer.serviceListenAddress({ DIAGENT_SERVICE_PORT: port }), /DIAGENT_SERVICE_PORT/);
  });
}

test('legacy CloudEvent returns the model response synchronously', { timeout: 45_000 }, () => withChatFixture(async (_send, received, base) => {
  const event = { id: 'event-1', type: 'notes.ready', source: 'fixture/notes', subject: 'draft', data: { label: 'sample' } };
  const response = await fetch(base + '/v1/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'processed', event_id: 'event-1', response: 'A2A reply' });
  const prompt = received[0].messages.find(message => message.content?.includes('[事件通知]'))?.content;
  assert.match(prompt, /notes\.ready.*fixture\/notes.*draft.*sample/s);
}));

test('DiOS Chat accepts its configured reasoning budget', { timeout: 45_000 }, () => withChatFixture(async (_send, received, base) => {
  const response = await fetch(base + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DiAgent-Model-Grant': 'fixture-model-grant' },
    body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'Review draft' }],
      custom_fields: { reasoning: { recursion_limit: 120, max_tool_rounds: 20, middleware: {} } } }),
  });

  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.choices[0].message.content, 'A2A reply');
  assert.equal(received.length, 1);
}, { modelProxy: true }));

test('legacy session ID saves a streaming turn, restores history, and can be deleted', { timeout: 45_000 }, () => withChatFixture(async (_send, received, base) => {
  const sessionId = 'notes/episode';
  const sessionUrl = base + '/v1/sessions/' + encodeURIComponent(sessionId);
  const chat = (content, stream) => fetch(base + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, stream, messages: [{ role: 'user', content }] }),
  });

  const first = await chat('Remember draft alpha', true);
  assert.equal(first.status, 200);
  assert.match(await first.text(), /\[DONE\]/);
  const second = await chat('What was the draft?', false);
  assert.equal(second.status, 200);
  await second.json();
  assert.ok(received[1].messages.some(message => message.role === 'user' && message.content === 'Remember draft alpha'));
  const listing = await (await fetch(base + '/v1/sessions')).json();
  assert.deepEqual(listing.sessions.map(({ session_id, message_count }) => ({ session_id, message_count })), [
    { session_id: sessionId, message_count: 4 },
  ]);
  assert.deepEqual(await (await fetch(sessionUrl)).json(), { session_id: sessionId, messages: [
    { role: 'user', content: 'Remember draft alpha' }, { role: 'assistant', content: 'A2A reply' },
    { role: 'user', content: 'What was the draft?' }, { role: 'assistant', content: 'A2A reply' },
  ] });
  assert.deepEqual(await (await fetch(sessionUrl, { method: 'DELETE' })).json(), { status: 'deleted', session_id: sessionId });
  assert.equal((await fetch(sessionUrl)).status, 404);
}));

test('legacy MCP directory returns tools from deployment configuration', { timeout: 45_000 }, async () => {
  const schema = { type: 'object', properties: { query: { type: 'string' } } };
  await using upstream = createServer(async (request, response) => {
    if (request.method !== 'POST') return response.writeHead(405).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks));
    if (call.id === undefined) return response.writeHead(202).end();
    assert.equal(request.headers.authorization, 'Bearer fixture-mcp');
    const result = call.method === 'initialize' ? { protocolVersion: call.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } }
      : { tools: [
        { name: 'lookup', description: 'Find notes', inputSchema: schema },
        { name: 'unsafe.alias', inputSchema: schema },
        { name: 'shell', inputSchema: schema },
      ] };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  await mkdir('.cache', { recursive: true });
  await using workspace = await mkdtempDisposable(join(process.cwd(), '.cache', 'diagent-chat-mcp-'));
  const configPath = join(workspace.path, 'servers.json');
  await writeFile(configPath, JSON.stringify({ notes: { transport: 'streamable_http',
    url: 'http://127.0.0.1:' + upstream.address().port, headers: { Authorization: 'Bearer fixture-mcp' } } }));
  await withChatFixture(async (_send, received, base) => {
    const response = await fetch(base + '/v1/tools');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tools: [
      { id: 'lookup', name: 'lookup', description: 'Find notes', server: 'mcp', parameters: schema },
    ], total: 1 });
    const chat = await fetch(base + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Find notes' }], tool_selection: { tool_ids: ['lookup'] } }) });
    assert.equal(chat.status, 200, await chat.text());
    assert.deepEqual(received[0].tools.map(tool => tool.function.name), ['mcp__notes__lookup']);
    if (process.platform === 'linux') {
      const shell = await _send([{ role: 'user', content: 'Read a file' }], false, undefined, { tool_ids: ['shell'] });
      assert.equal(shell.status, 400);
      assert.match(await shell.text(), /locally configured MCP connection credentials/);
      assert.equal(received.length, 1);
    }
  }, { env: { MCP_CONFIG_PATH: configPath } });
});

test('legacy routes preserve per-turn authorization and DiOS-owned sessions', { timeout: 45_000 }, () => withChatFixture(async (_send, received, base) => {
  const request = (path, body, grant) => fetch(base + path, {
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    headers: { 'Content-Type': 'application/json', ...(grant ? { 'X-DiAgent-Model-Grant': grant } : {}) },
  });
  const sessions = await request('/v1/sessions');
  assert.equal(sessions.status, 403);
  assert.deepEqual(await sessions.json(), { detail: 'Managed model proxy mode requires the host to manage sessions' });
  const chat = await request('/v1/chat/completions', {
    session_id: 'standalone', messages: [{ role: 'user', content: 'Remember this' }],
  }, 'fixture-model-grant');
  assert.equal(chat.status, 403);
  assert.deepEqual(await chat.json(), { detail: 'Managed model proxy mode requires the host to manage sessions' });
  assert.equal((await request('/v1/tools?model=fixture-model')).status, 403);
  assert.equal((await request('/v1/tools?model=fixture-model', undefined, 'invalid-grant')).status, 403);
  const tools = await request('/v1/tools?model=fixture-model', undefined, 'fixture-model-grant');
  assert.equal(tools.status, 403);
  assert.deepEqual(await tools.json(), { detail: 'Managed model proxy mode requires the host MCP catalog' });
  const event = { id: 'event-1', source: 'fixture/notes', type: 'notes.ready' };
  assert.equal((await request('/v1/events?model=fixture-model', event)).status, 400);
  assert.equal(received.length, 0);
  const processed = await request('/v1/events?model=fixture-model', event, 'fixture-model-grant');
  assert.equal(processed.status, 200);
  assert.equal((await processed.json()).response, 'A2A reply');
}, { modelProxy: true }));

test('non-streaming A2A service request returns the DSH reply', { timeout: 45_000 }, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Review the draft' }]);
  const completion = await response.json();
  assert.equal(response.status, 200, JSON.stringify(completion));
  assert.equal(completion.choices[0].message.content, 'A2A reply');
  assert.equal(received[0].model, 'fixture-model');
  assert.ok(received[0].messages.some(message => message.role === 'user' && message.content === 'Review the draft'));
  assert.match(JSON.stringify(received[0].messages), /Reviewer role/);
  assert.equal(received[0].tools?.length ?? 0, 0);
}));

test('non-streaming Chat sends the supplied transcript to the model in order', { timeout: 45_000 }, () => withChatFixture(async (send, received) => {
  const transcript = [
    { role: 'user', content: 'Call this project Cedar.' },
    { role: 'assistant', content: 'I will call it Cedar.' },
    { role: 'user', content: 'What did we call the project?' },
  ];
  const response = await send([
    { role: 'system', content: 'Review project notes.' },
    transcript[0], { ...transcript[1], tool_calls: [] }, transcript[2],
  ]);
  assert.equal(response.status, 200, await response.text());
  const transcriptContents = new Set(transcript.map(message => message.content));
  assert.deepEqual(received[0].messages
    .filter(message => transcriptContents.has(message.content))
    .map(({ role, content }) => ({ role, content })), transcript);
  assert.match(received[0].messages[0].content, /Review project notes\./);
}));

test('non-streaming Chat rejects tool metadata on the current message', { timeout: 45_000 }, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Review the draft', tool_call_id: 'call-review' }]);
  assert.equal(response.status, 400, await response.text());
  assert.equal(received.length, 0);
}));

const linuxShellTest = { timeout: 45_000, skip: process.platform !== 'linux' };

test('blocked Chat SSE output cannot start an over-budget model request', linuxShellTest, async () => {
  const extraRequest = Promise.withResolvers();
  await withChatFixture(async (_send, received, _base, serviceEnv) => {
    let paused = false;
    const completion = completeChat({
      stream: true, model: 'fixture-model', messages: [{ role: 'user', content: 'Check the draft' }],
      tool_selection: { tool_ids: ['shell'] }, custom_fields: { reasoning: { recursion_limit: 1 } },
    }, serviceEnv, AbortSignal.timeout(30_000), { token: 'fixture-model-grant' }, async (_identity, output) => {
      if (output.type !== 'reasoning') return;
      paused = true;
      await Promise.race([extraRequest.promise, delay(2000, undefined, { ref: false })]);
    });

    await assert.rejects(completion, /step limit|did not complete/);
    assert.equal(paused, true);
    assert.equal(received.length, 1);
  }, {
    modelProxy: true,
    fixtureTool: { name: 'shell', arguments: { command: 'printf checked' }, preamble: 'Checking.' },
    replyFor: () => { extraRequest.resolve(); return 'Done'; },
  });
});

test('DiOS Chat enforces the configured reasoning step and tool budgets', linuxShellTest, () => withChatFixture(async (_send, received, base) => {
  const chat = reasoning => fetch(base + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DiAgent-Model-Grant': 'fixture-model-grant' },
    body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'Review draft' }],
      tool_selection: { tool_ids: ['shell'] }, custom_fields: { reasoning } }),
  });

  const limited = await chat({ recursion_limit: 1 });
  assert.equal(limited.status, 502, await limited.text());
  assert.equal(received.length, 1);

  const completed = await chat({ recursion_limit: 5, max_tool_rounds: 1 });
  assert.equal(completed.status, 200, await completed.text());
  const results = received.at(-1).messages.filter(message => message.role === 'tool');
  assert.equal(results.length, 2);
  assert.match(results[0].content, /reasoning-budget-output/);
  assert.match(results[1].content, /max_tool_rounds/);
}, { modelProxy: true, fixtureTool: { name: 'shell', arguments: { command: 'printf reasoning-budget-output' }, rounds: 2 } }));

async function checkManagedMcp(options = {}) {
  const grantId = '1'.repeat(32);
  const token = 'a'.repeat(43);
  const methods = [];
  const mcp = { grantId, token, ...options, async handle(request, response) {
    if (request.headers.authorization !== (options.authorization ?? 'Bearer ' + (options.token ?? token))) {
      return response.writeHead(401).end();
    }
    if (options.hostHeader && request.headers['x-host'] !== options.hostHeader) return response.writeHead(401).end();
    if (request.method !== 'POST') return response.writeHead(405).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString());
    methods.push(call.method);
    if (call.id === undefined) return response.writeHead(202).end();
    const results = {
      initialize: { protocolVersion: call.params?.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'ledger', version: '1' } },
      'tools/list': { tools: [{ name: 'lookup', description: 'Look up fixture data', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: 'lookup-fixture-result' }] },
    };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...(Object.hasOwn(results, call.method)
      ? { result: results[call.method] } : { error: { code: -32601, message: 'Method not found' } }) }));
  } };
  await withChatFixture(async (send, received) => {
    const response = await send([{ role: 'user', content: 'Look up the review' }], true, undefined, { tool_ids: ['mcp'] }, 'fixture-model-grant');
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.deepEqual(received[0].tools.map(tool => tool.function.name), ['mcp__ledger__lookup']);
    assert.match(text, /event: tool_call/);
    assert.match(text, /lookup-fixture-result/);
    assert.equal(methods.filter(method => method === 'tools/call').length, 1);
    const afterLookup = methods.length;
    const textOnly = await send([{ role: 'user', content: 'Review without tools' }], false, undefined,
      { tool_ids: [] }, 'fixture-model-grant');
    assert.equal(textOnly.status, 200, await textOnly.text());
    assert.equal(received.at(-1).tools?.length ?? 0, 0);
    assert.equal(methods.length, afterLookup);
  }, { modelProxy: true, mcp, fixtureTool: { name: 'mcp__ledger__lookup', arguments: {} } });
}

test('managed Chat exposes only MCP tools the DiOS gateway grants', { timeout: 45_000 }, () => checkManagedMcp());

test('managed Chat accepts a JWT in the legacy DiOS MCP grant', { timeout: 45_000 }, () =>
  checkManagedMcp({ token: 'eyJhbGci.test.signature' }));

test('managed Chat calls a generic MCP URL with a Bearer token from a non-DiOS model path', { timeout: 45_000 }, () =>
  checkManagedMcp({ proxyPath: '/llm/v1', path: '/host/mcp', token: 'eyJhbGci.test.signature', hostHeader: 'fixture-tenant',
    claim: base => ({ url: base + '/host/mcp', token: 'eyJhbGci.test.signature',
      grant_id: 'ignored-for-generic-url', headers: { 'X-Host': 'fixture-tenant' } }),
  }));

test('managed Chat calls a generic MCP URL with host-provided headers', { timeout: 45_000 }, () =>
  checkManagedMcp({ proxyPath: '/llm/v1', path: '/host/mcp', authorization: 'Bearer host-header',
    claim: base => ({ url: base + '/host/mcp', headers: { authorization: 'Bearer host-header' } }),
  }));

for (const [label, claim] of [
  ['relative URL', { url: '/mcp' }],
  ['non-string URL', { url: 123 }],
  ['non-HTTP URL', { url: 'file:///host/mcp' }],
  ['URL username', { url: 'http://user@host.test/mcp' }],
  ['URL password', { url: 'https://:password@host.test/mcp' }],
  ['empty token', { url: 'http://host.test/mcp', token: '' }],
  ['unsafe token', { url: 'http://host.test/mcp', token: 'unsafe token' }],
  ['null headers', { url: 'http://host.test/mcp', headers: null }],
  ['array headers', { url: 'http://host.test/mcp', headers: [] }],
  ['string headers', { url: 'http://host.test/mcp', headers: 'header' }],
  ['non-string header value', { url: 'http://host.test/mcp', headers: { 'X-Host': 1 } }],
  ['empty header name', { url: 'http://host.test/mcp', headers: { '': 'value' } }],
  ['CR header name', { url: 'http://host.test/mcp', headers: { 'X-Host\r': 'value' } }],
  ['LF header name', { url: 'http://host.test/mcp', headers: { 'X-Host\n': 'value' } }],
  ['duplicate Authorization', { url: 'http://host.test/mcp', token: 'host-token', headers: { aUtHoRiZaTiOn: 'other' } }],
]) {
  test('managed Chat rejects a generic grant with ' + label, () => withChatFixture(async (_send, received, _base, env) => {
    await assert.rejects(completeChat({ model: 'fixture-model', messages: [{ role: 'user', content: 'Review' }] },
      env, AbortSignal.timeout(3_000), { token: 'fixture-model-grant' }), { message: 'Invalid managed MCP grant' });
    assert.equal(received.length, 0);
  }, { modelProxy: true, mcp: { proxyPath: '/llm/v1', claim: () => claim } }));
}

test('Chat loads only the configured Skill through the native DSH skill tool', { timeout: 45_000 }, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Load the review skill' }], false, undefined, { tool_ids: ['skill'] });
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(received[0].tools.map(tool => tool.function.name), ['skill']);
  assert.match(JSON.stringify(received[0].messages), /review-skill/);
  assert.doesNotMatch(JSON.stringify(received[0].messages), /private-skill/);
  assert.match(received[1].messages.find(message => message.role === 'tool')?.content, /review-instructions-fixture/);
}, {
  skills: { 'review-skill': 'review-instructions-fixture', 'private-skill': 'private-instructions-fixture' },
  fixtureTool: { name: 'skill', arguments: { name: 'review-skill' } },
  env: { DIAGENT_SKILL_NAMES: '["review-skill"]' },
}));

test('Chat runs shell using only the per-turn model proxy grant without a model catalog', linuxShellTest, () => withChatFixture(async (send, received) => {
  const messages = [{ role: 'user', content: 'Print the fixture marker' }];
  const selection = { tool_ids: ['shell'] };
  const denied = await send(messages, false, undefined, selection);
  assert.equal(denied.status, 400, await denied.text());
  assert.equal(received.length, 0);
  const foreignGrant = await send(messages, false, undefined, selection, 'other-agent-grant');
  assert.equal(foreignGrant.status, 403, await foreignGrant.text());
  assert.equal(received.length, 0);

  const response = await send(messages, false, undefined, selection, 'fixture-model-grant');
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(received.map(request => request.authorization), ['Bearer fixture-model-grant', 'Bearer fixture-model-grant']);
  assert.match(received[1].messages.find(message => message.role === 'tool')?.content, /chat-shell-output/);
}, { modelProxy: true, fixtureTool: { name: 'shell', arguments: { command: "printf 'chat-shell-output'" } } }));

test('Chat exposes only selected shell and returns its result to the model', linuxShellTest, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Print the fixture marker' }], false, undefined, { tool_ids: ['shell'] });
  const completion = await response.json();
  assert.equal(response.status, 200, JSON.stringify(completion));
  assert.deepEqual(received[0].tools.map(tool => tool.function.name), ['shell']);
  assert.match(JSON.stringify(received[1].messages.find(message => message.role === 'tool')?.content), /chat-shell-output/);
}, { fixtureTool: { name: 'shell', arguments: { command: "printf 'chat-shell-output'" } } }));

test('Chat rejects a model call to the internal Bash tool', linuxShellTest, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Print the fixture marker' }], false, undefined, { tool_ids: ['shell'] });
  assert.equal(response.status, 200, await response.text());
  const result = JSON.stringify(received[1].messages.find(message => message.role === 'tool')?.content);
  assert.match(result, /only available through shell|unknown tool|not available/i);
  assert.doesNotMatch(result, /unselected-bash-output/);
}, { fixtureTool: { name: 'bash', arguments: { command: "printf 'unselected-bash-output'", description: 'Fixture' } } }));

async function withEventToolFixture(status, run) {
  const submissions = [];
  const event = { event_type: 'ai4r.review.completed', source: 'ai4r/pilot', subject: 'pilot', data: {} };
  const responses = {
    '/api/os/events/catalog': { event_types: [{ type: event.event_type }] },
    '/api/os/connectors/source-patterns': [{ source_pattern: 'ai4r/*', event_types: [event.event_type] }],
    '/api/os/events/manual': { status, event_id: 'fixture-event' },
  };
  await using dios = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer fixture-event-token' || !Object.hasOwn(responses, request.url)) {
      response.writeHead(401).end('{}');
      return;
    }
    if (request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      submissions.push(JSON.parse(Buffer.concat(chunks).toString()));
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(responses[request.url]));
  });
  dios.listen(0, '127.0.0.1');
  await once(dios, 'listening');
  await withChatFixture((send, received) => run(send, received, submissions, event), {
    fixtureTool: { name: 'publish_event', arguments: event },
    env: { DIOS_API: 'http://127.0.0.1:' + dios.address().port, DIAGENT_EVENT_ACCESS_TOKEN: 'fixture-event-token' },
  });
}

test('Chat publishes selected events using only the deployed DiOS endpoint and credential', { timeout: 45_000 }, () =>
  withEventToolFixture('dispatched', async (send, received, submissions, event) => {
    const response = await send([{ role: 'user', content: 'Publish the review' }], false, undefined, { tool_ids: ['publish_event'] });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(received[0].tools.map(tool => tool.function.name), ['publish_event']);
    assert.deepEqual(submissions, [event]);
  }));

test('Chat streams a pending event approval returned by DiOS', { timeout: 45_000 }, () =>
  withEventToolFixture('approval_required', async (send, _received, submissions) => {
    const response = await send([{ role: 'user', content: 'Publish the review' }], true, undefined, { tool_ids: ['publish_event'] });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const approvalFrames = body.split('\n\n').filter(frame => frame.startsWith('event: event_approval\n'));
    assert.deepEqual(approvalFrames, ['event: event_approval\ndata: {"event_id":"fixture-event"}']);
    assert.equal(submissions.length, 1);
    assert.match(body, /data: \[DONE\]/);
  }));

test('Chat streams tool progress and keeps pre-tool text out of the answer', linuxShellTest, () => withChatFixture(async send => {
  const response = await send([{ role: 'user', content: 'Print the fixture marker' }], true, undefined, { tool_ids: ['shell'] });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const frames = body.trim().split('\n\n');
  assert.equal(frames.pop(), 'data: [DONE]');
  const chunks = frames.map(frame => JSON.parse(frame.split('\n').find(line => line.startsWith('data: ')).slice(6)));
  assert.deepEqual(chunks.map(chunk => chunk.type ?? chunk.choices[0].finish_reason
    ?? (chunk.choices[0].delta.reasoning_content ? 'reasoning' : 'content')),
  ['reasoning', 'tool_call_start', 'tool_call_end', 'content', 'stop']);
  const [reasoning, start, end, answer] = chunks;
  assert.equal(reasoning.choices[0].delta.reasoning_content, 'Checking. ');
  assert.equal(start.tool_name, 'shell');
  assert.equal(start.tool_call_id, end.tool_call_id);
  assert.deepEqual(start.arguments, { command: "printf 'chat-shell-output'" });
  assert.match(end.result, /chat-shell-output/);
  assert.ok(end.duration_ms >= 0);
  assert.equal(answer.choices[0].delta.content, 'A2A reply');
  assert.equal(frames.filter(frame => frame.startsWith('event: tool_call\n')).length, 2);
}, { fixtureTool: { name: 'shell', arguments: { command: "printf 'chat-shell-output'" }, preamble: 'Checking. ' } }));

test('a nonzero Shell exit streams a tool failure and the model can still respond', linuxShellTest, () => withChatFixture(async send => {
  const response = await send([{ role: 'user', content: 'Run the fixture' }], true, undefined, { tool_ids: ['shell'] });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.match(body, /"type":"tool_call_error".*"error":".*fixture-stderr/);
  assert.doesNotMatch(body, /"type":"tool_call_end"/);
  assert.match(body, /A2A reply/);
}, { fixtureTool: { name: 'shell', arguments: { command: "printf '%s' fixture-stderr >&2; exit 7" } } }));

test('Chat rejects shell selection on a non-Linux host', { skip: process.platform === 'linux' }, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Review the draft' }], false, undefined, { tool_ids: ['shell'] });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /requires the Linux service image/);
  assert.equal(received.length, 0);
}));

test('Chat refuses shell when the model catalog contains a credential', linuxShellTest, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Review the draft' }], false, undefined, { tool_ids: ['shell'] });
  assert.equal(response.status, 400, await response.text());
  assert.equal(received.length, 0);
}, { catalogCredential: 'fixture-model-credential' }));

test('Chat uses an environment credential for text-only requests and refuses shell', linuxShellTest, () => withChatFixture(async (send, received) => {
  const messages = [{ role: 'user', content: 'Review the draft' }];
  const shell = await send(messages, false, undefined, { tool_ids: ['shell'] });
  assert.equal(shell.status, 400, await shell.text());
  assert.equal(received.length, 0);

  const text = await send(messages);
  assert.equal(text.status, 200, await text.text());
  assert.equal(received[0].authorization, 'Bearer fixture-model-credential');
}, { env: { LLM_OPENAI_API_KEY: 'fixture-model-credential' } }));

test('Chat refuses shell when a previous DiOS model catalog still contains a credential', linuxShellTest, () => withChatFixture(async (send, received) => {
  const response = await send([{ role: 'user', content: 'Review the draft' }], false, undefined, { tool_ids: ['shell'] });
  assert.equal(response.status, 400, await response.text());
  assert.equal(received.length, 0);
}, { legacyCatalog: { models: { 'previous-model': { api_key: 'fixture-legacy-credential' } } } }));

test('Chat rejects unknown tools and respects the deployment event switch', () => withChatFixture(async (send, received) => {
  const messages = [{ role: 'user', content: 'Review the draft' }];
  const unknown = await send(messages, false, undefined, { tool_ids: ['bash'] });
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /Unsupported Chat tool ID/);
  const disabled = await send(messages, true, undefined, { tool_ids: ['publish_event'] });
  assert.equal(disabled.status, 400);
  assert.match(await disabled.text(), /disabled by deployment/);
  assert.equal(received.length, 0);
}, { env: { DIAGENT_ENABLE_DIOS_EVENTS: 'false' } }));

async function withPausedChatStream(run, options = {}) {
  const finish = Promise.withResolvers();
  await withChatFixture(async (send, received) => {
    try {
      const response = await send([{ role: 'user', content: 'Review the draft' }], true, AbortSignal.timeout(35_000));
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /^text\/event-stream/);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let early = '';
      while (!early.includes('A2A reply')) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, early);
        early += chunk.value;
      }
      finish.resolve();
      let rest = '';
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += chunk.value;
      await run(early, rest, received);
    } finally {
      finish.resolve();
    }
  }, { ...options, beforeFinish: finish.promise });
}

test('streams the first text delta before the model completes', { timeout: 45_000 }, () => withPausedChatStream((early, rest) => {
  assert.doesNotMatch(early, /\[DONE\]/);
  const frames = (early + rest).trim().split('\n\n').map(line => line.slice('data: '.length));
  assert.equal(frames.pop(), '[DONE]');
  const chunks = frames.map(frame => JSON.parse(frame));
  assert.equal(chunks.map(chunk => chunk.choices[0].delta.content ?? '').join(''), 'A2A reply continued');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  assert.equal(new Set(chunks.map(chunk => chunk.id)).size, 1);
}));

test('an interrupted model stream emits an error without retrying visible output', { timeout: 45_000 }, () => withPausedChatStream((_early, rest, received) => {
  assert.match(rest, /"error":"DSH chat execution failed"/);
  assert.doesNotMatch(rest, /\[DONE\]|"finish_reason":"stop"/);
  assert.equal(received.length, 1);
}, { interrupt: true }));

test('cancelling a Chat SSE request closes the upstream model stream', { timeout: 45_000 }, async () => {
  const finish = Promise.withResolvers();
  const upstreamClosed = Promise.withResolvers();
  await withChatFixture(async send => {
    try {
      const abort = new AbortController();
      const response = await send([{ role: 'user', content: 'Review the draft' }], true, abort.signal);
      const reader = response.body.getReader();
      const first = await reader.read();
      assert.match(new TextDecoder().decode(first.value), /A2A reply/);
      abort.abort();
      await assert.rejects(reader.read(), { name: 'AbortError' });
      assert.equal(await Promise.race([
        upstreamClosed.promise,
        once(AbortSignal.timeout(5_000), 'abort').then(() => false),
      ]), true);
    } finally {
      finish.resolve();
    }
  }, { beforeFinish: finish.promise, onModelClose: ended => upstreamClosed.resolve(!ended) });
});

test('service shutdown aborts active Chat and closes its listener after cleanup', { timeout: 20_000 }, async () => {
  const finish = Promise.withResolvers();
  const upstreamClosed = Promise.withResolvers();
  await withChatFixture(async (send, _received, base, _env, service) => {
    try {
      const response = await send([{ role: 'user', content: 'Review the draft' }], true);
      const reader = response.body.getReader();
      assert.match(new TextDecoder().decode((await reader.read()).value), /A2A reply/);
      const shuttingDown = service.shutdown(5_000);
      assert.equal(service.shutdown(5_000), shuttingDown, 'shutdown is idempotent');
      await shuttingDown;
      assert.equal(service.listening, false);
      await assert.rejects(fetch(base + '/health'));
      assert.equal(await Promise.race([upstreamClosed.promise,
        once(AbortSignal.timeout(2_000), 'abort').then(() => false)]), true);
    } finally { finish.resolve(); }
  }, { beforeFinish: finish.promise, onModelClose: ended => upstreamClosed.resolve(!ended) });
});

test('concurrent Chat requests keep their output and tool records separate', linuxShellTest, () => withChatFixture(async send => {
  const prompts = ['Draft Cedar', 'Draft Maple'];
  const rounds = await Promise.all(prompts.map(async prompt => {
    const response = await send([{ role: 'user', content: prompt }], true, undefined, { tool_ids: ['shell'] });
    assert.equal(response.status, 200);
    const text = await response.text();
    const chunks = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
    assert.equal(chunks.filter(chunk => chunk.type === 'tool_call_end').length, 1);
    const reply = chunks.find(chunk => chunk.choices?.[0].delta.content);
    assert.equal(reply?.choices[0].delta.content, 'Reviewed ' + prompt);
    assert.doesNotMatch(text, new RegExp(prompts.find(value => value !== prompt)));
    return reply.id;
  }));
  assert.notEqual(rounds[0], rounds[1]);
}, {
  fixtureTool: { name: 'shell', arguments: { command: 'printf concurrency-fixture' } },
  replyFor: input => 'Reviewed ' + input.messages.find(message => /^Draft (Cedar|Maple)$/.test(message.content)).content,
}));

test('rejects a non-boolean stream option before starting DSH', async () => {
  await using service = createServiceServer({});
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const response = await fetch('http://127.0.0.1:' + service.address().port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stream: 'yes', messages: [{ role: 'user', content: 'Review the draft' }] }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).detail, /stream/);
});
