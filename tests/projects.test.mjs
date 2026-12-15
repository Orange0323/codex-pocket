import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CodexProjects } from '../lib/projects.mjs';

test('desktop project listing follows pages and exposes only local roots', async () => {
  const root = path.resolve('test-project');
  const calls = [];
  const backend = { connected: true, async request(method, params) {
    calls.push({ method, params });
    return params.cursor ? { data: [{ id: 'two', name: 'Second', roots: [{ path: root + '-2' }] }], nextCursor: null }
      : { data: [{ id: 'one', name: 'First', roots: [{ path: root }, { path: 'relative' }], privateField: 'CANARY' }], nextCursor: 'page-2' };
  } };
  const records = await new CodexProjects(backend).list();
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], { id: 'one', name: 'First', rootPaths: [root] });
  assert.equal(calls[1].params.cursor, 'page-2');
  assert.ok(calls.every(call => call.method === 'project/list'));
  assert.doesNotMatch(JSON.stringify(records), /CANARY/);
});

test('project pagination loops and unavailable backend do not silently claim success', async () => {
  await assert.rejects(new CodexProjects({ connected: false }).list(), /暂未连接/);
  const backend = { connected: true, async request() { return { data: [], nextCursor: 'same' }; } };
  await assert.rejects(new CodexProjects(backend).list(), /分页异常/);
});

test('new workspace registration uses a stable idempotency key and checks returned path', async () => {
  const root = path.resolve('new-workspace');
  const calls = [];
  const backend = { connected: true, async request(method, params) {
    calls.push({ method, params });
    return { project: { id: 'desktop-id', roots: [{ path: root }] } };
  } };
  const client = new CodexProjects(backend);
  const input = { name: '新工作区', path: root, requestId: 'request-1' };
  assert.deepEqual(await client.register(input), { projectId: 'desktop-id' });
  await client.register(input);
  assert.equal(calls[0].params.idempotencyKey, calls[1].params.idempotencyKey);
  assert.deepEqual(calls[0], { method: 'project/create', params: { idempotencyKey: 'codex-pocket:request-1', name: input.name, roots: [{ path: root }] } });
  backend.request = async () => ({ project: { id: 'bad', roots: [{ path: root + '-different' }] } });
  await assert.rejects(client.register(input), /尚未确认/);
});
