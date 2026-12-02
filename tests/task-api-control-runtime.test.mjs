/** 在仅含 control 镜像复制清单的目录中检查完整运行时依赖闭包。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtempDisposable } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('control server imports using only task-api, bearer-token, task/config and yaml', async () => {
  await mkdir('.cache', { recursive: true });
  await using scratch = await mkdtempDisposable(join(process.cwd(), '.cache', 'control-runtime-'));
  await Promise.all(['package.json', 'dist/task-api', 'dist/bearer-token.js', 'dist/task/config.js', 'node_modules/yaml']
    .map(path => cp(path, join(scratch.path, path), { recursive: true, dereference: true })));
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { registerHooks } from 'node:module';
    const root = process.argv[1];
    registerHooks({ resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (!result.url.startsWith('node:') && !result.url.startsWith(root)) {
        throw new Error('Runtime dependency outside control image: ' + result.url);
      }
      return result;
    } });
    const { createTaskApiController } = await import(new URL('dist/task-api/server.js', root));
    if (typeof createTaskApiController !== 'function') throw new Error('Missing controller export');
  `, pathToFileURL(scratch.path + '/').href], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
});
