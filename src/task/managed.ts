/** DiOS jsonl-v1 entry. The Worker owns dispatch, authorization and final acceptance. */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { runDshTask } from '../dsh/task-runtime.js';
import { loadTaskConfig } from './config.js';
import { TaskResultProtocol } from './result-protocol.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const emit = (frame: object) => process.stdout.write(JSON.stringify(frame) + '\n');

// The Worker can advertise tools before it has authorized and bound this session.
async function waitForWorker(socket: string, session: string, signal: AbortSignal) {
  const ready = promisify(execFile)('python3', ['-I', '-c', [
    'import asyncio, sys',
    'from dios_sdk import ToolChannelClient',
    'reply = asyncio.run(ToolChannelClient(sys.argv[1]).ready(sys.argv[2]))',
    'if reply.get("session_id") != sys.argv[2]: sys.exit(1)',
  ].join('\n'), socket, session], { timeout: 20_000 });
  const stop = () => ready.child.kill();
  signal.addEventListener('abort', stop, { once: true });
  try {
    await ready;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function main(env: NodeJS.ProcessEnv) {
  const { DIOS_RUN_ID: run, DIOS_ATTEMPT_ID: attempt, DIOS_WORK_INPUT: raw,
    DIAGENT_TASK_PROTOCOL_DIR: root, DIAGENT_TASK_RESUME_SESSION: expected } = env;
  if (!run || !attempt || !root || !isAbsolute(root) || !raw || Buffer.byteLength(raw) > 16384) {
    throw new Error('Missing execution binding');
  }
  const input = JSON.parse(raw);
  if (!input || Object.keys(input).length !== 1 || typeof input.prompt !== 'string' || !input.prompt.trim()) {
    throw new Error('Invalid prompt');
  }
  const directory = join(root, digest(attempt));
  const binding = join(directory, 'binding.json');
  const seal = join(directory, 'completed.sha256');
  const hash = digest(raw);
  const local = { ...env, DIAGENT_TASK_PROTOCOL_DIR: directory, OUTPUT_DIR: directory,
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_PAUSE_ON_LIMIT: 'false' };
  let session_id: string;
  // Only the exclusive directory creator can open (and truncate) the task protocol.
  await mkdir(root, { recursive: true, mode: 0o700 });
  let fresh = false;
  if (!expected) {
    try {
      await mkdir(directory, { mode: 0o700 });
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  if (fresh) {
    const config = await loadTaskConfig(local);
    if (config.toolIds?.length !== 0 || config.subagents.length || config.mcpConfigPath
        || config.onStepLimit === 'pause' || config.mcpToolNames.length) throw new Error('Unsupported profile');
    config.prompt = input.prompt;
    const protocol = await TaskResultProtocol.open(local, config);
    if (!protocol) throw new Error('Missing task protocol');
    session_id = protocol.traceSessionId;
    if (env.DIOS_TOOL_SOCKET) {
      if (!isAbsolute(env.DIOS_TOOL_SOCKET)) throw new Error('Invalid Worker channel');
      config.workerMcp = { socket: env.DIOS_TOOL_SOCKET, session: session_id };
    }
    await writeFile(binding, JSON.stringify({ run, attempt, hash, session_id }), { flag: 'wx' });
    const cancellation = new AbortController();
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(1_800_000)]);
    const pending = join(directory, 'stop_pending');
    let recording: Promise<boolean> | undefined;
    let active = false;
    const recordStop = () => recording ??= writeFile(pending, session_id, { flag: 'wx' }).then(() => true, () => false);
    const cancel = () => cancellation.abort();
    signal.addEventListener('abort', recordStop, { once: true });
    process.on('SIGTERM', cancel).on('SIGINT', cancel);
    emit({ type: 'session', session_id });
    let reply: string;
    try {
      if (config.workerMcp) await waitForWorker(config.workerMcp.socket, session_id, signal);
      signal.throwIfAborted();
      reply = await runDshTask(config, protocol.runDirectory, signal,
        () => {}, undefined, event => protocol.observe(event),
        { sessionId: session_id, onHarnessActive: value => { active = value; } });
      signal.throwIfAborted();
      if (!reply.trim()) throw new Error('Empty result');
    } catch (error) {
      if (signal.aborted || active) {
        if (!await recordStop() || active) {
          emit({ type: 'error', code: 'RESULT_INCOMPLETE' });
          process.exitCode = 1;
          return;
        }
        const code = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'interrupted';
        await protocol.finish('failed', config, '', code);
        await rename(pending, join(directory, 'stopped'));
      } else {
        await protocol.finish('failed', config, '', 'engine_error');
      }
      throw error;
    } finally {
      signal.removeEventListener('abort', recordStop);
      process.off('SIGTERM', cancel).off('SIGINT', cancel);
    }
    await protocol.finish('completed', config, reply);
  } else {
    const saved = JSON.parse(await readFile(binding, 'utf8'));
    session_id = saved.session_id;
    if (saved.run !== run || saved.attempt !== attempt || saved.hash !== hash
        || !session_id || (expected && expected !== session_id)) throw new Error('Attempt conflict');
    emit({ type: 'session', session_id });
  }
  const data = await readFile(join(directory, 'result.json'), 'utf8');
  const result = JSON.parse(data);
  if (result.version !== 2 || result.status !== 'completed' || !result.summary.trim()) throw new Error('No result');
  const receipt = digest(JSON.stringify([run, attempt, hash, session_id, digest(data)]));
  if (fresh) await writeFile(seal, receipt, { flag: 'wx' });
  else if (await readFile(seal, 'utf8') !== receipt) throw new Error('Receipt conflict');
  emit({ type: 'result', session_id, result: { summary: result.summary, evidence: ['sha256:' + receipt] } });
}

main(process.env).catch(error => {
  emit({ type: 'error', code: error.code === 'ENOENT' ? 'RESULT_INCOMPLETE' : 'AGENT_EXECUTION_REJECTED' });
  process.exitCode = 1;
});
