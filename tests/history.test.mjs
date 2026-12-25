import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname, basename } from 'node:path';
import { CodexHistory, isUnsupportedSectionError } from '../lib/history.mjs';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pocket-history-'));
  t.after(async () => { assert.equal(dirname(resolve(root)), resolve(tmpdir())); assert.ok(basename(root).startsWith('pocket-history-')); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, 'project'));
  const calls = []; let broken = false;
  let sectionsUnsupported = false;
  const section = { id: 'section-1', name: 'A-记忆系统', appearance: { color: 'blue' } };
  const row = { id: 'desktop-1', cwd: join(root, 'project'), name: 'Real title', preview: 'preview', source: 'vscode', historyMode: 'paginated', updatedAt: 123, section, sectionEnteredAt: 123 };
  const backend = { connected: true, request: async (method, params) => {
    calls.push({ method, params });
    if (broken) throw new Error('network down');
    if (method === 'threadSection/list') {
      if (sectionsUnsupported) throw Object.assign(new Error('Unexpected fake method: threadSection/list'), { code: -32601 });
      return { data: [section, { id: 'pinned-1', name: 'Pinned' }], nextCursor: null };
    }
    if (params.archived) return { data: [{ ...row, id: 'archived' }], nextCursor: null };
    return params.cursor ? { data: [{ ...row, id: 'older' }], nextCursor: null } : { data: [row, { ...row, id: 'agent', source: { subAgent: {} } }, { ...row, id: 'ephemeral', ephemeral: true }], nextCursor: 'second' };
  } };
  return { root, row, section, calls, backend, history: new CodexHistory({ backend, dataDir: join(root, '.data') }), break: () => { broken = true; }, unsupportedSections: () => { sectionsUnsupported = true; } };
}
test('history sync drains active and archived pages, excludes agents and caches only metadata', async t => {
  const f = await fixture(t); await f.history.sync([], true);
  assert.equal(f.history.entries.size, 3); assert.equal(f.history.get('desktop-1').title, 'Real title');
  assert.equal(f.history.get('archived').archived, true); assert.equal(f.history.workspaces.length, 1);
  assert.ok(f.calls.filter(c => c.method === 'thread/list').every(c => c.params.useStateDbOnly === true));
  const workspaceId = f.history.get('older').workspaceId;
  await f.history.sync([], true); assert.equal(f.history.get('older').workspaceId, workspaceId); assert.equal(f.history.workspaces.length, 1);
  const restored = new CodexHistory({ backend: { connected: false }, dataDir: join(f.root, '.data') });
  await restored.load(); assert.equal(restored.entries.size, 3); assert.equal(restored.workspaces[0].id, workspaceId);
  assert.equal(f.history.sectionsSupported, true);
  assert.deepEqual(f.history.sections.map(s => s.name), ['A-记忆系统', 'Pinned']);
  assert.equal(f.history.get('desktop-1').section.name, 'A-记忆系统');
  assert.equal(f.history.get('desktop-1').sectionEnteredAt, 123000);
  assert.equal(restored.sectionsSupported, true);
  assert.deepEqual(restored.sections.map(s => s.id), ['section-1', 'pinned-1']);
});
test('old app-server without section protocol keeps history working and disables sections cleanly', async t => {
  const f = await fixture(t); f.unsupportedSections();
  await f.history.sync([], true);
  assert.equal(f.history.error, '');
  assert.equal(f.history.entries.size, 3);
  assert.equal(f.history.sectionsSupported, false);
  assert.deepEqual(f.history.sections, []);
  assert.equal(isUnsupportedSectionError(new Error('Unexpected fake method: threadSection/list')), true);
  assert.equal(isUnsupportedSectionError(new Error('socket closed')), false);
});
test('failed sync retains previous cache and unlisted IDs cannot be read', async t => {
  const f = await fixture(t); await f.history.sync([], true); f.break(); await f.history.sync([], true);
  assert.equal(f.history.entries.size, 3); assert.match(f.history.error, /保留上次/);
  const before = f.calls.length; await assert.rejects(f.history.read('not-listed'), { code: 'NOT_FOUND' }); assert.equal(f.calls.length, before);
});
test('workspace mapping is exact and unavailable history directories stay visible', async t => {
  const f = await fixture(t); const parent = { id: 'broad', path: f.root };
  await f.history.sync([parent], true); assert.notEqual(f.history.get('desktop-1').workspaceId, 'broad');
  const exact = { id: 'project', path: f.row.cwd }; await f.history.sync([exact], true);
  assert.equal(f.history.get('desktop-1').workspaceId, 'project'); assert.equal(f.history.workspaces.length, 0);
});

test('large tool detail pages shrink progressively without requesting full thread history', async t => {
  const f = await fixture(t); await f.history.sync([], true); const limits = [];
  f.backend.request = async (method, params) => {
    assert.equal(method, 'thread/items/list'); limits.push(params.limit);
    if (params.limit > 1) throw Object.assign(new Error('too large'), { code: 'RESPONSE_TOO_LARGE' });
    return { data: [{ turnId: 'turn-1', item: { id: 'item-1', type: 'agentMessage', text: 'bounded' } }], nextCursor: 'next' };
  };
  assert.equal((await f.history.items('desktop-1', 'turn-1', null)).data.length, 1);
  assert.deepEqual(limits, [20, 5, 1]);
});
