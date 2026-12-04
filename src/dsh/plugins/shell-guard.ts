/** 拦截 Shell 中可确定的根目录删除；动态脚本的隔离仍由内核沙箱负责。 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-working-directory';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const name = 'diagent-shell-guard';
export const inject = ['tools'];

const reason = 'Shell guard: destructive deletion of the workspace root or a protected directory is blocked. Delete only specific temporary files or subdirectories inside the workspace.';

interface ShellCommand {
  words: string[];
  isolated: boolean;
  conditional: boolean;
  backgroundStart?: boolean;
  backgroundEnd?: boolean;
}

/** 只分词，不执行展开；引号内的分隔符保留为同一个参数。 */
function commands(source: string): ShellCommand[] {
  const result: ShellCommand[] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  let pipeline = false;
  let listStart = 0;
  const flushWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const flushCommand = (isolated = false, conditional = false) => {
    flushWord();
    if (words.length) result.push({ words, isolated: isolated || pipeline, conditional });
    words = [];
  };
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '\\' && quote !== "'") {
      const following = source[index + 1];
      if (following !== undefined && (!quote || /[$`"\\\n]/.test(following))) {
        index++;
        if (following !== '\n') { word += following; started = true; }
        continue;
      }
    }
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; started = true; continue; }
    if (char === '#' && !started) {
      while (index < source.length && source[index] !== '\n') index++;
      flushCommand();
      pipeline = false;
      listStart = result.length;
    } else if (/[;&|\n]/.test(char)) {
      const doubled = (char === '&' || char === '|') && source[index + 1] === char;
      flushCommand(!doubled && char === '|', doubled && char === '|');
      // & 的 AND/OR 列表共享局部 cwd，结束后恢复父 Shell 的 cwd。
      if (char === '&' && !doubled) {
        if (result[listStart]) result[listStart].backgroundStart = true;
        if (result.length > listStart) result[result.length - 1].backgroundEnd = true;
      }
      if (!doubled && char !== '|') listStart = result.length;
      pipeline = !doubled && char === '|';
      if (doubled) index++;
    }
    else if (/\s/.test(char)) flushWord();
    else { word += char; started = true; }
  }
  flushCommand();
  return result;
}

function executable(word: string): string {
  return word.replace(/^\/(?:usr\/)?bin\//, '');
}

function rmArguments(words: string[]): string[] | undefined {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) { index++; continue; }
    const program = executable(word);
    if (program === 'command' || program === 'builtin') {
      index++;
      if (words[index] === '-p') index++;
      if (words[index] === '--') index++;
      continue;
    }
    if (program === 'env') {
      index++;
      while (index < words.length) {
        if (['-u', '--unset'].includes(words[index])) index += 2;
        else if (['-i', '--ignore-environment'].includes(words[index]) || words[index].startsWith('--unset=')) index++;
        else if (words[index] === '--') { index++; break; }
        else break;
      }
      continue;
    }
    return program === 'rm' ? words.slice(index + 1) : undefined;
  }
  return undefined;
}

function within(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
}

/** 仅追踪单个静态路径的 cd；动态展开仍交给 Shell 和内核边界。 */
function cdDirectory(words: string[]): string | undefined {
  let index = words[0] === 'builtin' ? 1 : 0;
  if (words[index] !== 'cd') return undefined;
  index++;
  while (['-L', '-P'].includes(words[index])) index++;
  if (words[index] === '--') index++;
  const directory = words[index];
  if (index !== words.length - 1 || !directory || directory === '-'
    || /[*?\[\]$`~]/.test(directory)) return undefined;
  return directory;
}

function destructive(args: string[], cwd: string, workspace: string, protectedRoots: string[]): boolean {
  let recursive = false;
  let options = true;
  const targets: string[] = [];
  for (const arg of args) {
    if (options && arg === '--') { options = false; continue; }
    if (options && arg.startsWith('-') && arg !== '-') {
      if (arg === '--recursive' || (!arg.startsWith('--') && /[rR]/.test(arg.slice(1)))) recursive = true;
    } else targets.push(arg);
  }
  return targets.some(target => {
    if (!target) return false;
    const stripped = target.replace(/\/+$/, '') || '/';
    if (recursive && ['/', '/*'].includes(stripped)) return true;
    const current = ['.', '*', './*', '$PWD', '${PWD}', '$(pwd)'].includes(stripped);
    const parent = ['..', '../*'].includes(stripped);
    if (recursive && (current || parent)) {
      const path = parent ? resolve(cwd, '..') : cwd;
      return within(path, workspace) || protectedRoots.some(root => within(root, path) || within(path, root));
    }
    // 广泛通配只判断其静态父目录，其余动态展开由内核权限约束。
    const broad = stripped.endsWith('/*');
    const literal = broad ? stripped.slice(0, -2) || '/' : target;
    if (/[*?\[\]$`]/.test(literal)) return false;
    const path = resolve(cwd, literal);
    if (recursive && within(path, workspace)) return true;
    return protectedRoots.some(root => within(root, path) || (recursive && within(path, root)));
  });
}

/** 注册顶层 shell/bash 删除检查；只读根与协议目录由装配方提供。 */
export function apply(ctx: Context, config: { workspace: string; protectedRoots?: string[] }): void {
  const workspace = resolve(config.workspace);
  const protectedRoots = [...new Set((config.protectedRoots ?? []).map(root => resolve(root)))];
  ctx.on('tools/pre-execute', async (execution, next) => {
    if (execution.parent !== undefined || !['shell', 'bash'].includes(execution.name)) return next();
    if (!execution.arguments || typeof execution.arguments !== 'object' || Array.isArray(execution.arguments)) return next();
    const { command, cwd, workdir } = execution.arguments as Record<string, unknown>;
    if (typeof command !== 'string') return next();
    // 与 Bash 共用会话目录恢复规则；无 Agent 的调用仍以任务工作区为基准。
    const service = execution.agent?.ctx.get('workingDirectory');
    const effective = service && execution.agent ? await service.ensure(execution.agent, execution.signal) : workspace;
    const directory = typeof cwd === 'string' && cwd ? cwd : typeof workdir === 'string' ? workdir : effective;
    let directories = [resolve(effective, directory)];
    let parentDirectories = directories;
    let uncertainCwd = false;
    let parentUncertainCwd = false;
    for (const { words, isolated, conditional, backgroundStart, backgroundEnd } of commands(command)) {
      if (backgroundStart) { parentDirectories = directories; parentUncertainCwd = uncertainCwd; }
      const dir = cdDirectory(words);
      if (dir !== undefined && !isolated) {
        const changed = isAbsolute(dir) ? [resolve(dir)] : directories.map(cwd => resolve(cwd, dir));
        if (isAbsolute(dir) && !conditional) uncertainCwd = false;
        // OR 分支可能在 cd 失败后执行；同时保留成功路径供后续序列检查。
        directories = [...new Set(conditional ? [...directories, ...changed] : changed)];
        // 限制 OR 分支组合的内存；超出 16 个候选后保守拒绝删除，直到绝对 cd 收敛路径。
        if (directories.length > 16) { directories = []; uncertainCwd = true; }
      }
      const args = rmArguments(words);
      if (args && (uncertainCwd || directories.some(cwd => destructive(args, cwd, workspace, protectedRoots)))) return { kind: 'deny', reason };
      if (backgroundEnd) { directories = parentDirectories; uncertainCwd = parentUncertainCwd; }
    }
    return next();
  }, { global: true });
}
