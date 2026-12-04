/** multipart 字节边界与失败回收的公开解析接口测试。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readMultipart } from '../dist/task-api/multipart.js';

const boundary = 'test-boundary';
function body(parts, closing = true) {
  return Buffer.concat(parts.flatMap(({ name, filename, content }) => [
    Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"' + (filename === undefined ? '' : '; filename="' + filename + '"') + '\r\n\r\n'),
    Buffer.isBuffer(content) ? content : Buffer.from(content), Buffer.from('\r\n'),
  ]).concat(closing ? [Buffer.from('--' + boundary + '--\r\n')] : []));
}
const payload = (data = {}) => ({ name: 'payload', content: JSON.stringify({ profile: 'reviewer', prompt: 'Read', ...data }) });
async function fixture(run) {
  await mkdir('.cache', { recursive: true });
  const root = await mkdtemp(resolve('.cache/multipart-'));
  const parse = (buffer, limit = 10 * 1024 * 1024, quoted = true, stride = 1) => {
    const req = Readable.from(stride === 1 ? Array.from(buffer, byte => Buffer.from([byte])) : [buffer]);
    req.headers = { 'content-type': 'multipart/form-data; boundary=' + (quoted ? '"' + boundary + '"' : boundary) };
    return readMultipart(req, root, limit);
  };
  try { await run(parse, root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('one-byte chunks preserve binary, false boundary prefixes and UTF-8 payload after files', () => fixture(async parse => {
  const bytes = Buffer.concat([Buffer.from([0, 255, 128]), Buffer.from('\r\n--test-boundaryXXdata\r\n--test-boundar')]);
  const parsed = await parse(body([{ name: 'file', filename: 'binary.docx', content: bytes }, payload({ prompt: '读取文档🙂' })]));
  try {
    assert.equal(parsed.input.prompt, '读取文档🙂');
    assert.deepEqual(await readFile(parsed.files[0].path), bytes);
  } finally { await parsed.cleanup(); }
}));

for (const [label, parts, status, closing] of [
  ['missing payload', [{ name: 'file', filename: 'a.pdf', content: 'binary' }], 400],
  ['duplicate payload', [payload(), payload()], 400],
  ['unknown field', [payload(), { name: 'extra', content: 'text' }], 400],
  ['directory filename', [payload(), { name: 'file', filename: '../a.pdf', content: 'x' }], 400],
  ['reserved filename', [payload(), { name: 'file', filename: 'output', content: 'x' }], 400],
  ['Windows device filename', [payload(), { name: 'file', filename: 'CON.pdf', content: 'x' }], 400],
  ['duplicate binary names', [payload(), { name: 'file', filename: 'A.pdf', content: 'x' }, { name: 'file', filename: 'a.PDF', content: 'x' }], 400],
  ['JSON collision', [payload({ files: { 'A.PDF': 'text' } }), { name: 'files', filename: 'a.pdf', content: 'x' }], 400],
  ['invalid JSON', [{ name: 'payload', content: '{' }], 400],
  ['invalid UTF-8', [{ name: 'payload', content: Buffer.from([255]) }], 400],
  ['missing final boundary', [payload(), { name: 'file', filename: 'a.pdf', content: 'x' }], 400, false],
]) test('rejects ' + label + ' and removes staged files', () => fixture(async (parse, root) => {
  await assert.rejects(parse(body(parts, closing)), { status });
  assert.deepEqual(await readdir(root), []);
}));

test('upload byte limit cleans partially written files', () => fixture(async (parse, root) => {
  await assert.rejects(parse(body([payload(), { name: 'file', filename: 'a.pdf', content: 'x'.repeat(500) }]), 300),
    { status: 413, message: 'Task upload exceeds configured size limit' });
  assert.deepEqual(await readdir(root), []);
}));

test('65 multipart files are rejected', () => fixture(async (parse, root) => {
  await assert.rejects(parse(body([payload(), ...Array.from({ length: 65 }, (_, index) => ({ name: 'file', filename: 'input-' + index, content: 'x' }))])), { status: 400 });
  assert.deepEqual(await readdir(root), []);
}));

test('payload has an independent 1 MiB limit', () => fixture(async (parse, root) => {
  await assert.rejects(parse(body([payload({ prompt: 'x'.repeat(1024 * 1024) })]), 2 * 1024 * 1024, false, 64 * 1024), { status: 413 });
  assert.deepEqual(await readdir(root), []);
}));

test('aborted input closes file streams before removing staging', () => fixture(async (_parse, root) => {
  const req = Readable.from((async function* () {
    yield body([payload(), { name: 'file', filename: 'partial.pdf', content: 'binary' }], false);
    throw new Error('Client disconnected');
  })());
  req.headers = { 'content-type': 'multipart/form-data; boundary=' + boundary };
  await assert.rejects(readMultipart(req, root, 1024 * 1024), /Client disconnected/);
  assert.deepEqual(await readdir(root), []);
}));
