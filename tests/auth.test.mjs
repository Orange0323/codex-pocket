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
test('login survives restart and expires exactly six hours after login without sliding', async t => {
  const dir = await fixture(t); let clock = 1000000;
  const auth = new Auth(dir, 'test-password', { now: () => clock });
  const token = auth.login('test-password', 'local'); assert.ok(token); assert.equal(SESSION_SECONDS, 21600);
  const stored = await readFile(join(dir, 'sessions.json'), 'utf8'); assert.ok(!stored.includes(token)); assert.ok(!stored.includes('test-password'));
  clock += 5 * 60 * 60 * 1000;
  const restarted = new Auth(dir, 'test-password', { now: () => clock }); assert.equal(restarted.valid(token), true);
  clock += 60 * 60 * 1000 - 1; assert.equal(restarted.valid(token), true);
  clock++; assert.equal(restarted.valid(token), false);
  assert.equal(new Auth(dir, 'test-password', { now: () => clock }).valid(token), false);
});
test('logout is durable and changing credentials invalidates old sessions', async t => {
  const dir = await fixture(t), auth = new Auth(dir, 'test-password');
  const token = auth.login('test-password', 'local'); auth.logout(token);
  assert.equal(new Auth(dir, 'test-password').valid(token), false);
  const second = auth.login('test-password', 'local');
  assert.equal(new Auth(dir, 'changed-password').valid(second), false);
});
