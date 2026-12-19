import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

test('resident keeps the DSH child and context only after a matching release', {timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resident-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (requests.length === 3) { res.writeHead(400); res.end('rejected'); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'reply', object: 'chat.completion.chunk', created: 1,
      model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const path = join(dir, 'task.json');
  await writeFile(path, JSON.stringify({ models: { default_model: 'fixture', models: { fixture: {
    provider: 'openai', model: 'fixture', base_url: 'http://127.0.0.1:' + server.address().port + '/v1',
    api_key: 'fixture',
  } } }, task: { task: 'placeholder', workspace: dir, recursion_limit: 1, tool_selection: {tool_ids: []} } }));
  const env = { ...process.env, TASK_CONFIG:path, DIAGENT_TASK_PROTOCOL_DIR:join(dir, 'private') };
  const entry = 'dist/task/managed.js';
  const initial = {op:'submit',owner:'first',previous:null,scope:'one',
    run_id:'run-first',attempt_id:'attempt-first',input:JSON.stringify({prompt:'marker-first'})};
  await assert.rejects(promisify(execFile)(process.execPath,[entry,'--resident'],{env,timeout:2000}),
    error => error.code === 1);
  const host = execFile(process.execPath, [entry,'--resident'], {env:{...env,DIOS_CONTROL:JSON.stringify(initial)}});
  t.after(async () => {
    host.kill();
    if (host.exitCode === null && !host.signalCode) await new Promise(r => host.once('exit',r));
    await rm(dir, {recursive:true,force:true});
  });
  const call = async data => JSON.parse((await promisify(execFile)(process.execPath, [entry, '--control'], {
    env: {...env, DIOS_CONTROL: JSON.stringify(data)}, timeout: 4000
  })).stdout);
  const submit = (owner, previous, scope='one') => call({op:'submit',owner,previous,scope,
    run_id:'run-'+owner,attempt_id:'attempt-'+owner,input:JSON.stringify({prompt:'marker-'+owner})});
  const result = async owner => {
    for (let i=0;i<60;i++){
      const status=await call({op:'status',owner});
      if(status.frames.at(-1)?.type==='result') return status.frames;
      await delay(80);
    }
    assert.fail('no result');
  };
  await new Promise(resolve=>host.stdout.once('data',resolve).once('end',resolve));
  assert.equal((await submit('first',null)).ok,false);
  const first=await result('first');
  const children=()=>readFile('/proc/'+host.pid+'/task/'+host.pid+'/children','utf8');
  const pid=process.platform==='linux' ? (await children()).trim() : undefined;
  if(pid!==undefined)assert.match(pid,/^\d+$/);
  assert.equal((await submit('second','first')).ok,false);
  const release={op:'release',owner:'first',session_id:first[0].session_id,receipt:first[1].result.evidence[0]};
  assert.equal((await call({...release,receipt:'wrong'})).ok,false);
  assert.equal((await call(release)).status,'released');
  assert.equal((await submit('second','first','other')).ok,false);
  assert.equal((await submit('second','first')).ok,true);
  assert.equal((await call(release)).ok,false);
  assert.equal((await call({op:'fence',owner:'first'})).ok,false);
  const second=await result('second');
  assert.notEqual(first[0].session_id,second[0].session_id);
  assert.notEqual(first[1].result.evidence[0],second[1].result.evidence[0]);
  assert.equal(requests.length,2);
  assert.match(requests[1],/marker-first/);
  assert.match(requests[1],/marker-second/);
  if(pid!==undefined) assert.equal((await children()).trim(),pid);
  const details = {op:'result',owner:'second',session_id:second[0].session_id};
  assert.equal((await call({...details,session_id:'wrong'})).ok,false);
  assert.equal((await call(details)).status,'completed');
  await call({...details,op:'release',receipt:second[1].result.evidence[0]});
  assert.equal((await submit('third','second')).ok,true);
  for(let i=0;i<60;i++){
    const status=await call({op:'status',owner:'third'});
    if(status.state==='failed'){
      const failure=await call({op:'result',owner:'third',session_id:status.frames[0].session_id});
      assert.equal(failure.status,'failed');
      assert.equal(failure.error_code,'engine_error');
      assert.equal((await submit('fourth','third')).ok,false);
      return;
    }
    await delay(80);
  }
  assert.fail('missing failure');
});

test('resident shutdown cancels pending initialization', {timeout:8000}, async t => {
  const dir=await mkdtemp(join(tmpdir(),'initializing-'));
  const host=execFile(process.execPath,['--input-type=module','-e',`
    import {residentEntry} from './dist/task/resident.js';
    await residentEntry('--resident', async (env,op,emit,resident,signal)=>{
      await new Promise(resolve=>setTimeout(resolve,500));
      console.log(signal?.aborted ? 'cancelled' : 'started');
    });`], {env:{...process.env,DIAGENT_TASK_PROTOCOL_DIR:dir,DIOS_CONTROL:JSON.stringify({
      op:'submit',owner:'first',previous:null,scope:'one',run_id:'run',attempt_id:'one',input:'{}'
    })}});
  t.after(async()=>{host.kill();await rm(dir,{recursive:true,force:true});});
  let output='';
  for await (const line of host.stdout) {
    output+=line;
    if (String(line).includes('ready')) host.kill();
  }
  assert.match(output,/cancelled/);
});
