/** Private, serial Worker control. No TCP listener or independent task admission. */
import { lstat, mkdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { ResidentDsh } from '../dsh/task-runtime.js';

type Execute = (env: NodeJS.ProcessEnv, op: string | undefined, emit: (value: object) => void,
  resident: ResidentDsh, signal?: AbortSignal) => Promise<void>;
type Command = Record<string, string>;

export async function residentEntry(op: string, execute: Execute) {
  const root = process.env.DIAGENT_TASK_PROTOCOL_DIR;
  if (!root || !isAbsolute(root)) throw new Error('Missing private directory');
  const path = join(root, 'worker.sock');
  const initial = process.env.DIOS_CONTROL;
  delete process.env.DIOS_CONTROL;
  if (!initial) throw new Error('Missing Worker request');
  if (op === '--control') {
    const client = createConnection(path);
    client.setTimeout(3000, () => client.destroy(new Error('Timeout')));
    client.write(initial + '\n');
    for await (const data of client) process.stdout.write(data);
    return;
  }
  await mkdir(root, {recursive:true, mode:0o700});
  const resident = new ResidentDsh();
  let state: 'empty' | 'running' | 'done' | 'releasing' | 'idle' | 'failed' | 'fenced' = 'empty';
  let owner: string | null = null;
  let scope: string | undefined;
  let env: NodeJS.ProcessEnv;
  let frames: {type?:string;code?:string}[] = [];
  const cancellation = new AbortController();
  let pending: Promise<void> | undefined;
  const denied = {ok:false};
  async function handle(cmd: Command) {
    if (!cmd.owner || typeof cmd.owner !== 'string') return denied;
    if (state === 'fenced') return {ok: owner === cmd.owner && cmd.op === 'fence'};
    if (cmd.op === 'submit') {
      if ((state !== 'empty' && state !== 'idle') || cmd.previous !== owner || cmd.owner === owner
          || !cmd.scope || typeof cmd.scope !== 'string' || (scope && cmd.scope !== scope)
          || !cmd.run_id || !cmd.attempt_id || typeof cmd.input !== 'string') return denied;
      scope = cmd.scope;
      owner = cmd.owner;
      frames = [];
      state = 'running';
      env = {...process.env, DIOS_RUN_ID:cmd.run_id, DIOS_ATTEMPT_ID:cmd.attempt_id, DIOS_WORK_INPUT:cmd.input,
        DIAGENT_TASK_RESUME_SESSION:''};
      pending = execute(env, undefined, frame => frames.push(frame), resident, cancellation.signal).then(() => {
        if (state === 'running') state = frames.at(-1)?.type === 'result' ? 'done' : 'failed';
      }).catch(() => {
        if (state === 'running') state = 'failed';
        frames.push({type:'error',code:'AGENT_EXECUTION_REJECTED'});
      });
      return {ok:true};
    }
    if (owner !== cmd.owner) return denied;
    if (cmd.op === 'status') return {ok:true, state, frames};
    if (cmd.op === 'fence') {
      state = 'fenced';
      cancellation.abort();
      return {ok:true};
    }
    if (!cmd.session_id || !['result','release'].includes(cmd.op)) return denied;
    if (state !== 'done' && state !== 'idle' && !(state === 'failed' && cmd.op === 'result')) return denied;
    const release = cmd.op === 'release';
    const before = state;
    if (release) state = 'releasing';
    let value: {status?:string} = {};
    try {
      // Check first release only. A retry after release must not touch the next listener.
      if (release && before === 'done' && env.DIOS_TOOL_SOCKET) {
        for (const path of [env.DIOS_TOOL_SOCKET, env.DIOS_MODEL_SOCKET]) {
          if (!path) continue;
          const detached = await lstat(path).then(() => false, error => error.code === 'ENOENT');
          if (!detached || state !== 'releasing') return denied;
        }
      }
      await execute({...env, DIAGENT_TASK_RESUME_SESSION:cmd.session_id, DIAGENT_TASK_RECEIPT:cmd.receipt},
        release ? '--release' : '--get-result', frame => {value=frame;}, resident);
      if (release && state === 'releasing') state = value.status === 'released' ? 'idle' : 'failed';
      return value;
    } finally {
      if (release && state === 'releasing') state = before;
    }
  }
  const server = createServer({allowHalfOpen:true}, async socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(4000, () => socket.destroy());
    try {
      let data = '';
      for await (const chunk of socket.setEncoding('utf8').iterator({destroyOnReturn:false})) {
        data += chunk;
        if (data.length > 131072) throw new Error('Oversized command');
        if (data.endsWith('\n')) break;
      }
      socket.end(JSON.stringify(await handle(JSON.parse(data))));
    } catch { socket.end(JSON.stringify(denied)); }
  });
  const first = JSON.parse(initial);
  if (first.op !== 'submit' || !(await handle(first) as {ok?:boolean}).ok) throw new Error('Invalid launch');
  const shutdown = async () => {
    state = 'fenced';
    cancellation.abort();
    server.close();
    await pending;
    await resident.close();
  };
  process.once('SIGTERM', shutdown).once('SIGINT', shutdown);
  process.umask(0o077);
  server.listen(path, () => process.stdout.write('ready\n'));
}
