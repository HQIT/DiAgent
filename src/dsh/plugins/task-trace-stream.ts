/** 将全会话树的文本和推理增量转为 SDK 可订阅的插件记录，保留模型重试语义。 */
import type { Context } from '@deepseek-ai/cordis';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';

export const taskTraceDeltaRecord = 'plugin:diagent/task-trace-delta';
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [taskTraceDeltaRecord]: { kind: 'text' | 'reasoning'; text: string };
  }
}
export const name = 'diagent-task-trace-stream';
export const inject = ['agents'];

/** 只传递非空文本增量；调用失败仍交给 DSH 的重试策略。 */
export function apply(ctx: Context): void {
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text) {
      appendPluginRecord(agent.session, taskTraceDeltaRecord, {
        kind: chunk.type === 'text-delta' ? 'text' : 'reasoning', text: chunk.text,
      });
    }
  }, { global: true });
}
