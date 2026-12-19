/** DiOS jsonl-v1 entry. The Worker owns dispatch, authorization and final acceptance. */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { openWorkerModelRelay } from './model-bridge.js';
import { residentEntry } from './resident.js';
import { runDshTask, type ResidentDsh } from '../dsh/task-runtime.js';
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

async function main(env: NodeJS.ProcessEnv, op: string | undefined, emit: (frame: object) => void, resident?: ResidentDsh, shutdown?: AbortSignal) {
  const release = op === '--release';
  const query = release || op === '--get-result';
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
  const scratch = join(directory, 'private');
  const binding = join(directory, 'binding.json');
  const resultPath = join(directory, 'result.json');
  const hash = digest(raw);
  const local = { ...env, DIAGENT_TASK_PROTOCOL_DIR: directory, OUTPUT_DIR: directory,
    DIAGENT_ENABLE_DIOS_EVENTS: 'false', DIAGENT_TASK_PAUSE_ON_LIMIT: 'false' };
  let session_id: string;
  let privateOnly = false;
  const receiptFor = (data: string) => digest(JSON.stringify([run, attempt, hash, session_id, digest(data)]));
  const seal = (status: string) => join(directory, status + '.sha256');
  const publish = async (file: string, content: string) => {
    // Only the exclusive directory creator publishes bindings and receipts.
    await writeFile(file + '.tmp', content, { flag: 'wx' });
    await rename(file + '.tmp', file);
  };
  // Only the exclusive directory creator can open (and truncate) the task protocol.
  if (query && !expected) throw new Error('Missing original session');
  if (!query) await mkdir(root, { recursive: true, mode: 0o700 });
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
    if (resident) {
      shutdown?.throwIfAborted();
      if (config.managedModelSocket || config.managedModelRefresh
          || config.hostTools?.length || config.skillNames?.length || config.maxToolRounds !== undefined) {
        throw new Error('Unsupported resident profile');
      }
      const profile = digest(JSON.stringify({...config, outputDir: undefined, protocolDir: undefined}));
      if (resident.profile && resident.profile !== profile) throw new Error('Profile changed');
      resident.profile = profile;
    }
    if (env.DIOS_MODEL_SOCKET && (!env.DIOS_TOOL_SOCKET || !isAbsolute(env.DIOS_MODEL_SOCKET)
        || config.managedModelSocket || config.managedModelRefresh || config.model.apiKey !== 'not-needed'
        || config.model.baseURL !== 'http://127.0.0.1/v1')) throw new Error('Invalid Worker model profile');
    config.prompt = input.prompt;
    const protocol = await TaskResultProtocol.open(local, config);
    if (!protocol) throw new Error('Missing task protocol');
    session_id = protocol.traceSessionId;
    if (env.DIOS_TOOL_SOCKET) {
      if (!isAbsolute(env.DIOS_TOOL_SOCKET)) throw new Error('Invalid Worker channel');
      // MCP uses this ID for request keys only. The Worker binds authority to each new session below.
      config.workerMcp = { socket: env.DIOS_TOOL_SOCKET, session: resident?.sessionId ?? session_id };
    }
    await mkdir(scratch, { mode: 0o700 });
    // Broker exit and external credential teardown are not attested by the adapter.
    privateOnly = !config.managedModelSocket && !config.managedModelRefresh;
    await publish(binding, JSON.stringify({ run, attempt, hash, session_id, privateOnly }));
    const cancellation = new AbortController();
    const signal = AbortSignal.any([...(shutdown ? [shutdown] : []), cancellation.signal, AbortSignal.timeout(1_800_000)]);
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
      {
        await using relay = env.DIOS_MODEL_SOCKET
          ? await openWorkerModelRelay(env.DIOS_MODEL_SOCKET, resident?.modelPort) : undefined;
        if (relay) {
          if (resident) resident.modelPort = relay.port;
          config.model.baseURL = 'http://127.0.0.1:' + relay.port + '/v1';
        }
        reply = await runDshTask(config, protocol.runDirectory, signal,
          () => {}, undefined, event => protocol.observe(event),
          { resident, scratch: resident ? root : scratch, sessionId: session_id, onHarnessActive: value => { active = value; } });
      }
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
      await publish(seal('failed'), receiptFor(await readFile(resultPath, 'utf8')));
      // A sealed failure is final even when the engine reported a missing file.
      throw new Error('Execution failed', { cause: error });
    } finally {
      signal.removeEventListener('abort', recordStop);
      process.off('SIGTERM', cancel).off('SIGINT', cancel);
    }
    await protocol.finish('completed', config, reply);
  } else {
    if (resident && !query) throw new Error('Attempt already bound');
    const saved = JSON.parse(await readFile(binding, 'utf8'));
    session_id = saved.session_id;
    privateOnly = saved.privateOnly === true;
    if (saved.run !== run || saved.attempt !== attempt || saved.hash !== hash
        || !session_id || (expected && expected !== session_id)) throw new Error('Attempt conflict');
    if (!query) emit({ type: 'session', session_id });
  }
  const identity = { run_id: run, attempt_id: attempt, session_id };
  const read = (file: string) => readFile(file, 'utf8').catch(error => {
    if (query && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const data = await read(resultPath);
  if (data === undefined) return emit({ ...identity, status: 'incomplete' });
  const result = JSON.parse(data);
  if (result.version !== 2) throw new Error('Invalid result');
  if (query && result.status === 'paused') return emit({ ...identity, status: 'incomplete' });
  if (result.status !== 'completed' && !(query && result.status === 'failed')) throw new Error('No result');
  if (result.status === 'completed' && !result.summary.trim()) throw new Error('Empty result');
  const receipt = receiptFor(data);
  if (fresh) await publish(seal('completed'), receipt);
  else {
    const saved = await read(seal(result.status));
    if (saved === undefined) return emit({ ...identity, status: 'incomplete' });
    if (saved !== receipt) throw new Error('Receipt conflict');
  }
  if (result.status === 'failed' && result.error_code !== 'engine_error'
      && await read(join(directory, 'stopped')) !== session_id) throw new Error('Stop conflict');
  if (release) {
    if (env.DIAGENT_TASK_RECEIPT !== 'sha256:' + receipt) throw new Error('Release conflict');
    // Keep the exclusive marker even after a crash. Never retry destructive work on uncertain state.
    const marker = join(directory, 'release');
    const outcome = join(marker, 'outcome.json');
    try {
      await mkdir(marker, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const saved = await read(outcome);
      if (!saved) return emit({ ...identity, status: 'incomplete' });
      const prior = JSON.parse(saved);
      if (prior.receipt !== receipt || !['released', 'quarantined'].includes(prior.status)) {
        throw new Error('Release conflict');
      }
      return emit({ ...identity, status: prior.status, evidence: ['sha256:' + receipt] });
    }
    // Only an empty, Attempt-local home is eligible for release.
    const empty = await rmdir(scratch).then(() => true, () => false);
    const status = empty && privateOnly ? 'released' : 'quarantined';
    await publish(outcome, JSON.stringify({ receipt, status }));
    return emit({ ...identity, status, evidence: ['sha256:' + receipt] });
  }
  if (result.status === 'failed') {
    return emit({ ...identity, status: 'failed', error_code: result.error_code, output_sha256: digest(data),
      evidence: ['sha256:' + receipt] });
  }
  const output = { summary: result.summary, evidence: ['sha256:' + receipt] };
  if (query) emit({ ...identity, status: 'completed', output_sha256: digest(data), result: output });
  else emit({ type: 'result', session_id, result: output });
}

async function entry() {
  const op = process.argv[2];
  if (process.argv.length === 3 && (op === '--resident' || op === '--control')) return residentEntry(op, main);
  if (process.argv.length !== 2 && !(process.argv.length === 3 && (op === '--get-result' || op === '--release'))) {
    throw new Error('Unknown operation');
  }
  await main(process.env, op, emit);
}

entry().catch(error => {
  if (process.argv[2] === '--get-result' && error.code === 'ENOENT') return emit({ status: 'unknown' });
  emit({ type: 'error', code: error.code === 'ENOENT' ? 'RESULT_INCOMPLETE' : 'AGENT_EXECUTION_REJECTED' });
  process.exitCode = 1;
});
