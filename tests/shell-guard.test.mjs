/** 通过工具边界验证 Shell 删除策略，不执行被检查的命令。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { apply, inject, name } from '../dist/dsh/plugins/shell-guard.js';

function guard(config = {}) {
  let handler;
  apply({ on(event, callback, options) {
    assert.equal(event, 'tools/pre-execute');
    assert.deepEqual(options, { global: true });
    handler = callback;
  } }, { workspace: '/workspace', protectedRoots: ['/inputs', '/run/protocol'], ...config });
  return (command, args = {}, execution = {}) => handler({ name: 'shell', arguments: { command, ...args },
    ...execution }, async () => ({ kind: 'allow' }));
}

test('shell guard registers only the tools service', () => {
  assert.equal(name, 'diagent-shell-guard');
  assert.deepEqual(inject, ['tools']);
});

for (const command of [
  'rm -rf /', 'rm -fr /*', 'rm -rvf .', 'rm -R ./', 'rm --recursive ..', 'rm -rf ../',
  'rm -rf *', 'rm -rf ./*', 'rm -rf $PWD', 'rm -rf ${PWD}', 'rm -rf $(pwd)',
  'rm -rf /workspace', 'rm -rf /workspace/../workspace/', 'rm -rf /workspace/*',
  'rm -rf /inputs', 'rm -rf /run', 'rm -f /inputs/data.txt', 'rm /run/protocol/result.json',
  'rm -rf /inputs/subdir', 'rm -rf -- /workspace',
  'X=1 command /bin/rm -rf "/workspace"', "env X='a b' /usr/bin/rm -rf '/workspace'",
  'builtin rm -rf /workspace', 'command -p rm -rf /workspace', 'env -i -u KEY X=1 rm -rf /workspace',
  'command -p -- rm -rf /workspace',
  'echo ok && rm -rf /workspace', 'true || rm -rf /workspace', 'true;rm -rf /workspace',
  'true|rm -rf /workspace', 'true&rm -rf /workspace', 'true\nrm -rf /workspace',
  'r\\m -rf /work\\space', 'rm -r -f /tmp/work /workspace',
]) {
  test(`denies destructive command: ${command}`, async () => {
    const decision = await guard()(command);
    assert.equal(decision.kind, 'deny');
    assert.equal(decision.reason, 'Shell guard: destructive deletion of the workspace root or a protected directory is blocked. Delete only specific temporary files or subdirectories inside the workspace.');
  });
}

for (const command of ['rm -f /tmp/a.pdf', 'rm -rf /tmp/work', 'rm -f qa_grid.jpg', 'rm -rf ./tmp_build',
  'rm -rf /workspace/tmp_build', 'rm -rf -- -scratch', 'rm -f /workspace/file',
  'echo "rm -rf /workspace"', "printf '%s' 'x; rm -rf /workspace'", 'echo rm -rf /workspace',
  'rm -f "file;name"', 'rm -f file\\&name', 'rm -rf ""', 'echo ok # rm -rf /workspace',
  'env X="a; b" rm -rf ./tmp_build', 'command -v rm', 'command -V rm']) {
  test(`allows targeted deletion or quoted text: ${command}`, async () => {
    assert.equal((await guard()(command)).kind, 'allow');
  });
}

test('cwd and workdir resolve relative protected paths', async () => {
  assert.equal((await guard()('rm -f result.json', { cwd: '/run/protocol' })).kind, 'deny');
  assert.equal((await guard()('rm -f data.txt', { workdir: '/inputs' })).kind, 'deny');
  assert.equal((await guard()('rm -rf ../workspace', { cwd: '/tmp' })).kind, 'deny');
  assert.equal((await guard()('rm -rf work', { cwd: '/tmp' })).kind, 'allow');
});

test('relative deletion uses the agent effective directory and per-call cwd override', async () => {
  const agent = { ctx: { get: () => ({ ensure: async () => resolve('/inputs') }) } };
  const check = guard();
  assert.equal((await check('rm -f data.txt', {}, { agent })).kind, 'deny');
  assert.equal((await check('rm -f data.txt', { cwd: '../inputs' }, { agent })).kind, 'deny');
  assert.equal((await check('rm -f data.txt', { cwd: '/tmp' }, { agent })).kind, 'allow');
  const nested = { ctx: { get: () => ({ ensure: async () => resolve('/workspace/scratch') }) } };
  assert.equal((await check('rm -rf .', {}, { agent: nested })).kind, 'allow');
});

for (const target of ['.', './', './//', '*', '*/', './*', './*/', '$PWD', '$PWD/', '${PWD}', '${PWD}///', '$(pwd)', '$(pwd)/']) {
  for (const cwd of ['/tmp/build', '/workspace/tmp_build', '/workspace', '/', '/inputs', '/run']) {
    test(`broad target ${target} respects cwd ${cwd}`, async () => {
      assert.equal((await guard()(`rm -rf ${target}`, { cwd })).kind,
        ['/tmp/build', '/workspace/tmp_build'].includes(cwd) ? 'allow' : 'deny');
    });
  }
}

for (const target of ['..', '../', '..///', '../*', '../*/']) {
  for (const cwd of ['/tmp/build/sub', '/workspace/tmp_build/sub', '/workspace/sub', '/inputs/sub']) {
    test(`parent target ${target} respects cwd ${cwd}`, async () => {
      assert.equal((await guard()(`rm -rf ${target}`, { cwd })).kind,
        ['/tmp/build/sub', '/workspace/tmp_build/sub'].includes(cwd) ? 'allow' : 'deny');
    });
  }
}

for (const target of ['/', '///', '/*', '/*///']) {
  test(`filesystem root target ${target} is denied from temporary cwd`, async () => {
    assert.equal((await guard()(`rm -rf ${target}`, { cwd: '/tmp/build' })).kind, 'deny');
  });
}

for (const command of ['rm -rf /workspace/*/', 'rm -rf /workspace/*///', 'rm -rf /inputs/*/',
  'cd / && rm -rf workspace', 'cd .. && rm -rf workspace', 'cd /workspace/sub; rm -rf ..',
  'builtin cd -P -- / && rm -rf workspace', 'cd -L / && rm -rf workspace',
  'cd "/workspace/sub"; rm -rf ../*', 'cd /tmp/build && cd /; rm -rf workspace']) {
  test(`denies deletion after a directory change or trailing glob: ${command}`, async () => {
    assert.equal((await guard()(command)).kind, 'deny');
  });
}

for (const command of ['cd /tmp/build && rm -rf ./*', 'cd /workspace/tmp_build && rm -rf *',
  'cd /workspace/sub; rm -rf *', 'cd /tmp/build && builtin cd -- child; rm -rf .',
  'cd /tmp/build | cat; rm -rf /tmp/build/*/']) {
  test(`allows deletion in a temporary subdirectory after cd: ${command}`, async () => {
    assert.equal((await guard()(command)).kind, 'allow');
  });
}

for (const command of ['cd /tmp/build | rm -rf *', 'cd /tmp/build & rm -rf *',
  'cd /tmp/build | cat; rm -rf *', 'cd /tmp/build & wait; rm -rf *',
  'cd /tmp/build && echo ready & rm -rf *', 'cd /tmp/build || rm -rf *',
  'cd / && rm -rf workspace & wait',
  'cd / || echo failed; rm -rf workspace',
  'cd "$UNKNOWN"; rm -rf *', 'cd /tmp/*; rm -rf *', 'cd /tmp/build extra; rm -rf *']) {
  test(`does not transfer pipeline, background or dynamic cd into parent cwd: ${command}`, async () => {
    assert.equal((await guard()(command)).kind, 'deny');
  });
}

test('relative cd uses the configured workspace parent', async () => {
  assert.equal((await guard({ workspace: '/tmp/dir/workspace' })('cd .. && rm -rf workspace')).kind, 'deny');
});

test('only top-level shell and bash calls are inspected', async () => {
  const run = guard();
  assert.equal((await run('rm -rf /workspace', {}, { name: 'bash' })).kind, 'deny');
  assert.equal((await run('rm -rf /workspace', {}, { name: 'read' })).kind, 'allow');
  assert.equal((await run('rm -rf /workspace', {}, { parent: {} })).kind, 'allow');
});
