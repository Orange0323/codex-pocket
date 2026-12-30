import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { Auth, SESSION_SECONDS } from '../lib/auth.mjs';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-auth-'));
  t.after(async () => { assert.equal(dirname(resolve(dir)), resolve(tmpdir())); assert.ok(basename(dir).startsWith('pocket-auth-')); await rm(dir, { recursive: true, force: true }); });
  return dir;
}
test('login survives restart and expires exactly 30 days after login without sliding', async t => {
  const dir = await fixture(t); let clock = 1000000;
  const auth = new Auth(dir, 'test-password', { now: () => clock });
  const token = await auth.login('test-password', 'local'); assert.ok(token); assert.equal(SESSION_SECONDS, 30 * 24 * 60 * 60);
  const stored = await readFile(join(dir, 'sessions.json'), 'utf8'); assert.ok(!stored.includes(token)); assert.ok(!stored.includes('test-password'));
  clock += SESSION_SECONDS * 1000 - 1;
  const restarted = new Auth(dir, 'test-password', { now: () => clock }); assert.equal(restarted.valid(token), true);
  clock++; assert.equal(restarted.valid(token), false);
  assert.equal(new Auth(dir, 'test-password', { now: () => clock }).valid(token), false);
});
test('logout is durable and changing credentials invalidates old sessions', async t => {
  const dir = await fixture(t), auth = new Auth(dir, 'test-password');
  const token = await auth.login('test-password', 'local'); auth.logout(token);
  assert.equal(new Auth(dir, 'test-password').valid(token), false);
  const second = await auth.login('test-password', 'local');
  assert.equal(new Auth(dir, 'changed-password').valid(second), false);
});

test('login failures are rate limited per address and expire', async t => {
  const dir = await fixture(t); let clock = 1000000;
  const auth = new Auth(dir, 'test-password', { now: () => clock });
  for (let i = 0; i < 8; i++) assert.equal(await auth.login('wrong', '203.0.113.10'), null);
  await assert.rejects(auth.login('wrong', '203.0.113.10'), { status: 429 });
  assert.equal(await auth.login('wrong', '203.0.113.11'), null);
  clock += 60_001;
  assert.ok(await auth.login('test-password', '203.0.113.10'));
  assert.equal(auth.attempts.size, 0);
});
