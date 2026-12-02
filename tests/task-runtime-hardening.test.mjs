/** 验证无界面任务在宿主、文件与模型边界的通用运行契约。 */
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter, once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import { apply as hostTools } from '../dist/dsh/plugins/host-tools.js';
import { apply as fileScope } from '../dist/dsh/plugins/task-file-scope.js';
import { loadTaskConfig } from '../dist/task/config.js';
import { TaskResultProtocol } from '../dist/task/result-protocol.js';
import { selectedSkillRoots, writeTaskProfile } from '../dist/dsh/profile.js';
import { apply as modelRequest } from '../dist/dsh/plugins/model-request.js';

async function hostFailure(context, body, status = 429) {
  const server = createServer((_request, response) => response.writeHead(status).end(body));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  let tool;
  hostTools({ tools: { register(value) { tool = value; } } }, {
    url: `http://127.0.0.1:${server.address().port}/tools/call`, grant: 'fixture',
    tools: [{ name: 'inspect_asset', description: 'Inspect an asset', parameters: { type: 'object' } }],
  });
  let message;
  await assert.rejects(tool.execute({}, { callId: 'fixture-call', signal: new AbortController().signal }), error => {
    assert.match(error.message, new RegExp(`HTTP ${status}`));
    assert.ok(error.message.length <= 1024);
    message = error.message;
    return true;
  });
  return message;
}

test('host errors retain the status, code, message and recovery advice', async context => {
  const message = await hostFailure(context, JSON.stringify({
    error_code: 'quota_exhausted', message: 'Inspection quota exhausted', hint: 'Continue with existing evidence', retryable: false,
  }));
  assert.match(message, /Host tool failed: quota_exhausted/);
  assert.match(message, /Inspection quota exhausted/);
  assert.match(message, /Continue with existing evidence/);
  assert.match(message, /retryable=false/);
});

test('code-only host errors remain recognizable', async context => {
  assert.match(await hostFailure(context, '{"error_code":"some_code"}', 400), /Host tool failed: some_code/);
});

test('host errors support detail and recovery aliases and bound untrusted strings', async context => {
  const message = await hostFailure(context, JSON.stringify({
    error_code: 'invalid_input', detail: 'Use a smaller sample', recovery: 'Inspect metadata first\n' + 'x'.repeat(2000),
    retryable: true, ignored_secret: 'never expose me',
  }), 400);
  assert.match(message, /Use a smaller sample/);
  assert.match(message, /Inspect metadata first/);
  assert.match(message, /retryable=true/);
  assert.doesNotMatch(message, /\n|never expose me/);
});

test('non-JSON host errors expose a bounded single-line snippet', async context => {
  const message = await hostFailure(context, '<html>Gateway unavailable\n' + 'x'.repeat(5000), 502);
  assert.match(message, /Gateway unavailable/);
  assert.doesNotMatch(message, /\n/);
});

test('host errors label an unavailable HTTP status as unknown', async context => {
  const transport = context.mock.method(http, 'request', (_url, _options, receive) => {
    const sending = new EventEmitter();
    sending.end = () => receive(Readable.from(['{"error_code":"transport_failure"}']));
    return sending;
  });
  syncBuiltinESMExports();
  context.after(() => { transport.mock.restore(); syncBuiltinESMExports(); });
  let tool;
  hostTools({ tools: { register(value) { tool = value; } } }, {
    url: 'http://127.0.0.1:8765/tools/call', grant: 'fixture',
    tools: [{ name: 'inspect_asset', description: 'Inspect an asset', parameters: { type: 'object' } }],
  });
  await assert.rejects(tool.execute({}, { callId: 'fixture-call', signal: new AbortController().signal }),
    /Host tool failed: transport_failure \(HTTP unknown\)/);
});

async function taskFixture(context, task = {}, model = {}) {
  await mkdir(resolve('.cache'), { recursive: true });
  const directory = await mkdtemp(resolve('.cache/runtime-hardening-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'work');
  const skills = join(directory, 'skills');
  const home = join(directory, 'home');
  await Promise.all([mkdir(workspace), mkdir(skills), mkdir(home)]);
  const configPath = join(directory, 'task.json');
  await writeFile(configPath, JSON.stringify({
    models: { default_model: 'fixture', models: { fixture: {
      provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:8765/v1', ...model,
    } } },
    task: { task: 'Inspect task inputs', workspace, skills_dir: skills, ...task },
  }));
  const config = await loadTaskConfig({ TASK_CONFIG: configPath, DIAGENT_ENABLE_DIOS_EVENTS: 'false',
    DIAGENT_TASK_MODEL_SOCKET: join(directory, 'model.sock') });
  return { directory, workspace, skills, home, config };
}

test('protocol directory supplies the default output and explicit output settings win', async context => {
  const { directory, workspace } = await taskFixture(context);
  const configPath = join(directory, 'task.json');
  const env = { TASK_CONFIG: configPath, DIAGENT_ENABLE_DIOS_EVENTS: 'false',
    DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control') };
  assert.equal((await loadTaskConfig(env)).outputDir, env.DIAGENT_TASK_PROTOCOL_DIR);
  assert.equal((await loadTaskConfig({ ...env, OUTPUT_DIR: join(workspace, 'output') })).outputDir,
    join(workspace, 'output'));
  const raw = JSON.parse(await readFile(configPath, 'utf8'));
  raw.task.output_dir = 'explicit';
  await writeFile(configPath, JSON.stringify(raw));
  assert.equal((await loadTaskConfig(env)).outputDir, join(workspace, 'explicit'));
  assert.equal((await loadTaskConfig({ ...env, OUTPUT_DIR: join(directory, 'external-output') })).outputDir,
    join(directory, 'external-output'));
});

test('relative protocol directory is omitted from shell guard protected roots', async context => {
  context.mock.property(process, 'platform', 'linux');
  const { directory, home, workspace } = await taskFixture(context, { tool_selection: { tool_ids: ['shell'] } });
  const config = await loadTaskConfig({ TASK_CONFIG: join(directory, 'task.json'),
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_MODEL_SOCKET: join(directory, 'model.sock'),
    DIAGENT_TASK_PROTOCOL_DIR: 'relative-control' });
  assert.equal(config.protocolDir, undefined);
  const rows = JSON.parse(await readFile(await writeTaskProfile(config, home, workspace), 'utf8'));
  assert.deepEqual(rows.at(-1).insert.find(row => row.id === 'diagent-shell-guard').config.protectedRoots, []);
});

test('absolute protocol directory is normalized before profile assembly', async context => {
  const { directory } = await taskFixture(context);
  const config = await loadTaskConfig({ TASK_CONFIG: join(directory, 'task.json'),
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_PROTOCOL_DIR: directory + '/control/../protocol/' });
  assert.equal(config.protocolDir, join(directory, 'protocol'));
});

test('profiles omit artifact hints when run files are outside the writable workspace', async context => {
  const { config, home, directory } = await taskFixture(context, { subagents: [{
    name: 'reviewer', description: 'Review inputs', prompt: 'Read inputs', tool_selection: { tool_ids: [] },
  }] });
  const profile = await writeTaskProfile(config, home, join(directory, 'control/run-task'));
  assert.doesNotMatch(await readFile(profile, 'utf8'), /本次任务的文件产物请写到|本次任务的产物目录/);
});

for (const shell_guard of [null, [], false, { enabled: 'false' }, { typo: true }]) {
  test(`invalid shell guard configuration is rejected: ${JSON.stringify(shell_guard)}`, async context => {
    await assert.rejects(taskFixture(context, { shell_guard }), /task.shell_guard/);
  });
}

test('shell guard configuration parses its explicit opt-out', async context => {
  assert.deepEqual((await taskFixture(context, { shell_guard: { enabled: false } })).config.shellGuard, { enabled: false });
});

test('task shell guard protects authorized roots and is omitted on opt-out', async context => {
  context.mock.property(process, 'platform', 'linux');
  const { config, home, workspace, directory } = await taskFixture(context, {
    read_only_paths: ['/inputs'], tool_selection: { tool_ids: ['shell'] },
  });
  const protocolDir = join(directory, 'protocol');
  const rows = JSON.parse(await readFile(await writeTaskProfile({ ...config, protocolDir }, home, workspace), 'utf8'));
  assert.deepEqual(rows.at(-1).insert.find(row => row.id === 'diagent-shell-guard').config,
    { workspace, protectedRoots: [...config.readOnlyPaths, protocolDir] });
  const disabled = JSON.parse(await readFile(await writeTaskProfile({ ...config, shellGuard: { enabled: false } }, home, workspace), 'utf8'));
  assert.equal(disabled.at(-1).insert.find(row => row.id === 'diagent-shell-guard'), undefined);
});

test('shell guard protects selected skill views, original skill roots and extra snapshots once each', async context => {
  const { config, home, workspace, skills, directory } = await taskFixture(context);
  const selected = join(skills, 'guide');
  const extra = join(directory, 'snapshot');
  await mkdir(selected);
  await writeFile(join(selected, 'SKILL.md'), '# Guide');
  await selectedSkillRoots(skills, ['guide'], home);
  context.mock.property(process, 'platform', 'linux');
  const protocolDir = join(directory, 'protocol');
  const rows = JSON.parse(await readFile(await writeTaskProfile({ ...config,
    toolIds: ['skill', 'shell'], skillNames: ['guide'], extraSkillRoots: [extra],
    readOnlyPaths: [selected, extra, protocolDir], protocolDir,
  }, home, workspace), 'utf8'));
  assert.deepEqual(rows.at(-1).insert.find(row => row.id === 'diagent-shell-guard').config.protectedRoots,
    [join(home, 'selected-skills'), selected, extra, protocolDir]);
});

test('tasks without shell never install the shell guard', async context => {
  context.mock.property(process, 'platform', 'linux');
  const rows = await profileRows(context, { tool_selection: { tool_ids: [] } });
  assert.equal(rows.at(-1).insert.find(row => row.id === 'diagent-shell-guard'), undefined);
});

function scopeGuard(workspace, readOnlyRoots = []) {
  const ctx = new Context();
  const fs = new LocalFileSystem(ctx, { cwd: workspace, diffBasisMaxBytes: 10 * 1024 * 1024 });
  let guard;
  fileScope({ fs, on(_event, handler) { guard = handler; }, workingDirectory: { ensure: async () => workspace } },
    { workspace, readOnlyRoots });
  return (name, args) => guard({ name, arguments: args, signal: new AbortController().signal }, () => ({ kind: 'allow' }));
}

test('task tool selection rejects patch mutation tools', async context => {
  await assert.rejects(taskFixture(context, { tool_selection: { tool_ids: ['apply_patch'] } }), /tool_selection/);
});

for (const tool of ['shell', 'read', 'write', 'edit', 'skill', 'grep', 'glob', 'read_image']) {
  test(`checkpointed tasks accept local tool ${tool}`, async context => {
    const { directory, workspace, config } = await taskFixture(context);
    const protocol = await TaskResultProtocol.open({
      DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control'), DIAGENT_TASK_PAUSE_ON_LIMIT: 'true',
    }, { ...config, outputDir: join(workspace, 'output'), toolIds: [tool] });
    assert.ok(protocol.checkpoint);
  });
}

for (const tool of ['office', 'mcp', 'publish_event', 'web', 'unapproved_business_tool', 'apply_patch']) {
  test(`checkpointed tasks reject nonlocal or unapproved tool ${tool}`, async context => {
    const { directory, workspace, config } = await taskFixture(context);
    await assert.rejects(TaskResultProtocol.open({
      DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control'), DIAGENT_TASK_PAUSE_ON_LIMIT: 'true',
    }, { ...config, outputDir: join(workspace, 'output'), toolIds: [tool] }), /require local tools/);
  });
}

test('file readers may use configured readonly roots while mutations stay in the workspace', async context => {
  const { workspace, skills } = await taskFixture(context);
  await writeFile(join(skills, 'guide.md'), '参考资料\n');
  const guard = scopeGuard(workspace, [skills]);
  assert.equal((await guard('read', { file_path: join(skills, 'guide.md') })).kind, 'allow');
  assert.equal((await guard('write', { file_path: join(skills, 'new.md') })).kind, 'deny');
  assert.equal((await guard('edit', { file_path: join(skills, 'guide.md') })).kind, 'deny');
});

test('an unresolvable optional root does not block another readonly root', async context => {
  const { directory, workspace, skills } = await taskFixture(context);
  await writeFile(join(skills, 'guide.md'), 'approved');
  // 普通文件的子路径不能解析为目录，模拟不可用的可选挂载根。
  const unavailable = join(directory, 'unavailable');
  await writeFile(unavailable, 'not a directory');
  const guard = scopeGuard(workspace, [join(unavailable, 'missing'), skills, skills]);
  assert.equal((await guard('read', { file_path: join(skills, 'guide.md') })).kind, 'allow');
});

test('a missing optional root does not block another readonly root', async context => {
  const { directory, workspace, skills } = await taskFixture(context);
  await writeFile(join(skills, 'guide.md'), 'approved');
  const guard = scopeGuard(workspace, [join(directory, 'missing'), skills]);
  assert.equal((await guard('read', { file_path: join(skills, 'guide.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(directory, 'missing/secret.md') })).kind, 'deny');
});

test('readonly paths may grant a single file without granting its siblings', async context => {
  const { directory, workspace, config, home } = await taskFixture(context, {
    tool_selection: { tool_ids: ['read'] }, read_only_paths: ['../reference.md'],
  });
  await writeFile(join(directory, 'reference.md'), 'approved');
  await writeFile(join(directory, 'private.md'), 'unapproved');
  const scope = await taskScope(config, home, workspace);
  const guard = scopeGuard(workspace, scope.readOnlyRoots);
  assert.equal((await guard('read', { file_path: join(directory, 'reference.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(directory, 'private.md') })).kind, 'deny');
});

test('text read rejects binary content independent of its extension while read_image is unaffected', async context => {
  const { workspace } = await taskFixture(context);
  const path = join(workspace, 'misleading.txt');
  await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x41]));
  const guard = scopeGuard(workspace);
  const decision = await guard('read', { file_path: path });
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /Cannot read binary file as UTF-8 text/);
  assert.equal((await guard('read_image', { file_path: path })).kind, 'allow');
});

test('all read paths use readonly roots', async context => {
  const { directory, workspace, skills } = await taskFixture(context);
  const guard = scopeGuard(workspace, [skills]);
  assert.equal((await guard('glob', { path: skills, pattern: '*' })).kind, 'allow');
  assert.equal((await guard('grep', { path: skills, pattern: 'guide' })).kind, 'allow');
  assert.equal((await guard('read_image', { file_path: join(directory, 'outside.png') })).kind, 'deny');
  assert.equal((await guard('grep', { path: directory, pattern: '.' })).kind, 'deny');
  assert.equal((await guard('glob', { pattern: '*' })).kind, 'allow');
});

test('readonly roots cannot authorize a symlink escaping their resolved directory', async context => {
  const { directory, workspace, skills } = await taskFixture(context);
  await mkdir(join(directory, 'private'));
  await symlink(join(directory, 'private'), join(skills, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await scopeGuard(workspace, [skills])('read', { file_path: join(skills, 'escape/secret.txt') })).kind, 'deny');
});

async function taskScope(config, home, workspace) {
  const rows = JSON.parse(await readFile(await writeTaskProfile(config, home, workspace), 'utf8'));
  return rows.at(-1).insert.find(row => row.id === 'diagent-task-file-scope').config;
}

test('tasks without skill authorization cannot read the skills directory', async context => {
  const { config, home, workspace, skills } = await taskFixture(context, { tool_selection: { tool_ids: ['read'] } });
  await writeFile(join(skills, 'secret.md'), 'unapproved skill');
  const scope = await taskScope(config, home, workspace);
  assert.equal(scope.readOnlyRoots.includes(skills), false);
  assert.equal((await scopeGuard(workspace, scope.readOnlyRoots)('read', { file_path: join(skills, 'secret.md') })).kind, 'deny');
});

test('selected skills allow real and view paths while denying sibling skills', async context => {
  const { config, home, workspace, skills } = await taskFixture(context, {
    tool_selection: { tool_ids: ['skill', 'read'] }, skill_names: ['alpha'],
  });
  await mkdir(join(skills, 'alpha'));
  await mkdir(join(skills, 'beta'));
  await writeFile(join(skills, 'alpha/SKILL.md'), '# Alpha');
  await writeFile(join(skills, 'alpha/guide.md'), 'approved');
  await writeFile(join(skills, 'beta/secret.md'), 'unapproved');
  const scope = await taskScope(config, home, workspace);
  const guard = scopeGuard(workspace, scope.readOnlyRoots);
  assert.equal((await guard('read', { file_path: join(skills, 'alpha/guide.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(home, 'selected-skills/alpha/guide.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(skills, 'beta/secret.md') })).kind, 'deny');
  assert.equal(scope.readOnlyRoots.includes(skills), false);
});

test('named subagents authorize only selected role skills from their own directory', async context => {
  const { config, directory, home, workspace, skills } = await taskFixture(context, {
    tool_selection: { tool_ids: ['read'] }, subagents: [{
      name: 'reviewer', description: 'Review inputs', prompt: 'Read inputs',
      tool_selection: { tool_ids: ['skill', 'read'] }, skill_names: ['alpha'], skills_dir: '../role-skills',
    }],
  });
  const roleSkills = join(directory, 'role-skills');
  await mkdir(join(roleSkills, 'alpha'), { recursive: true });
  await mkdir(join(roleSkills, 'beta'));
  await writeFile(join(roleSkills, 'alpha/SKILL.md'), '# Alpha');
  await writeFile(join(roleSkills, 'alpha/guide.md'), 'approved');
  await writeFile(join(roleSkills, 'beta/secret.md'), 'unapproved');
  const scope = await taskScope(config, home, workspace);
  const guard = scopeGuard(workspace, scope.readOnlyRoots);
  assert.equal(scope.readOnlyRoots.includes(skills), false);
  assert.equal(scope.readOnlyRoots.includes(roleSkills), false);
  assert.equal((await guard('read', { file_path: join(roleSkills, 'alpha/guide.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(home, 'selected-skills-reviewer/alpha/guide.md') })).kind, 'allow');
  assert.equal((await guard('read', { file_path: join(roleSkills, 'beta/secret.md') })).kind, 'deny');
});

test('named subagents without selected skills do not authorize the default skills directory', async context => {
  const { config, home, workspace } = await taskFixture(context, { subagents: [{
    name: 'reviewer', description: 'Review inputs', prompt: 'Read inputs', tool_selection: { tool_ids: [] },
  }] });
  assert.deepEqual((await taskScope(config, home, workspace)).readOnlyRoots, []);
});

test('task profile includes configured skill roots and relative readonly paths', async context => {
  const { config, home, workspace, skills } = await taskFixture(context, { read_only_paths: ['../reference'] });
  config.extraSkillRoots = [skills, skills];
  config.readOnlyPaths.push(skills);
  config.toolIds = ['skill', 'read'];
  const rows = JSON.parse(await readFile(await writeTaskProfile(config, home, workspace), 'utf8'));
  const scope = rows.at(-1).insert.find(row => row.id === 'diagent-task-file-scope');
  assert.deepEqual(scope.config.readOnlyRoots, [skills, resolve(workspace, '../reference')]);
});

const binarySamples = {
  nul: Buffer.from('hello\0world'), zip: Buffer.from('504b0304', 'hex'), pdf: Buffer.from('%PDF-1.7'),
  png: Buffer.from('89504e47', 'hex'), jpeg: Buffer.from('ffd8ff', 'hex'), gif: Buffer.from('GIF89a'),
  webp: Buffer.from('RIFFaaaaWEBP'), gzip: Buffer.from('1f8b', 'hex'), elf: Buffer.from('7f454c46', 'hex'),
  pe: Buffer.from('MZabc\0'), controls: Buffer.from([1, 2, 3, 4, 65, 66, 67, 68, 69, 70]),
};
for (const [format, bytes] of Object.entries(binarySamples)) {
  test(`read rejects ${format} content`, async context => {
    const { workspace } = await taskFixture(context);
    const path = join(workspace, 'input.data');
    await writeFile(path, bytes);
    assert.equal((await scopeGuard(workspace)('read', { file_path: path })).kind, 'deny');
  });
}

test('read allows UTF-8, empty files, whitespace and exactly ten percent control bytes', async context => {
  const { workspace } = await taskFixture(context);
  const guard = scopeGuard(workspace);
  for (const bytes of [Buffer.from('你好 café\n\t\r'), Buffer.alloc(0), Buffer.from('123456789\x01'), Buffer.from('MZ plain text')]) {
    await writeFile(join(workspace, 'text.bin'), bytes);
    assert.equal((await guard('read', { file_path: 'text.bin' })).kind, 'allow');
  }
  assert.equal((await guard('read', { file_path: 'missing.txt' })).kind, 'allow');
  assert.equal((await guard('read', { file_path: workspace })).kind, 'allow');
});

test('read probes at most the first 8192 bytes', async context => {
  const { workspace } = await taskFixture(context);
  await writeFile(join(workspace, 'large.txt'), Buffer.concat([Buffer.alloc(8192, 65), Buffer.from([0])]));
  assert.equal((await scopeGuard(workspace)('read', { file_path: 'large.txt' })).kind, 'allow');
});

async function profileRows(context, task = {}, model = {}) {
  const { config, home, workspace } = await taskFixture(context, task, model);
  return JSON.parse(await readFile(await writeTaskProfile(config, home, join(workspace, 'outputs')), 'utf8'));
}

test('a 128K model compacts at 85 percent with twelve percent headroom', async context => {
  const rows = await profileRows(context, {}, { context_length: 128000 });
  assert.deepEqual(rows.find(row => row.id === 'compaction-basic')?.config,
    { thresholdRatio: 0.85, headroomTokens: 15360 });
});

test('a 1M model caps compaction headroom at 65536 tokens', async context => {
  const rows = await profileRows(context, {}, { context_length: 1000000 });
  assert.deepEqual(rows.find(row => row.id === 'compaction-basic')?.config,
    { thresholdRatio: 0.85, headroomTokens: 65536 });
});

test('omitting both context and compaction preserves the SDK compaction configuration', async context => {
  assert.equal((await profileRows(context)).find(row => row.id === 'compaction-basic'), undefined);
});

test('task compaction overrides survive parsing and profile generation', async context => {
  const rows = await profileRows(context, {
    compaction: { auto: false, threshold_ratio: 0.9, headroom_tokens: 0 },
  }, { context_length: 128000 });
  assert.deepEqual(rows.find(row => row.id === 'compaction-basic')?.config,
    { auto: false, thresholdRatio: 0.9, headroomTokens: 0, maxTokens: 65536 });
});

test('explicit compaction without a context window leaves headroom unspecified', async context => {
  const rows = await profileRows(context, { compaction: { auto: true } });
  assert.deepEqual(rows.find(row => row.id === 'compaction-basic')?.config, { auto: true, thresholdRatio: 0.85 });
});

for (const [task, model] of [
  [{ compaction: { headroom_tokens: 0 } }, {}],
  [{ compaction: { threshold_ratio: 0.1 } }, { context_length: 128000 }],
  [{}, { context_length: 8 }],
]) {
  test(`legal compaction boundaries initialize DSH: ${JSON.stringify([task, model])}`, async context => {
    const rows = await profileRows(context, task, model);
    const config = rows.find(row => row.id === 'compaction-basic').config;
    assert.doesNotThrow(() => new BasicCompactionEngine(new Context(), { ...config, auto: false }));
  });
}

test('task on_step_limit pause enables a checkpoint without the legacy flag', async context => {
  const { config, directory, workspace } = await taskFixture(context, {
    on_step_limit: 'pause', tool_selection: { tool_ids: [] },
  });
  const protocol = await TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control') },
    { ...config, outputDir: join(workspace, 'output') });
  assert.ok(protocol.checkpoint);
});

for (const flag of [undefined, 'false', 'true']) {
  test(`explicit fail overrides pause environment ${flag}`, async context => {
    const { config, directory, workspace } = await taskFixture(context, { on_step_limit: 'fail' });
    const protocol = await TaskResultProtocol.open({
      DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control'), DIAGENT_TASK_PAUSE_ON_LIMIT: flag,
    }, { ...config, outputDir: join(workspace, 'output') });
    assert.equal(protocol.checkpoint, undefined);
  });
}

test('explicit fail rejects a resume session', async context => {
  const { config, directory, workspace } = await taskFixture(context, { on_step_limit: 'fail' });
  await assert.rejects(TaskResultProtocol.open({
    DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control'), DIAGENT_TASK_PAUSE_ON_LIMIT: 'true',
    DIAGENT_TASK_RESUME_SESSION: '11111111-1111-1111-1111-111111111111',
  }, { ...config, outputDir: join(workspace, 'output') }), /valid session/);
});

test('explicit pause still requires a protocol directory and local tools', async context => {
  const { config, directory, workspace } = await taskFixture(context, { on_step_limit: 'pause' });
  await assert.rejects(TaskResultProtocol.open({}, config), /absolute path/);
  await assert.rejects(TaskResultProtocol.open({ DIAGENT_TASK_PROTOCOL_DIR: join(directory, 'control') },
    { ...config, outputDir: join(workspace, 'output'), toolIds: ['mcp'] }), /require local tools/);
});

for (const on_step_limit of [null, false, 'stop', 1]) {
  test(`invalid on_step_limit is rejected: ${on_step_limit}`, async context => {
    await assert.rejects(taskFixture(context, { on_step_limit }), /on_step_limit/);
  });
}

test('task request budget is enforced before any excess upstream request in fail mode', async context => {
  const rows = await profileRows(context, { recursion_limit: 2, on_step_limit: 'fail' });
  const config = rows.at(-1).insert.find(row => row.id === 'diagent-model-request').config;
  assert.equal(config.stepLimit, 2);
  assert.equal(config.budgetMarker, undefined);
  let request;
  modelRequest({ on(_event, handler) { request = handler; } }, config);
  let calls = 0;
  const next = async () => { calls++; return { model: 'fixture' }; };
  await request({ step: 2 }, next);
  await assert.rejects(request({ step: 3 }, next), /Task exceeded its configured step limit/);
  assert.equal(calls, 1);
});

test('task defaults to a generous 200 steps', async context => {
  assert.equal((await taskFixture(context)).config.stepLimit, 200);
});

test('task runs enable the generic loop guard by default and allow explicit overrides', async context => {
  const defaults = await profileRows(context);
  assert.ok(defaults.at(-1).insert.find(row => row.id === 'diagent-loop-guard'));
  const rows = await profileRows(context, { loop_guard: { enabled: true, warn_threshold: 4, block_threshold: 7 } });
  assert.deepEqual(rows.at(-1).insert.find(row => row.id === 'diagent-loop-guard').config,
    { enabled: true, warnThreshold: 4, blockThreshold: 7 });
});

test('loop_guard enabled false omits the task plugin', async context => {
  const rows = await profileRows(context, { loop_guard: { enabled: false } });
  assert.equal(rows.at(-1).insert.find(row => row.id === 'diagent-loop-guard'), undefined);
});

test('loop guard consecutive denial limit reaches the plugin', async context => {
  const rows = await profileRows(context, { loop_guard: { max_consecutive_denies: 2 } });
  assert.equal(rows.at(-1).insert.find(row => row.id === 'diagent-loop-guard').config.maxConsecutiveDenies, 2);
});

test('main publishes loop_detected with observed steps even when a pause marker exists', async context => {
  const { directory, workspace } = await taskFixture(context, {
    on_step_limit: 'pause', tool_selection: { tool_ids: [] }, recursion_limit: 3,
  });
  const hook = join(directory, 'turn-error-hook.mjs');
  const runtimeUrl = new URL('../dist/dsh/task-runtime.js', import.meta.url).href;
  // 在 DSH 调用边界注入稳定异常，让 CLI 错误映射与检查点竞争可在各平台验证。
  const source = `import { writeFile } from 'node:fs/promises';
    export class DshTurnError extends Error {
      reason = 'error'; code = 'DIAGENT_LOOP_GUARD';
    }
    export async function runDshTask(config, runDirectory, signal, log, checkpoint, observe) {
      await observe({ type: 'step/start' });
      await observe({ type: 'step/start' });
      await writeFile(checkpoint.budgetMarker, String(config.stepLimit + 1));
      throw new DshTurnError('Task aborted by loop guard');
    }`;
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      return url === ${JSON.stringify(runtimeUrl)}
        ? { format: 'module', source: ${JSON.stringify(source)}, shortCircuit: true } : next(url, context);
    } });`);
  const control = join(directory, 'control');
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', pathToFileURL(hook).href, 'dist/task/main.js'], {
    timeout: 15000, env: { ...process.env, TASK_CONFIG: join(directory, 'task.json'),
      OUTPUT_DIR: join(workspace, 'output'), DIAGENT_TASK_PROTOCOL_DIR: control,
      DIAGENT_TASK_MODEL_SOCKET: '', DIAGENT_TASK_MODEL_REFRESH_PATH: '', DIAGENT_TASK_RESUME_SESSION: '',
      DIAGENT_ENABLE_DIOS_EVENTS: 'false', TRIGGER_MODE: 'once' },
  }), error => error.code === 1);
  const result = JSON.parse(await readFile(join(control, 'result.json'), 'utf8'));
  assert.equal(result.status, 'failed');
  assert.equal(result.error_code, 'loop_detected');
  assert.equal(result.steps, 2);
});

for (const max_consecutive_denies of [null, 0, 129, 1.5, '2']) {
  test(`loop guard rejects invalid denial limit: ${max_consecutive_denies}`, async context => {
    await assert.rejects(taskFixture(context, { loop_guard: { max_consecutive_denies } }), /task.loop_guard/);
  });
}

for (const loop_guard of [null, [], false, { enabled: 'false' }, { warn_threshold: 1 }, { warn_threshold: 128 },
  { warn_threshold: 2.5 }, { block_threshold: 2 }, { block_threshold: 129 }, { block_threshold: '5' },
  { warn_threshold: 4, block_threshold: 4 }, { warn_threshold: 6 }, { unknown: true }]) {
  test(`invalid loop_guard controls are rejected: ${JSON.stringify(loop_guard)}`, async context => {
    await assert.rejects(taskFixture(context, { loop_guard }), /task.loop_guard/);
  });
}

for (const compaction of [null, [], false, { auto: 'false' }, { threshold_ratio: 0.09 },
  { threshold_ratio: 0.99 }, { threshold_ratio: '0.85' }, { headroom_tokens: -1 },
  { headroom_tokens: 1.5 }, { headroom_tokens: '0' }, { headroom_tokens: 9007199254740992 }, { typo: true }]) {
  test(`task compaction rejects invalid bounds ${JSON.stringify(compaction)}`, async context => {
    await assert.rejects(taskFixture(context, { compaction }), /task.compaction/);
  });
}

test('headless tasks disable desktop presentation and harness identity instructions', async context => {
  const rows = await profileRows(context);
  assert.equal(rows.find(row => row.id === 'present')?.disabled, true);
  assert.equal(rows.find(row => row.id === 'deliverable-file-references')?.disabled, true);
  assert.equal(rows.find(row => row.id === 'system-prompt').config.includeHarnessIdentity, false);
});

test('output directory hints can be disabled for both the root and named subagents', async context => {
  const rows = await profileRows(context, { append_output_dir_hint: false, subagents: [{
    name: 'reviewer', description: 'Review inputs', prompt: 'Read the inputs', tool_selection: { tool_ids: [] },
  }] });
  assert.doesNotMatch(JSON.stringify(rows), /本次任务的文件产物请写到|本次任务的产物目录/);
});

test('output directory hints remain enabled when omitted', async context => {
  const rows = await profileRows(context, { subagents: [{
    name: 'reviewer', description: 'Review inputs', prompt: 'Read the inputs', tool_selection: { tool_ids: [] },
  }] });
  assert.match(JSON.stringify(rows), /本次任务的文件产物请写到/);
  assert.match(JSON.stringify(rows), /本次任务的产物目录/);
});

test('omitted task temperature leaves the downstream model request unchanged', async context => {
  const { config } = await taskFixture(context);
  assert.equal(config.temperature, undefined);
  let request;
  modelRequest({ on(_event, handler) { request = handler; } }, { temperature: config.temperature });
  assert.deepEqual(await request({ step: 1 }, async () => ({ model: 'fixture' })), { model: 'fixture' });
  assert.deepEqual(await request({ step: 1 }, async () => ({ temperature: 0.4 })), { temperature: 0.4 });
});

test('an explicit zero temperature overrides downstream defaults on each request', async context => {
  const { config } = await taskFixture(context, { temperature: 0 });
  let request;
  modelRequest({ on(_event, handler) { request = handler; } }, { temperature: config.temperature });
  assert.deepEqual(await request({ step: 1 }, async () => ({ temperature: 0.4 })), { temperature: 0 });
  assert.deepEqual(await request({ step: 2 }, async () => ({ temperature: 0.4 })), { temperature: 0 });
});

test('model max_tokens reaches the configured DSH model entry', async context => {
  const rows = await profileRows(context, {}, { max_tokens: 4096 });
  assert.equal(rows.find(row => row.id === 'llm-pi-ai').config.providers['diagent-model'].models[0].maxTokens, 4096);
});

test('max_parallel_tools configures the agent loop while preserving the empty agents list', async context => {
  const rows = await profileRows(context, { max_parallel_tools: 4 });
  assert.deepEqual(rows.find(row => row.id === 'agent-loop')?.config, { agents: [], maxParallelToolCalls: 4 });
});

test('omitted max_parallel_tools preserves the SDK agent-loop defaults', async context => {
  const rows = await profileRows(context);
  assert.equal(rows.find(row => row.id === 'agent-loop'), undefined);
});

async function modelBridge(context, inputModalities = ['text']) {
  const upstream = createServer((request, response) => {
    request.resume();
    request.once('end', () => response.writeHead(200).end('forwarded'));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  context.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  // 直接启动实际 broker 的 IPC 入口，使 HTTP 限额测试不依赖 Linux 的 UID 隔离启动器。
  const child = fork(fileURLToPath(new URL('../dist/task/model-bridge.js', import.meta.url)), ['serve'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
  });
  context.after(async () => { const exited = once(child, 'exit'); child.kill(); await exited; });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(10000) });
  child.send({ model: { name: 'fixture', baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
    apiKey: 'fixture', inputModalities }, localKey: 'local-fixture', hostToolsEnabled: true });
  const [port] = await ready;
  return async (body, path = '/v1/chat/completions') => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { Authorization: 'Bearer local-fixture' }, body, signal: AbortSignal.timeout(10000),
    });
    await response.body?.cancel();
    return response.status;
  };
}

test('the text model bridge forwards JSON bodies larger than one MiB', async context => {
  const send = await modelBridge(context);
  assert.equal(await send(JSON.stringify({ messages: [{ role: 'user', content: 'a'.repeat(1024 * 1024) }] })), 200);
});

test('text model requests enforce a sixteen MiB limit', async context => {
  const send = await modelBridge(context);
  assert.equal(await send('a'.repeat(16 * 1024 * 1024)), 200);
  assert.equal(await send('a'.repeat(16 * 1024 * 1024 + 1)), 413);
});

test('image requests retain the thirty-two MiB limit', async context => {
  const send = await modelBridge(context, ['text', 'image']);
  assert.equal(await send('a'.repeat(32 * 1024 * 1024)), 200);
  assert.equal(await send('a'.repeat(32 * 1024 * 1024 + 1)), 413);
});

test('host calls retain the 256 KiB limit independent of model modality', async context => {
  const send = await modelBridge(context);
  assert.equal(await send('a'.repeat(256 * 1024), '/tools/call'), 200);
  assert.equal(await send('a'.repeat(256 * 1024 + 1), '/tools/call'), 413);
});

for (const [field, value] of [
  ['max_parallel_tools', 0], ['max_parallel_tools', 129], ['max_parallel_tools', 1.5], ['max_parallel_tools', '4'],
  ['append_output_dir_hint', 'false'], ['read_only_paths', '/skills'], ['read_only_paths', [123]],
  ['read_only_paths', ['']], ['read_only_paths', [' ']], ['read_only_paths', ['bad\0path']],
  ['temperature', -1], ['temperature', 3], ['temperature', '0.5'],
]) {
  test(`task configuration rejects ${field}=${JSON.stringify(value)}`, async context => {
    await assert.rejects(taskFixture(context, { [field]: value }), new RegExp(field.replaceAll('_', '.?')));
  });
}

for (const max_tokens of [0, -1, 1.5, '4096', 9007199254740992]) {
  test(`model configuration rejects max_tokens=${JSON.stringify(max_tokens)}`, async context => {
    await assert.rejects(taskFixture(context, {}, { max_tokens }), /model.max_tokens/);
  });
}

test('runtime control boundaries preserve zero temperature and allow parallel limits one and 128', async context => {
  const { config } = await taskFixture(context, { max_parallel_tools: 1, temperature: 2 }, { max_tokens: 1 });
  assert.equal(config.maxParallelToolCalls, 1);
  assert.equal(config.temperature, 2);
  assert.equal(config.model.maxTokens, 1);
  const rows = await profileRows(context, { max_parallel_tools: 128 });
  assert.equal(rows.find(row => row.id === 'agent-loop').config.maxParallelToolCalls, 128);
});
