/** 验证控制器路径到 Docker daemon 挂载源的边界，不依赖运行中的 Docker。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { buildDockerRunArgs, createTaskDocker } from '../dist/task-api/docker.js';

const task = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  workspace: '/data/jobs/550e8400-e29b-41d4-a716-446655440000/workspace',
  config: '/data/jobs/550e8400-e29b-41d4-a716-446655440000/task.json',
  protocolDir: '/data/jobs/550e8400-e29b-41d4-a716-446655440000/control',
  profile: '/data/profiles/reviewer',
};

function mounts(mapping, launch = task) {
  const args = buildDockerRunArgs('task-image', undefined, {}, launch, mapping);
  return args.flatMap((arg, index) => arg === '--mount' ? [args[index + 1]] : []);
}

test('translates job and profile binds to POSIX host roots', () => {
  assert.deepEqual(mounts({ containerRoot: '/data/jobs', hostRoot: '/var/lib/diagent/jobs/',
    containerProfilesDir: '/data/profiles', hostProfilesDir: '/etc/diagent/profiles/' }), [
    'type=bind,"source=/var/lib/diagent/jobs/550e8400-e29b-41d4-a716-446655440000/workspace",target=/workspace',
    'type=bind,"source=/etc/diagent/profiles/reviewer",target=/profile,readonly',
    'type=bind,"source=/var/lib/diagent/jobs/550e8400-e29b-41d4-a716-446655440000/task.json",target=/run/diagent/task.json,readonly',
    'type=bind,"source=/var/lib/diagent/jobs/550e8400-e29b-41d4-a716-446655440000/control",target=/run/diagent/protocol',
  ]);
});

test('translates Linux controller paths to Windows host roots with CSV escaping', () => {
  assert.deepEqual(mounts({ containerRoot: '/data/jobs', hostRoot: 'D:\\Agent, "Data"\\jobs\\',
    containerProfilesDir: '/data/profiles', hostProfilesDir: 'D:/Agent/profiles/' }), [
    'type=bind,"source=D:\\Agent, ""Data""\\jobs\\550e8400-e29b-41d4-a716-446655440000\\workspace",target=/workspace',
    'type=bind,"source=D:\\Agent\\profiles\\reviewer",target=/profile,readonly',
    'type=bind,"source=D:\\Agent, ""Data""\\jobs\\550e8400-e29b-41d4-a716-446655440000\\task.json",target=/run/diagent/task.json,readonly',
    'type=bind,"source=D:\\Agent, ""Data""\\jobs\\550e8400-e29b-41d4-a716-446655440000\\control",target=/run/diagent/protocol',
  ]);
});

const bindMapping = { containerRoot: '/data/jobs', hostRoot: '/var/lib/diagent/jobs',
  containerProfilesDir: '/data/profiles', hostProfilesDir: '/etc/diagent/profiles' };

test('mounts job directories, a single config file and readonly profile using named volume subpaths', () => {
  assert.deepEqual(mounts({ containerRoot: '/data/jobs', jobsVolume: 'diagent-control-jobs',
    containerProfilesDir: '/data/profiles', profilesVolume: 'diagent-profiles' }), [
    'type=volume,source=diagent-control-jobs,volume-subpath=550e8400-e29b-41d4-a716-446655440000/workspace,target=/workspace',
    'type=volume,source=diagent-profiles,volume-subpath=reviewer,target=/profile,readonly',
    'type=volume,source=diagent-control-jobs,volume-subpath=550e8400-e29b-41d4-a716-446655440000/task.json,target=/run/diagent/task.json,readonly',
    'type=volume,source=diagent-control-jobs,volume-subpath=550e8400-e29b-41d4-a716-446655440000/control,target=/run/diagent/protocol',
  ]);
});

for (const [field, source] of [
  ['workspace', '/data/jobs/../secret'], ['config', '/data/jobs-other/task.json'],
  ['protocolDir', '/data/jobs'], ['profile', '/data/profiles/../reviewer'],
  ['workspace', '/elsewhere/workspace'], ['workspace', '/data/jobs/../../jobs/id/workspace'],
]) {
  test(`rejects escaped or non-child ${field} bind: ${source}`, () => {
    assert.throws(() => mounts(bindMapping, { ...task, [field]: source }), { status: 500, message: /mount path/i });
  });
}

for (const mapping of [
  { ...bindMapping, jobsVolume: 'jobs' },
  { ...bindMapping, profilesVolume: 'profiles' },
  { hostRoot: '/host/jobs' }, { jobsVolume: 'jobs' },
  { hostProfilesDir: '/host/profiles' }, { profilesVolume: 'profiles' },
]) {
  test(`rejects conflicting or incomplete mount mapping at adapter creation: ${JSON.stringify(mapping)}`, () => {
    assert.throws(() => createTaskDocker('task-image', undefined, {}, mapping), { status: 500, message: /DIAGENT_TASK_/ });
  });
}

for (const field of ['jobsVolume', 'profilesVolume']) {
  for (const name of ['', '-jobs', 'jobs,readonly', 'jobs volume', '"jobs"', 'jobs/child', 'a'.repeat(129), 'jobs\n']) {
    test(`rejects invalid ${field} at adapter creation: ${JSON.stringify(name)}`, () => {
      assert.throws(() => createTaskDocker('task-image', undefined, {}, {
        containerRoot: '/data/jobs', containerProfilesDir: '/data/profiles', [field]: name,
      }), { status: 500, message: /DIAGENT_TASK_/ });
    });
  }
}

for (const field of ['hostRoot', 'hostProfilesDir']) {
  for (const path of ['', ' ', '-host', '/host/../secret', 'D:\\host\\..\\secret', '/host\n', 'relative/path']) {
    test(`rejects invalid ${field} at adapter creation: ${JSON.stringify(path)}`, () => {
      assert.throws(() => createTaskDocker('task-image', undefined, {}, {
        containerRoot: '/data/jobs', containerProfilesDir: '/data/profiles', [field]: path,
      }), { status: 500, message: /DIAGENT_TASK_/ });
    });
  }
}

for (const source of ['/data/jobs-other/config', '/data/jobs', '/data/jobs/../secret', '/data/jobs/id,readonly',
  '/data/jobs/id"quoted', '/data/jobs/id\n', '/data/jobs/id\\..\\secret', '/data/jobs/id/../../secret']) {
  test(`rejects unsafe volume subpaths: ${JSON.stringify(source)}`, () => {
    assert.throws(() => mounts({ containerRoot: '/data/jobs', jobsVolume: 'jobs' }, { ...task, config: source }), { status: 500, message: /mount path/i });
  });
}

test('normalizes Windows controller subpaths to POSIX volume subpaths', () => {
  assert.equal(mounts({ containerRoot: 'C:\\data\\jobs', jobsVolume: 'jobs' }, {
    ...task, workspace: 'C:\\data\\jobs\\id\\workspace', config: 'C:\\data\\jobs\\id\\task.json', protocolDir: 'C:\\data\\jobs\\id\\control',
  })[2], 'type=volume,source=jobs,volume-subpath=id/task.json,target=/run/diagent/task.json,readonly');
});

test('maps jobs and profiles independently and preserves unmapped bind paths', () => {
  assert.equal(mounts({ containerRoot: '/data/jobs', jobsVolume: 'Jobs_1.test-2' })[1],
    'type=bind,"source=/data/profiles/reviewer",target=/profile,readonly');
  assert.equal(mounts({ containerProfilesDir: '/data/profiles', profilesVolume: 'profiles' })[0],
    'type=bind,"source=/data/jobs/550e8400-e29b-41d4-a716-446655440000/workspace",target=/workspace');
});

for (const [hostEnv, volumeEnv] of [
  ['DIAGENT_TASK_HOST_ROOT', 'DIAGENT_TASK_JOBS_VOLUME'],
  ['DIAGENT_TASK_HOST_PROFILES_DIR', 'DIAGENT_TASK_PROFILES_VOLUME'],
]) {
  test(`CLI rejects ${hostEnv} combined with ${volumeEnv} before listening`, () => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DIAGENT_')));
    const child = spawnSync(process.execPath, ['dist/task-api/server.js'], { encoding: 'utf8', timeout: 2000, windowsHide: true,
      env: { ...env, DIAGENT_TASK_IMAGE: 'task-image', DIAGENT_TASK_API_TOKEN: 'test-token',
        DIAGENT_TASK_API_ROOT: join(process.cwd(), '.cache', 'dood-unused-' + randomUUID()),
        [hostEnv]: '/host/data', [volumeEnv]: 'data' } });
    assert.match(child.stderr, new RegExp(hostEnv + ' conflicts with ' + volumeEnv));
    assert.equal(child.status, 1);
    assert.equal(child.error, undefined);
  });
}
