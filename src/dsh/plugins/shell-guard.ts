/** 拦截 Shell 中可确定的根目录删除；动态脚本的隔离仍由内核沙箱负责。 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const name = 'diagent-shell-guard';
export const inject = ['tools'];

const reason = 'Shell guard: destructive deletion of the workspace root or a protected directory is blocked. Leave temporary files in place; ephemeral task storage is cleaned up automatically.';

/** 只分词，不执行展开；引号内的分隔符保留为同一个参数。 */
function commands(source: string): string[][] {
  const result: string[][] = [];
  let words: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  const flushWord = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  const flushCommand = () => {
    flushWord();
    if (words.length) result.push(words);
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
    } else if (/[;&|\n]/.test(char)) flushCommand();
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
    if (recursive && ['/', '/*', '.', './', '..', '../', '*', './*', '$PWD', '${PWD}', '$(pwd)'].includes(target)) return true;
    // 广泛通配只判断其静态父目录，其余动态展开由内核权限约束。
    const broad = target.endsWith('/*');
    const literal = broad ? target.slice(0, -2) || '/' : target;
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
    const directory = typeof cwd === 'string' ? cwd : typeof workdir === 'string' ? workdir : workspace;
    for (const words of commands(command)) {
      const args = rmArguments(words);
      if (args && destructive(args, resolve(workspace, directory), workspace, protectedRoots)) return { kind: 'deny', reason };
    }
    return next();
  }, { global: true });
}
