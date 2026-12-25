import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { WorkspaceFiles, UPLOAD_LIMIT } from '../lib/files.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pocket-files-'));
  await mkdir(join(root, 'workspace'));
  await mkdir(join(root, '.data'));
  t.after(async () => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('pocket-files-'));
    await rm(root, { recursive: true, force: true });
  });
  const files = new WorkspaceFiles({ root, dataDir: join(root, '.data'), workspace: async id => {
    if (!['w', 'root'].includes(id)) throw new Error('unknown workspace');
    return { path: id === 'root' ? root : join(root, 'workspace') };
  } });
  return { root, files, workspace: join(root, 'workspace') };
}

test('uploads preserve bytes and names without overwriting; attachment paths survive recreation', async t => {
  const f = await fixture(t);
  const data = Buffer.from('你好\u0000附件\n');
  const a = await f.files.upload('w', '测试.txt', [data]);
  const b = await f.files.upload('w', '测试.txt', [Buffer.from('second')]);
  assert.notEqual(a.path, b.path);
  const result = await f.files.read('w', a.path);
  assert.deepEqual(await result.handle.readFile(), data); await result.handle.close();
  assert.equal((await f.files.list('w')).entries[0].name, '.pocket-uploads');
  const inputs = await f.files.inputs('w', [a.path]);
  assert.equal(inputs.files[0].name, '测试.txt');
  assert.equal(inputs.images.length, 0);
  assert.deepEqual(await readFile(join(f.workspace, a.path)), data);
});

test('rejects traversal, Windows alternate streams, absolute paths, reserved names and protected paths', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, '.data', 'auth.json'), 'secret');
  await writeFile(join(f.root, 'config.json'), 'private config');
  await writeFile(join(f.workspace, '.env.local'), 'secret');
  for (const value of ['../config.json', '/config.json', 'C:/Windows', 'a/../../config.json', 'a\\..\\secret', 'foo:bar', 'CON', 'a/./b', 'a//b', 'x.']) {
    await assert.rejects(f.files.location('w', value));
  }
  for (const value of ['../oops', 'a/b', '.env', 'CON.txt', 'a:secret', 'bad.']) await assert.rejects(f.files.upload('w', value, []));
  await assert.rejects(f.files.read('root', '.data/auth.json'));
  await assert.rejects(f.files.read('root', 'config.json'));
  assert.equal((await f.files.list('w')).entries.length, 0);
  assert.deepEqual((await f.files.list('root')).entries.map(e => e.name), ['workspace']);
});

test('rejects junction escape and hardlinked files', async t => {
  const f = await fixture(t);
  const outside = join(f.root, 'outside'); await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'secret');
  await symlink(outside, join(f.workspace, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(join(outside, 'secret.txt'), join(f.workspace, 'linked.txt'));
  await assert.rejects(f.files.read('w', 'jump/secret.txt'));
  await assert.rejects(f.files.read('w', 'linked.txt'));
  await assert.rejects(f.files.inputs('w', ['linked.txt']));
  assert.equal((await f.files.list('w')).entries.length, 0);
});

test('upload rejects a replaced upload directory and removes oversized partial file', async t => {
  const f = await fixture(t);
  const parent = join(f.workspace, '.pocket-uploads');
  await mkdir(parent);
  await assert.rejects(f.files.upload('w', 'large.bin', [Buffer.alloc(UPLOAD_LIMIT), Buffer.from('x')]), /25 MB/);
  const dirs = (await f.files.list('w', '.pocket-uploads')).entries;
  assert.equal((await f.files.list('w', dirs[0].path)).entries.length, 0);
  const other = join(f.root, 'other'); await mkdir(other);
  const second = new WorkspaceFiles({ root: f.root, dataDir: join(f.root, '.data'), workspace: async () => ({ path: other }) });
  await symlink(f.workspace, join(other, '.pocket-uploads'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(second.upload('w', 'blocked.txt', [Buffer.from('x')]));
});

test('previews text with a bounded read and streams verified binary types', async t => {
  const f = await fixture(t);
  const text = 'const answer = 42;\n中文内容\n'.repeat(30000);
  await writeFile(join(f.workspace, 'source.js'), text);
  const preview = await f.files.preview('w', 'source.js');
  assert.equal(preview.kind, 'text');
  assert.equal(preview.name, 'source.js');
  assert.equal(preview.size, Buffer.byteLength(text));
  assert.equal(preview.truncated, true);
  assert.equal(Buffer.byteLength(preview.text), 512 * 1024);
  assert.ok(text.startsWith(preview.text));

  await writeFile(join(f.workspace, 'image.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const image = await f.files.preview('w', 'image.png');
  assert.equal(image.kind, 'image/png');
  assert.equal(image.size, 8);
  try { assert.deepEqual(await image.handle.readFile(), Buffer.from('89504e470d0a1a0a', 'hex')); }
  finally { await image.handle.close(); }

  await writeFile(join(f.workspace, 'fake.png'), '<script>alert(1)</script>');
  await assert.rejects(f.files.preview('w', 'fake.png'), /暂不支持预览/);
  await writeFile(join(f.workspace, 'binary.log'), Buffer.from([0, 1, 2, 3]));
  await assert.rejects(f.files.preview('w', 'binary.log'), /不是可预览文本/);
  await assert.rejects(f.files.preview('w', '../config.json'));
});

test('preview leaves a split UTF-8 character out of a truncated Chinese document', async t => {
  const f = await fixture(t);
  const start = 'a'.repeat(512 * 1024 - 1);
  await writeFile(join(f.workspace, 'sample.md'), start + '中文');
  const result = await f.files.preview('w', 'sample.md');
  assert.ok(result.truncated);
  assert.equal(result.text, start);
});
