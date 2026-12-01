/** 在隔离安装目录验证构建期裁剪，不接触开发依赖目录。 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pruneRuntime } from '../docker/agent-task-dsh/prune-runtime.mjs';

const profilePath = 'node_modules/@deepseek-ai/dsh-sdk-app/cordis.patch.yml';
const sdkProfile = `- insert:
    - id: office-kit
      name: '@deepseek-ai/dsh-office-kit'
      config:
        outputDirectory: /output

    - id: tool-office
      name: '@deepseek-ai/dsh-tool-office'

    - id: workspace-dependencies
      name: '@deepseek-ai/dsh-tool-workspace-dependencies'

    - id: skill-office
      name: '@deepseek-ai/dsh-skill-office'
      config:
        pythonEnvironment: user
`;

async function fixture(t, profile = sdkProfile) {
  await mkdir(resolve('.cache'), { recursive: true });
  const root = await mkdtemp(resolve('.cache/prune-runtime-'));
  t.after(() => rm(root, { recursive: true }));
  await put(root, profilePath, profile);
  await Promise.all(['dsh-skill-office', 'dsh-tool-office', 'libreoffice-kit',
    'libreoffice-kit-wasm', 'libreoffice-kit-linux-x64', 'dsh-office-kit', 'dsh-sdk-client']
    .map(name => put(root, `node_modules/@deepseek-ai/${name}/lib/index.js`, `export {};\n`)));
  return root;
}

async function put(root, path, content) {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
}

test('removes Office registrations and WASM packages while preserving the protocol kit', async t => {
  const root = await fixture(t);

  await pruneRuntime(root);

  assert.equal(await readFile(join(root, profilePath), 'utf8'), `- insert:


    - id: workspace-dependencies
      name: '@deepseek-ai/dsh-tool-workspace-dependencies'

`);
  await assert.rejects(readFile(join(root, 'node_modules/@deepseek-ai/dsh-skill-office/lib/index.js')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, 'node_modules/@deepseek-ai/dsh-tool-office/lib/index.js')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, 'node_modules/@deepseek-ai/libreoffice-kit/lib/index.js')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, 'node_modules/@deepseek-ai/libreoffice-kit-wasm/lib/index.js')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(root, 'node_modules/@deepseek-ai/libreoffice-kit-linux-x64/lib/index.js')), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, 'node_modules/@deepseek-ai/dsh-office-kit/lib/index.js'), 'utf8'), 'export {};\n');
  assert.equal(await readFile(join(root, 'node_modules/@deepseek-ai/dsh-sdk-client/lib/index.js'), 'utf8'), 'export {};\n');
});

test('removes only audited UI, experimental and native packages', async t => {
  const root = await fixture(t);
  const removed = ['@deepseek-ai/dsh-client-ui-chat', '@deepseek-ai/dsh-web-frontend',
    '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-voice-input-bundle',
    '@deepseek-ai/dsh-cua', '@deepseek-ai/dsh-cua-bundle', '@deepseek-ai/dsh-acp-app',
    '@deepseek-ai/dsh-plugin-market', '@deepseek-ai/dsh-deepseek-chat-import',
    'sherpa-onnx', 'sherpa-onnx-linux-x64', 'node-pty'];
  const retained = ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-modules',
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh', '@deepseek-ai/dsh-shell',
    '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-web', '@deepseek-ai/dsh-plugin-manager',
    '@deepseek-ai/unrelated-package', 'unrelated-native-package'];
  await Promise.all([...removed, ...retained].map(name => put(root, `node_modules/${name}/index.js`, name)));

  await pruneRuntime(root);

  await Promise.all(removed.map(name => assert.rejects(readFile(join(root, `node_modules/${name}/index.js`)), { code: 'ENOENT' })));
  assert.deepEqual(await Promise.all(retained.map(name => readFile(join(root, `node_modules/${name}/index.js`), 'utf8'))), retained);
});

test('removes nested SDK source maps and preserves runtime files and other scopes', async t => {
  const root = await fixture(t);
  const sdk = 'node_modules/@deepseek-ai/dsh-base/';
  const maps = ['lib/index.js.map', 'lib/nested/index.cjs.map', 'lib/index.mjs.map', 'lib/types/index.d.ts.map'];
  const runtime = ['lib/index.js', 'lib/index.cjs', 'lib/index.mjs', 'package.json', 'cordis.patch.yml'];
  await Promise.all([...maps, ...runtime].map(path => put(root, sdk + path, path)));
  await put(root, 'node_modules/other-package/index.js.map', 'keep');

  await pruneRuntime(root);

  await Promise.all(maps.map(path => assert.rejects(readFile(join(root, sdk + path)), { code: 'ENOENT' })));
  assert.deepEqual(await Promise.all(runtime.map(path => readFile(join(root, sdk + path), 'utf8'))), runtime);
  assert.equal(await readFile(join(root, 'node_modules/other-package/index.js.map'), 'utf8'), 'keep');
});

for (const id of ['office-kit', 'tool-office', 'skill-office']) {
  test(`rejects missing ${id} registration before changing the installation`, async t => {
    const profile = sdkProfile.replace(`    - id: ${id}\n`, '');
    const root = await fixture(t, profile);

    await assert.rejects(pruneRuntime(root), new RegExp('Expected a single SDK registration for ' + id));

    assert.equal(await readFile(join(root, profilePath), 'utf8'), profile);
    assert.equal(await readFile(join(root, 'node_modules/@deepseek-ai/dsh-skill-office/lib/index.js'), 'utf8'), 'export {};\n');
  });

  test(`rejects duplicate ${id} registrations`, async t => {
    const root = await fixture(t, sdkProfile + `    - id: ${id}\n      name: duplicate\n`);

    await assert.rejects(pruneRuntime(root), new RegExp('Expected a single SDK registration for ' + id));
  });
}

test('rejects missing expected WASM dependencies before rewriting the profile', async t => {
  const root = await fixture(t);
  await rm(join(root, 'node_modules/@deepseek-ai/libreoffice-kit-wasm'), { recursive: true });

  await assert.rejects(pruneRuntime(root), /Missing expected dependency libreoffice-kit-wasm/);

  assert.equal(await readFile(join(root, profilePath), 'utf8'), sdkProfile);
});

test('the CLI prunes the current installation with CRLF profile lines', async t => {
  const root = await fixture(t, sdkProfile.replaceAll('\n', '\r\n'));
  const cli = fileURLToPath(new URL('../docker/agent-task-dsh/prune-runtime.mjs', import.meta.url));

  const result = spawnSync(process.execPath, [cli], { cwd: root, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(await readFile(join(root, profilePath), 'utf8'), /id: (?:office-kit|tool-office|skill-office)/);
});
