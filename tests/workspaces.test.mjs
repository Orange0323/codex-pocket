import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkspaceStore } from '../lib/workspaces.mjs';

async function fixture(t, config = {}, callbacks = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-pocket-workspaces-'));
  const codexHome = path.join(root, 'desktop-state');
  const dataDir = path.join(root, '.data');
  const first = path.join(root, 'existing-a');
  const second = path.join(root, 'existing-b');
  await Promise.all([mkdir(codexHome), mkdir(first), mkdir(second)]);
  const stateFile = path.join(codexHome, '.codex-global-state.json');
  const desktop = {
    'local-projects': { a: { name: 'Existing A', rootPaths: [first] }, b: { name: 'Existing B', rootPaths: [second] } },
    'project-order': ['b', 'a'],
    'electron-saved-workspace-roots': [first],
    'electron-workspace-root-labels': { [first]: 'Old A label' },
    secret: 'PRIVATE_DESKTOP_CANARY',
  };
  await writeFile(stateFile, JSON.stringify(desktop));
  const options = { root, dataDir, codexHome, config: { workspaces: [{ id: 'default', name: 'Configured A', path: first }], ...config }, ...callbacks };
  const store = new WorkspaceStore(options);
  t.after(async () => {
    const target = path.resolve(root);
    assert.equal(path.dirname(target), path.resolve(tmpdir()));
    assert.ok(path.basename(target).startsWith('codex-pocket-workspaces-'));
    await rm(target, { recursive: true, force: true });
  });
  return { root, codexHome, dataDir, first, second, stateFile, desktop, store, options };
}

test('sync merges registered roots, preserves configured identity and emits no desktop secrets', async t => {
  const f = await fixture(t);
  const before = await readFile(f.stateFile, 'utf8');
  const result = await f.store.snapshot();
  assert.equal(result.workspaces.length, 2);
  assert.deepEqual(result.workspaces[0], { id: 'default', name: 'Configured A', path: await realpath(f.first), source: 'configured', available: true });
  assert.equal(result.workspaces[1].source, 'codex');
  assert.equal(result.workspaces[1].name, 'Existing B');
  assert.match(result.workspaces[1].id, /^ws-[a-f0-9]{24}$/);
  assert.equal(result.workspaceManagement.canSync, true);
  assert.equal(result.workspaceManagement.canCreate, true);
  assert.equal(typeof result.workspaceManagement.lastSyncedAt, 'number');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DESKTOP_CANARY/);
  assert.equal(await readFile(f.stateFile, 'utf8'), before);
  const persisted = await readFile(path.join(f.dataDir, 'workspaces.json'), 'utf8');
  assert.doesNotMatch(persisted, /PRIVATE_DESKTOP_CANARY/);
});

test('manual and periodic sync keep path IDs stable while discovering new roots and names', async t => {
  const f = await fixture(t);
  const initial = await f.store.snapshot();
  const id = initial.workspaces.find(w => w.name === 'Existing B').id;
  f.desktop['local-projects'].b.name = 'Renamed B';
  const extra = path.join(f.root, 'extra');
  await mkdir(extra);
  f.desktop['electron-saved-workspace-roots'].push(extra);
  f.desktop['electron-workspace-root-labels'][extra] = 'Extra project';
  await writeFile(f.stateFile, JSON.stringify(f.desktop));
  assert.equal((await f.store.snapshot()).workspaces.find(w => w.id === id).name, 'Existing B');
  const refreshed = await f.store.snapshot({ sync: true });
  assert.equal(refreshed.workspaces.find(w => w.id === id).name, 'Renamed B');
  assert.ok(refreshed.workspaces.some(w => w.name === 'Extra project'));
  f.desktop['local-projects'].b.name = 'Periodic B';
  await writeFile(f.stateFile, JSON.stringify(f.desktop));
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 31_000;
    assert.equal((await f.store.snapshot()).workspaces.find(w => w.id === id).name, 'Periodic B');
  } finally { Date.now = originalNow; }
});

test('missing registered directories remain unavailable and resolve never recreates them', async t => {
  const f = await fixture(t);
  const missing = path.join(f.root, 'deleted-project');
  f.desktop['local-projects'].deleted = { name: 'Deleted', rootPaths: [missing] };
  await writeFile(f.stateFile, JSON.stringify(f.desktop));
  const result = await f.store.snapshot();
  const record = result.workspaces.find(w => w.name === 'Deleted');
  assert.equal(record.available, false);
  await assert.rejects(f.store.resolve(record.id), { code: 'WORKSPACE_UNAVAILABLE' });
  await assert.rejects(stat(missing), { code: 'ENOENT' });
  await assert.rejects(f.store.resolve('arbitrary-path'), { code: 'WORKSPACE_NOT_FOUND' });
  assert.equal((await f.store.resolve('default')).path, await realpath(f.first));
});

test('failed desktop sync preserves cache across process restarts and recovers later', async t => {
  const f = await fixture(t);
  const initial = await f.store.snapshot();
  await writeFile(f.stateFile, '{invalid-json');
  const failed = await f.store.snapshot({ sync: true });
  assert.deepEqual(failed.workspaces, initial.workspaces);
  assert.equal(failed.workspaceManagement.lastSyncedAt, initial.workspaceManagement.lastSyncedAt);
  assert.match(failed.workspaceManagement.syncError, /保留/);
  const restart = new WorkspaceStore(f.options);
  assert.deepEqual((await restart.snapshot()).workspaces, initial.workspaces);
  await writeFile(f.stateFile, JSON.stringify(f.desktop));
  assert.equal((await restart.snapshot({ sync: true })).workspaceManagement.syncError, undefined);
});

test('desktopSource takes precedence and falls back to the local registry with an explicit warning', async t => {
  let calls = 0;
  let apiPath;
  let rejectApi = false;
  const f = await fixture(t, {}, { desktopSource: async () => { calls++; if (rejectApi) throw new Error('PRIVATE_CALLBACK_CANARY'); return [{ id: 'api-project', name: 'API project', rootPaths: [apiPath] }]; } });
  apiPath = f.second;
  const first = await f.store.snapshot();
  assert.equal(first.workspaces.find(w => w.source === 'codex').name, 'API project');
  assert.equal(calls, 1);
  rejectApi = true;
  const fallback = await f.store.snapshot({ sync: true });
  assert.equal(fallback.workspaces.find(w => w.source === 'codex').name, 'Existing B');
  assert.match(fallback.workspaceManagement.syncError, /桌面已保存/);
  assert.doesNotMatch(JSON.stringify(fallback), /PRIVATE_CALLBACK_CANARY/);
});

test('creation validates Windows names and never treats names as paths', async t => {
  const f = await fixture(t, { syncCodexWorkspaces: false });
  const invalid = ['', '.', '..', '../escape', '..\\escape', '/absolute', 'C:\\outside', '\\\\server\\share', 'a:b', 'a/b', 'a\\b', 'a?b', 'a*b', 'bad\u0000name', ' tail', 'tail ', 'tail.', 'CON', 'con.txt', 'CON .txt', 'PRN', 'AUX', 'NUL', 'COM1.log', 'LPT9', 'COM¹', 'x'.repeat(81)];
  for (let i = 0; i < invalid.length; i++) await assert.rejects(f.store.create({ name: invalid[i], requestId: `invalid-${i}` }), { code: 'WORKSPACE_NAME_INVALID' }, invalid[i]);
  await assert.rejects(f.store.create({ name: 'valid', requestId: '../bad' }), { code: 'WORKSPACE_REQUEST_INVALID' });
  await assert.rejects(stat(path.join(f.root, 'workspaces')), { code: 'ENOENT' });
});

test('remote creation is concurrent-safe, idempotent and durable without modifying desktop state', async t => {
  const f = await fixture(t);
  const before = await readFile(f.stateFile, 'utf8');
  const [a, b] = await Promise.all([f.store.create({ name: '远程 项目', requestId: 'same-request' }), f.store.create({ name: '远程 项目', requestId: 'same-request' })]);
  assert.equal(a.workspace.id, b.workspace.id);
  assert.equal(a.workspace.source, 'remote');
  assert.equal(a.workspace.available, true);
  assert.equal(path.dirname(a.workspace.path), await realpath(path.join(f.root, 'workspaces')));
  const restart = new WorkspaceStore(f.options);
  assert.equal((await restart.create({ name: '远程 项目', requestId: 'same-request' })).workspace.id, a.workspace.id);
  assert.equal((await restart.snapshot()).workspaces.filter(w => w.source === 'remote').length, 1);
  await assert.rejects(restart.create({ name: 'Changed', requestId: 'same-request' }), { code: 'WORKSPACE_REQUEST_CONFLICT' });
  await assert.rejects(restart.create({ name: '远程 项目', requestId: 'other-request' }), { code: 'WORKSPACE_EXISTS' });
  assert.equal(await readFile(f.stateFile, 'utf8'), before);
});

test('create rejects an existing ordinary directory or junction rather than adopting it', async t => {
  const f = await fixture(t, { syncCodexWorkspaces: false });
  const creationRoot = path.join(f.root, 'workspaces');
  await mkdir(creationRoot);
  await mkdir(path.join(creationRoot, 'existing'));
  await symlink(f.first, path.join(creationRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.store.create({ name: 'existing', requestId: 'existing-id' }), { code: 'WORKSPACE_EXISTS' });
  await assert.rejects(f.store.create({ name: 'linked', requestId: 'linked-id' }), { code: 'WORKSPACE_EXISTS' });
  assert.equal((await f.store.snapshot()).workspaces.filter(w => w.source === 'remote').length, 0);
});

test('creation root realpath is pinned and a changed junction is refused across restarts', async t => {
  const f = await fixture(t, { syncCodexWorkspaces: false });
  const pointer = path.join(f.root, 'creation-pointer');
  await symlink(f.first, pointer, process.platform === 'win32' ? 'junction' : 'dir');
  const options = { ...f.options, config: { ...f.options.config, workspaceCreationRoot: pointer } };
  const store = new WorkspaceStore(options);
  await store.create({ name: 'first-project', requestId: 'initial-root' });
  await unlink(pointer);
  await symlink(f.second, pointer, process.platform === 'win32' ? 'junction' : 'dir');
  const restarted = new WorkspaceStore(options);
  assert.equal((await restarted.snapshot()).workspaceManagement.canCreate, false);
  await assert.rejects(restarted.create({ name: 'must-not-exist', requestId: 'changed-root' }), { code: 'WORKSPACE_ROOT_UNAVAILABLE' });
  await assert.rejects(stat(path.join(f.second, 'must-not-exist')), { code: 'ENOENT' });
});

test('registration failure retains the directory and retries only registration with the same request ID', async t => {
  let registrationCalls = 0;
  let registeredProject;
  let stateFile;
  const f = await fixture(t, {}, {
    desktopSource: async () => registeredProject ? [registeredProject] : [],
    registerWorkspace: async ({ name, path: directory, requestId }) => {
      registrationCalls++;
      assert.ok((await stat(directory)).isDirectory());
      const persisted = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.ok(persisted.requests.some(r => r.requestId === requestId));
      if (registrationCalls === 1) throw new Error('PRIVATE_REGISTRATION_CANARY');
      registeredProject = { id: 'desktop-created', name, rootPaths: [directory] };
      return { projectId: registeredProject.id };
    },
  });
  stateFile = path.join(f.dataDir, 'workspaces.json');
  const first = await f.store.create({ name: 'Register later', requestId: 'registration-retry' });
  assert.match(first.registrationError, /目录已创建/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_REGISTRATION_CANARY/);
  await writeFile(path.join(first.workspace.path, 'preserve.txt'), 'keep this file');
  const second = await f.store.create({ name: 'Register later', requestId: 'registration-retry' });
  assert.equal(second.registrationError, undefined);
  assert.equal(second.workspace.id, first.workspace.id);
  assert.equal(second.workspace.source, 'remote');
  assert.equal(await readFile(path.join(second.workspace.path, 'preserve.txt'), 'utf8'), 'keep this file');
  const restart = new WorkspaceStore(f.options);
  await restart.create({ name: 'Register later', requestId: 'registration-retry' });
  assert.equal(registrationCalls, 2);
  assert.equal((await restart.snapshot()).workspaces.filter(w => w.path === first.workspace.path).length, 1);
});

test('deleted remote folders are not recreated by an idempotent retry', async t => {
  const f = await fixture(t, { syncCodexWorkspaces: false });
  const created = await f.store.create({ name: 'Moved project', requestId: 'moved-project' });
  const moved = path.join(f.root, 'moved-away');
  assert.equal(path.dirname(created.workspace.path), await realpath(path.join(f.root, 'workspaces')));
  assert.equal(path.dirname(moved), f.root);
  await rename(created.workspace.path, moved);
  const retry = await f.store.create({ name: 'Moved project', requestId: 'moved-project' });
  assert.equal(retry.workspace.available, false);
  await assert.rejects(stat(created.workspace.path), { code: 'ENOENT' });
  await assert.rejects(f.store.resolve(retry.workspace.id), { code: 'WORKSPACE_UNAVAILABLE' });
});

test('local settings can disable desktop synchronization and remote creation', async t => {
  let calls = 0;
  const f = await fixture(t, { syncCodexWorkspaces: false, allowWorkspaceCreation: false }, { desktopSource: async () => { calls++; return []; } });
  const result = await f.store.snapshot({ sync: true });
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaceManagement.canSync, false);
  assert.equal(result.workspaceManagement.canCreate, false);
  assert.equal(calls, 0);
  await assert.rejects(f.store.create({ name: 'disabled', requestId: 'disabled' }), { code: 'WORKSPACE_CREATE_DISABLED' });
});
