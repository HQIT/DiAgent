/** 通过工具边界验证 Shell 删除策略，不执行被检查的命令。 */
import assert from 'node:assert/strict';
import test from 'node:test';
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
    assert.equal(decision.reason, 'Shell guard: destructive deletion of the workspace root or a protected directory is blocked. Leave temporary files in place; ephemeral task storage is cleaned up automatically.');
  });
}

for (const command of ['rm -f /tmp/a.pdf', 'rm -rf /tmp/work', 'rm -f qa_grid.jpg', 'rm -rf ./tmp_build',
  'rm -rf /workspace/tmp_build', 'rm -rf -- -scratch', 'rm -f /workspace/file',
  'echo "rm -rf /workspace"', "printf '%s' 'x; rm -rf /workspace'", 'echo rm -rf /workspace',
  'rm -f "file;name"', 'rm -f file\\&name', 'echo ok # rm -rf /workspace',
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

test('only top-level shell and bash calls are inspected', async () => {
  const run = guard();
  assert.equal((await run('rm -rf /workspace', {}, { name: 'bash' })).kind, 'deny');
  assert.equal((await run('rm -rf /workspace', {}, { name: 'read' })).kind, 'allow');
  assert.equal((await run('rm -rf /workspace', {}, { parent: {} })).kind, 'allow');
});
