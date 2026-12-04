/** 在工具执行边界检测连续无进展的通用循环，每个 Agent 独立保留有界历史。 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { createHash } from 'node:crypto';
import { createUserMessage, HarnessError, LlmError } from '@deepseek-ai/dsh-llm';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'diagent-loop-guard': { kind: 'diagent-loop-guard' };
  }
}

interface ExecutionRecord {
  tool: string;
  normArgSig: string;
  outputSig: string;
  isError: boolean;
}

function signature(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function argumentSignature(execution: ToolExecution): string {
  const json = JSON.stringify(execution.arguments, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const row = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
  }) ?? '';
  return signature(execution.name + '\n' + json.replace(/\d+/g, '<N>'));
}

function sameRecord(left: ExecutionRecord | undefined, right: ExecutionRecord | undefined): boolean {
  return Boolean(left && right && left.tool === right.tool && left.normArgSig === right.normArgSig
    && left.outputSig === right.outputSig && left.isError === right.isError);
}

function repeatCount(history: ExecutionRecord[]): number {
  let count = 1;
  while (count < history.length && sameRecord(history.at(-1), history.at(-count - 1))) count++;
  return count;
}

function alternatingCount(history: ExecutionRecord[]): number {
  if (history.length < 2 || sameRecord(history.at(-1), history.at(-2))) return 0;
  let count = 2;
  while (count < history.length && sameRecord(history.at(-count - 1), history.at(-count + 1))) count++;
  return count;
}

function outputSignature(content: ToolExecutionResult['content'], isError: boolean): string | undefined {
  let text = '';
  for (const block of content) {
    const separator = text.length ? '\n' : '';
    // 采样不能证明整份长输出相同；保守跳过，避免截断或非文本结果制造循环误判。
    if (block.type !== 'text' || text.length + separator.length + block.text.length > 8192) return undefined;
    text += separator + block.text;
  }
  const trimmed = text.trim();
  // 仅对错误输出做数字归一化；正常输出中的编号或字节数变化属于有效进展，避免批处理误拦截。
  return signature(isError ? trimmed.replace(/\d+/g, '<N>') : trimmed);
}

export const name = 'diagent-loop-guard';
export const inject = ['tools', 'agents'];

/** 注册循环检测钩子；关闭时不保留历史，也不影响工具执行。 */
export function apply(ctx: Context, config: {
  enabled?: boolean; warnThreshold?: number; blockThreshold?: number; maxConsecutiveDenies?: number;
} = {}): void {
  if (config.enabled === false) return;
  const warnThreshold = config.warnThreshold ?? 3;
  const blockThreshold = config.blockThreshold ?? 5;
  const errorBlockThreshold = config.blockThreshold ?? Math.max(4, warnThreshold + 1);
  const cycleBlockThreshold = config.blockThreshold ?? Math.max(4, warnThreshold + 1);
  const histories = new WeakMap<Agent, ExecutionRecord[]>();
  const denied = new WeakSet<object>();
  const consecutiveDeniedSteps = new WeakMap<Agent, number>();
  const deniedInStep = new WeakSet<Agent>();
  const progressedInStep = new WeakSet<Agent>();
  const maxConsecutiveDenies = config.maxConsecutiveDenies ?? 6;
  // 固定版本的 request payload 含 Agent；在下游调用前抛错，避免发送无效模型请求。
  ctx.on('agent/request', async ({ agent }, next) => {
    // 同一步并发拒绝只计一次；任何正常完成都优先于拒绝，避免完成顺序影响熔断。
    if (progressedInStep.has(agent)) {
      progressedInStep.delete(agent);
      deniedInStep.delete(agent);
      consecutiveDeniedSteps.set(agent, 0);
    } else if (deniedInStep.has(agent)) {
      deniedInStep.delete(agent);
      const count = (consecutiveDeniedSteps.get(agent) ?? 0) + 1;
      consecutiveDeniedSteps.set(agent, count);
      if (count >= maxConsecutiveDenies) {
        // DSH 0.2.2-rc.3 仅为 LlmError（HarnessError 子类）保留 turn/end 错误码。
        const error = new HarnessError('Task aborted by loop guard after repeated ignored denials', 'DIAGENT_LOOP_GUARD');
        throw LlmError.fromFailure(error, { cause: error });
      }
    }
    return next();
  }, { global: true });
  ctx.on('tools/pre-execute', async (execution, next) => {
    // 仅追踪模型直接发起的顶层工具调用，忽略 legacy-shell -> bash 等内部嵌套委派。
    if (execution.parent !== undefined) return next();
    const history = execution.agent && histories.get(execution.agent);
    const last = history?.at(-1);
    const normArgSig = argumentSignature(execution);
    const repeats = history && last && last.tool === execution.name && last.normArgSig === normArgSig
      && repeatCount(history) >= (last.isError ? errorBlockThreshold : blockThreshold) - 1;
    const alternates = history && history.at(-2)?.tool === execution.name && history.at(-2)?.normArgSig === normArgSig
      && alternatingCount(history) >= cycleBlockThreshold * 2 - 1;
    if (repeats || alternates) {
      denied.add(execution.token);
      if (execution.agent) deniedInStep.add(execution.agent);
      return { kind: 'deny', reason: 'Loop guard: repeated tool calls returned unchanged output. Try a different approach.' };
    }
    return next();
  }, { global: true });
  ctx.on('tools/post-execute', async (execution, result, next) => {
    const downstream = await next();
    if (!execution.agent || execution.parent !== undefined || denied.has(execution.token)) return downstream;
    progressedInStep.add(execution.agent);
    consecutiveDeniedSteps.set(execution.agent, 0);
    const outputSig = outputSignature(result.content, result.isError);
    if (outputSig === undefined) {
      histories.delete(execution.agent);
      return downstream;
    }
    const history = histories.get(execution.agent) ?? [];
    history.push({ tool: execution.name, normArgSig: argumentSignature(execution),
      outputSig, isError: result.isError });
    if (history.length > Math.max(16, blockThreshold * 2)) history.shift();
    histories.set(execution.agent, history);
    if (repeatCount(history) !== warnThreshold && alternatingCount(history) !== warnThreshold * 2) return downstream;
    return { ...downstream, additionalContexts: [...(downstream.additionalContexts ?? []), createUserMessage({
      content: [{ type: 'text', text: 'Loop guard: repeated tool calls returned unchanged output. Inspect the result and try a different approach.' }],
      source: { kind: 'diagent-loop-guard', form: 'notice', summary: 'Repeated tool results' },
    })] };
  }, { global: true });
}
