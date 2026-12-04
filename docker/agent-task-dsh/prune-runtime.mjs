/** 裁剪 SDK 无头镜像依赖；仅用于构建期的独立安装目录。 */
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** 修改 rootDir 内的安装内容；上游布局或 I/O 异常直接抛出。 */
export async function pruneRuntime(rootDir) {
  const modules = join(rootDir, 'node_modules', '@deepseek-ai');
  const profile = join(modules, 'dsh-sdk-app', 'cordis.patch.yml');
  let content = await readFile(profile, 'utf8');
  for (const id of ['office-kit', 'tool-office', 'skill-office']) {
    const matcher = new RegExp('^    - id: ' + id + '\\r?\\n(?: {6}[^\\n]*\\n)*', 'gm');
    if (Array.from(content.matchAll(matcher)).length !== 1) {
      throw new Error('Expected a single SDK registration for ' + id);
    }
    content = content.replace(matcher, '');
  }

  const entries = await readdir(modules);
  // SDK 客户端的协议仍依赖 dsh-office-kit/remote，因此保留该包。
  const officePackages = ['dsh-skill-office', 'dsh-tool-office', 'libreoffice-kit', 'libreoffice-kit-wasm'];
  for (const name of officePackages) {
    if (!entries.includes(name)) throw new Error('Missing expected dependency ' + name);
  }
  await writeFile(profile, content);
  const unusedPackages = ['dsh-web-frontend', 'dsh-web-app', 'dsh-acp-app',
    'dsh-plugin-market', 'dsh-deepseek-chat-import'];
  for (const name of entries) {
    if (officePackages.includes(name) || name.startsWith('libreoffice-kit-')
      || unusedPackages.includes(name) || name.startsWith('dsh-client-ui-')
      || name.startsWith('dsh-experimental-') || name.startsWith('dsh-cua')) {
      await rm(join(modules, name), { recursive: true });
    }
  }
  // node-pty 仅由 subprocess-local 的 PTY 分支惰性加载；SDK Shell 走管道。
  const topLevel = join(rootDir, 'node_modules');
  for (const name of await readdir(topLevel)) {
    if (name === 'node-pty' || name.startsWith('sherpa-onnx')) {
      await rm(join(topLevel, name), { recursive: true });
    }
  }
  await removeSourceMaps(modules);
}

/** 只遍历真实目录，避免跟随链接改动安装树外的文件。 */
async function removeSourceMaps(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await removeSourceMaps(path);
    else if (entry.isFile() && entry.name.endsWith('.map')) await rm(path);
  }
}

if (import.meta.main) await pruneRuntime(process.cwd());
