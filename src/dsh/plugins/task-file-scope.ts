/** 将文件写入限制在任务工作区，允许从配置的只读根读取，并阻止二进制内容进入文本读取。 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-fs';
import type {} from '@deepseek-ai/dsh-working-directory';
import type { FsTarget } from '@deepseek-ai/dsh-fs';
import { taskFileTools, taskMutatingFileTools } from '../../task/config.js';

export const name = 'diagent-task-file-scope';
export const inject = ['tools', 'fs', 'workingDirectory'];

const binaryPrefixes = ['504b0304', '255044462d', '89504e47', 'ffd8ff', '47494638', '1f8b', '7f454c46']
  .map(hex => Buffer.from(hex, 'hex'));

/** 只探测有界字节窗口；不存在、非普通文件或不可读取时由原生 read 提供原有错误。 */
async function isBinaryFile(ctx: Context, target: FsTarget, signal: AbortSignal): Promise<boolean> {
  let bytes: Buffer;
  try {
    if ((await ctx.fs.stat(target, signal))?.type !== 'file') return false;
    bytes = Buffer.from(await ctx.fs.readByteRange(target, { offset: 0, length: 8192 }, signal));
  } catch {
    // 内容探测不替代原生 read 的错误处理，但取消仍需立即传递。
    signal.throwIfAborted();
    return false;
  }
  if (bytes.includes(0) || binaryPrefixes.some(prefix => bytes.subarray(0, prefix.length).equals(prefix))) return true;
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return true;
  let controls = 0;
  for (const byte of bytes) {
    if ((byte >= 1 && byte <= 8) || (byte >= 14 && byte <= 31)) controls++;
  }
  return controls > bytes.length * 0.1;
}

/** 校验文件工具的规范化目标，DSH 仍执行实际文件操作和写入策略。 */
export function apply(ctx: Context, { workspace, officeTools = [], readOnlyRoots = [] }: {
  workspace: string; officeTools?: string[]; readOnlyRoots?: string[];
}): void {
  ctx.on('tools/pre-execute', async (execution, next) => {
    const args = execution.arguments;
    if (!args || typeof args !== 'object') return next();
    let path: unknown;
    if (taskFileTools.includes(execution.name) && 'file_path' in args) path = args.file_path;
    if (['glob', 'grep'].includes(execution.name)) path = 'path' in args ? args.path : '.';
    if (officeTools.includes(execution.name) && 'input' in args) path = args.input;
    const paths = typeof path === 'string' ? [path] : [];
    if (!paths.length) return next();
    const { agent, signal } = execution;
    const cwd = agent ? await ctx.workingDirectory.ensure(agent, signal) : undefined;
    const root = await ctx.fs.resolve(workspace, { signal });
    const mutating = taskMutatingFileTools.includes(execution.name);
    const resolvedReadOnlyRoots: FsTarget[] = [];
    if (!mutating) {
      for (const directory of new Set(readOnlyRoots)) {
        try {
          const target = await ctx.fs.resolve(directory, { signal });
          if (await ctx.fs.stat(target, signal)) resolvedReadOnlyRoots.push(target);
        } catch {
          // 可选只读挂载不可用时不授予权限；取消仍须立即传递。
          signal.throwIfAborted();
        }
      }
    }
    for (const path of paths) {
      const target = await ctx.fs.resolve(path, { cwd, signal });
      const allowed = ctx.fs.contains(root, target)
        || resolvedReadOnlyRoots.some(directory => ctx.fs.contains(directory, target));
      if (!allowed) {
        return { kind: 'deny', reason: mutating ? 'Task file tools only operate inside the workspace'
          : 'Task file tools can only read inside the workspace or configured read-only roots' };
      }
      if (execution.name === 'read' && await isBinaryFile(ctx, target, signal)) {
        return { kind: 'deny', reason: `Cannot read binary file as UTF-8 text: ${target.displayPath}. Use an appropriate inspection tool or script instead.` };
      }
    }
    return next();
  }, { prepend: true });
}
