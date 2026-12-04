/** 文本副本只写入输出根内的普通单链接文件，Linux 目录句柄固定父路径。 */
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

function contained(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

/** 检测到符号链接、硬链接或非普通文件时抛错；文件验证前不截断。 */
export async function writeTextCopy(root: string, target: string, text: string, append: boolean): Promise<void> {
  root = resolve(root);
  const child = relative(root, target);
  if (!child || !contained(root, target)) throw new Error('Unsafe text copy path');
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Unsafe text copy root');
  const canonicalRoot = await realpath(root);
  const directoryFlags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  const handles = [];
  try {
    let parent = root;
    if (process.platform === 'linux') {
      const handle = await open(root, directoryFlags);
      handles.push(handle);
      parent = '/proc/self/fd/' + handle.fd;
    }
    const parts = child.split(sep);
    for (const part of parts.slice(0, -1)) {
      const path = join(parent, part);
      try { await mkdir(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory() || !contained(canonicalRoot, await realpath(path))) {
        throw new Error('Unsafe text copy directory');
      }
      if (process.platform === 'linux') {
        const handle = await open(path, directoryFlags);
        handles.push(handle);
        parent = '/proc/self/fd/' + handle.fd;
      } else parent = path;
    }
    const path = join(parent, parts.at(-1)!);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || !contained(canonicalRoot, await realpath(path))) {
        throw new Error('Unsafe text copy file');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const file = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW ?? 0)
      | (append ? fsConstants.O_APPEND : 0) | (fsConstants.O_NONBLOCK ?? 0), 0o600);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe text copy file');
      if (!append) await file.truncate(0);
      await file.writeFile(text, 'utf8');
    } finally { await file.close(); }
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}
