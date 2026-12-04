/** 在任务结束后，读取一次性执行器的 run-* 产物目录。 */
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissingPath, isPathSegment, TaskApiError } from './inputs.js';

interface Artifact {
  path: string;
  size: number;
}

async function stat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw error;
  }
}

async function collect(dir: string, segments: string[], files: Artifact[], bounds: { maxFiles: number; maxDepth: number; remaining: number }): Promise<void> {
  if (segments.length > bounds.maxDepth || bounds.remaining <= 0) return;
  const entries = await opendir(dir);
  for await (const { name } of entries) {
    if (files.length >= bounds.maxFiles || bounds.remaining-- <= 0) break;
    if (!isPathSegment(name) || (segments.length === 0 && !name.startsWith('run-'))) continue;
    const path = join(dir, name);
    const child = [...segments, name];
    const info = await stat(path);
    if (info?.isDirectory()) await collect(path, child, files, bounds);
    if (segments.length > 0 && info?.isFile() && info.nlink === 1n) {
      files.push({ path: child.join('/'), size: Number(info.size) });
    }
  }
}

/** 列出已结束任务的普通产物文件。尚未创建产物目录时返回空列表。 */
export async function listArtifacts(root: string, maxFiles = 1000, maxDepth = 4): Promise<Artifact[]> {
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > 100) throw new RangeError('Invalid artifact bounds');
  const files: Artifact[] = [];
  // 目录项也计入预算，空目录和非产物文件不能造成无界扫描。
  if ((await stat(root))?.isDirectory()) await collect(root, [], files, { maxFiles, maxDepth, remaining: maxFiles * (maxDepth + 1) * 16 });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** 验证路径与打开后的文件身份；调用者负责关闭句柄，链接和不存在的文件返回 404。 */
export async function openArtifact(root: string, segments: string[]): Promise<{ handle: FileHandle; size: number }> {
  const missing = new TaskApiError(404, 'Artifact not found');
  if (segments.length < 2 || !segments[0].startsWith('run-') || !segments.every(isPathSegment)) throw missing;
  let path = root;
  for (const segment of segments) {
    if (!(await stat(path))?.isDirectory()) throw missing;
    path = join(path, segment);
  }
  const info = await stat(path);
  if (!info?.isFile() || info.nlink !== 1n) throw missing;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    // NTFS 文件身份可能超过 Number 安全范围，比较时必须保留整数精度。
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.ino !== info.ino || opened.dev !== info.dev) throw missing;
    return { handle, size: Number(opened.size) };
  } catch (error) {
    await handle?.close();
    if (isMissingPath(error) || (error instanceof Error && 'code' in error && ['ELOOP', 'ENOTDIR'].includes(String(error.code)))) throw missing;
    throw error;
  }
}
