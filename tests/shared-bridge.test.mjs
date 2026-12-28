import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { AppServer, readBridgeUrl } from '../lib/appserver.mjs';
import { buildBackendLaunch, ensureEndpointPublished, startEndpointHeartbeat } from '../bridge/desktop-bridge.mjs';
import { createGateway } from '../lib/gateway.mjs';
import { CodexHistory } from '../lib/history.mjs';

async function freePort() {
  const srv = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => srv.on('listening', r));
  const port = srv.address().port;
  await new Promise(r => srv.close(r));
  return port;
}

test('readBridgeUrl ignores stale or non-loopback bridge records', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pocket-bridge-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: 'ws://evil.example.com/ws', pid: process.pid }));
  assert.equal(readBridgeUrl(dir), null);
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: 'ws://127.0.0.1:5555', pid: 99999999 }));
  assert.equal(readBridgeUrl(dir), null);
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: 'ws://127.0.0.1:5555', pid: process.pid }));
  assert.equal(readBridgeUrl(dir), 'ws://127.0.0.1:5555');
});

test('bridge endpoint heartbeat repairs a missing record without overriding another live bridge', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pocket-bridge-heartbeat-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const record = { url: 'ws://127.0.0.1:45678', port: 45678, pid: process.pid, bridgePid: process.pid, startedAt: new Date().toISOString() };
  assert.equal(ensureEndpointPublished(dir, record), true);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'bridge-endpoint.json'), 'utf8')).url, record.url);

  await rm(path.join(dir, 'bridge-endpoint.json'), { force: true });
  const stop = startEndpointHeartbeat(dir, record, 20);
  try {
    for (let i = 0; i < 50 && !existsSync(path.join(dir, 'bridge-endpoint.json')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(existsSync(path.join(dir, 'bridge-endpoint.json')), true);
    assert.equal(await readFile(path.join(dir, 'bridge-url.txt'), 'utf8'), record.url + '\n');

    const other = { ...record, url: 'ws://127.0.0.1:45679', port: 45679 };
    await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify(other));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(JSON.parse(await readFile(path.join(dir, 'bridge-endpoint.json'), 'utf8')).url, other.url);
  } finally {
    stop();
  }
});

test('bridge script and native launcher pass through non-app-server CLI arguments verbatim', async t => {
  const script = path.resolve('bridge/desktop-bridge.mjs');
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--version'], {
      env: { ...process.env, POCKET_BRIDGE_REAL_CLI: process.execPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', d => stdout += d.toString());
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout }));
  });
  assert.equal(out.code, 0);
  assert.equal(out.stdout.trim(), process.version);

  const exe = path.resolve('bridge/bin/codex-pocket-launcher.exe');
  if (existsSync(exe)) {
    const outExe = await new Promise((resolve, reject) => {
      const child = spawn(exe, ['app-server', '--print-startup-config', '--startup-client-info', '{"name":"desktop","title":"Desktop","version":"1.2"}'], {
        env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => stdout += d.toString());
      child.stderr.on('data', d => stderr += d.toString());
      child.on('error', reject);
      child.on('exit', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(outExe.code, 0, outExe.stderr);
    assert.ok(outExe.stdout.trim().startsWith('{') || outExe.stdout.trim().startsWith('[') || outExe.stdout.trim().length > 0);
  }
});

test('AppServer connects to shared bridge WebSocket and falls back cleanly when bridge stops', async t => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.on('listening', r));
  const port = wss.address().port;
  const dir = await mkdtemp(path.join(tmpdir(), 'pocket-appserver-ws-'));
  let clientSocket = null;
  wss.on('connection', socket => {
    clientSocket = socket;
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'initialize') socket.send(JSON.stringify({ id: msg.id, result: {} }));
      else if (msg.method === 'ping-test') socket.send(JSON.stringify({ id: msg.id, result: { ok: true } }));
    });
  });
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: `ws://127.0.0.1:${port}`, pid: process.pid }));

  const backend = new AppServer({ cwd: dir, bridgeStateDir: dir, preferBridge: true, startupTimeoutMs: 5000 });
  t.after(async () => {
    await backend.close();
    await new Promise(r => wss.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  await backend.start();
  assert.equal(backend.mode, 'shared');
  assert.equal(backend.shared, true);
  assert.deepEqual(await backend.request('ping-test'), { ok: true });

  // Bridge closes -> status reports disconnected, then reconnects to same URL automatically when it returns
  const closed = new Promise(resolve => backend.once('status', s => { if (!s.connected) resolve(s); }));
  clientSocket.close();
  const status = await closed;
  assert.equal(status.connected, false);
});

test('AppServer keeps a healthy shared connection when the endpoint file disappears', async t => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.on('listening', r));
  const port = wss.address().port;
  const dir = await mkdtemp(path.join(tmpdir(), 'pocket-appserver-missing-endpoint-'));
  let connections = 0;
  wss.on('connection', socket => {
    connections++;
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'initialize') socket.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: `ws://127.0.0.1:${port}`, pid: process.pid }));
  const backend = new AppServer({ cwd: dir, bridgeStateDir: dir, preferBridge: true, startupTimeoutMs: 5000 });
  t.after(async () => {
    await backend.close();
    await new Promise(r => wss.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  await backend.start();
  assert.equal(backend.shared, true);
  await rm(path.join(dir, 'bridge-endpoint.json'), { force: true });
  await backend._tickBridgeMonitor();
  assert.equal(backend.shared, true);
  assert.equal(connections, 1);
  assert.equal(backend.mode, 'shared');
});

class SharedFakeBackend extends EventEmitter {
  connected = true;
  lastError = '';
  shared = true;
  mode = 'shared';
  calls = [];
  answers = [];
  errors = [];
  threads = new Map();
  sequence = 0;
  steerError = null;
  steerHook = null;
  constructor() {
    super();
    const t = {
      id: 'desktop-shared-1', title: 'Desktop Shared', model: 'model-desktop', reasoningEffort: 'high',
      cwd: process.cwd(), status: { type: 'idle' }, archived: false, source: 'vscode',
      turns: [{ id: 'turn-0', status: 'completed', items: [{ id: 'u0', type: 'userMessage', content: [{ type: 'text', text: 'hello from desktop' }] }] }],
    };
    this.threads.set(t.id, t);
  }
  async request(method, params = {}) {
    this.calls.push({ method, params });
    if (method === 'thread/resume') {
      const t = this.threads.get(params.threadId);
      if (t) return { thread: { ...t, turns: params.excludeTurns ? [] : t.turns } };
      throw new Error('not found');
    }
    if (method === 'thread/read') {
      const t = this.threads.get(params.threadId);
      return { thread: { ...t, turns: params.includeTurns ? t.turns : undefined } };
    }
    if (method === 'thread/settings/update') {
      const t = this.threads.get(params.threadId);
      if (params.model) t.model = params.model;
      if (params.effort) t.reasoningEffort = params.effort;
      this.emit('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings: { model: t.model, effort: t.reasoningEffort, serviceTier: 'default' } } });
      return {};
    }
    if (method === 'model/list') return { data: [
      { id: 'model-desktop', model: 'model-desktop', displayName: 'Desktop Model', supportedReasoningEfforts: ['high'] },
      { id: 'model-pocket', model: 'model-pocket', displayName: 'Pocket Model', supportedReasoningEfforts: ['high', 'ultra'] },
    ] };
    if (method === 'thread/turns/list') return { data: [], nextCursor: null };
    if (method === 'thread/unsubscribe') { this.calls.push({ method: 'unsubscribe-called' }); return { status: 'unsubscribed' }; }
    if (method === 'turn/start') {
      const turn = { id: `turn-p-${++this.sequence}`, status: 'inProgress', items: [] };
      this.threads.get(params.threadId).turns.push(turn);
      return { turn };
    }
    if (method === 'turn/steer') {
      if (this.steerError) throw new Error(this.steerError);
      if (this.steerHook) await this.steerHook(params);
      return { turnId: params.expectedTurnId };
    }
    if (method === 'thread/compact/start') return {};
    return {};
  }
  respond(id, result) { this.answers.push({ id, result }); }
  respondError(id, message) { this.errors.push({ id, message }); }
}

async function makeSharedGateway(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'pocket-shared-gw-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const backend = new SharedFakeBackend();
  await writeFile(path.join(dataDir, 'threads.json'), JSON.stringify([]));
  const history = new CodexHistory({ backend, dataDir });
  await writeFile(path.join(dataDir, 'history.json'), JSON.stringify({
    entries: [{
      id: 'desktop-shared-1', title: 'Desktop Shared', workspaceId: 'default', cwd: process.cwd(),
      updatedAt: Date.now(), source: 'desktop', archived: false, model: 'model-desktop',
    }],
    workspaces: [{ id: 'default', name: 'Default', path: process.cwd() }],
    lastSyncedAt: Date.now(),
  }));
  const gateway = createGateway({
    root, dataDir, history, backend, password: 'shared-test-password',
    config: { host: '127.0.0.1', port: 0, sandbox: 'read-only', workspaces: [{ id: 'default', name: 'Default', path: process.cwd() }] },
  });
  t.after(async () => { await gateway.close(); await rm(root, { recursive: true, force: true }); });
  const port = await gateway.listen();
  const origin = `http://127.0.0.1:${port}`;
  const loginRes = await fetch(origin + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ password: 'shared-test-password' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie, Origin: origin } });
  await new Promise(r => ws.on('open', r));
  let seq = 0;
  const pending = new Map();
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, m => m.error ? reject(Object.assign(new Error(m.error.message), m.error)) : resolve(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  await rpc('bootstrap');
  t.after(() => ws.close());
  return { rpc, backend, ws, root, dataDir, gateway };
}

test('shared mode resumes desktop threads without handoff, never forks, never unsubscribes on release', async t => {
  const { rpc, backend } = await makeSharedGateway(t);
  const open = await rpc('thread/open', { threadId: 'desktop-shared-1' });
  assert.equal(open.needsHandoff, false);
  assert.equal(open.meta.webHoldsThread, true);
  assert.ok(backend.calls.some(c => c.method === 'thread/resume' && c.params.threadId === 'desktop-shared-1'));
  assert.equal(backend.calls.some(c => c.method === 'thread/fork'), false);

  const cont = await rpc('thread/continue', { threadId: 'desktop-shared-1', mode: 'resume' });
  assert.equal(cont.thread.id, 'desktop-shared-1');
  assert.equal(backend.calls.some(c => c.method === 'thread/fork'), false);

  await rpc('thread/release', { threadId: 'desktop-shared-1' });
  assert.equal(backend.calls.some(c => c.method === 'thread/unsubscribe' || c.method === 'unsubscribe-called'), false);

  const handoff = await rpc('ownership/handoff', { selectedThreadIds: ['desktop-shared-1'], mode: 'restart', confirmDesktopRestart: true });
  assert.equal(handoff.restartedDesktop, false);
  assert.deepEqual(handoff.selectedThreadIds, ['desktop-shared-1']);
});

test('shared mode keeps model in sync, steers running turns from other clients, and never denies other clients approvals', async t => {
  const { rpc, backend, ws } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });

  // Simulate Desktop starting a turn (not started by Pocket)
  backend.threads.get('desktop-shared-1').turns.push({ id: 'turn-desktop-run', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: 'desktop-shared-1', turn: { id: 'turn-desktop-run', status: 'inProgress', items: [] } } });

  // Pocket sends while Desktop turn is active -> steer, not concurrent turn/start
  const sent = await rpc('turn/send', { threadId: 'desktop-shared-1', text: '插一句话', clientMessageId: 'm-shared-1' });
  assert.equal(sent.steered, true);
  assert.equal(backend.calls.some(c => c.method === 'turn/start'), false);
  assert.ok(backend.calls.some(c => c.method === 'turn/steer' && c.params.expectedTurnId === 'turn-desktop-run'));

  // Approval from Desktop turn must NOT be answered or rejected by Pocket
  backend.emit('request', { id: 'req-desktop-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'desktop-shared-1', turnId: 'turn-desktop-run' } });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(backend.answers.length, 0);
  assert.equal(backend.errors.length, 0);

  // Complete desktop turn, then Pocket starts its own turn -> approvals for it ARE handled
  backend.threads.get('desktop-shared-1').turns.at(-1).status = 'completed';
  backend.emit('notification', { method: 'turn/completed', params: { threadId: 'desktop-shared-1', turn: { id: 'turn-desktop-run', status: 'completed', items: [] } } });
  await new Promise(r => setTimeout(r, 50));
  await rpc('turn/send', { threadId: 'desktop-shared-1', text: '现在轮到我了', clientMessageId: 'm-shared-2', model: 'model-pocket' });
  assert.ok(backend.calls.some(c => c.method === 'turn/start' && c.params.model === 'model-pocket'));

  const cards = [];
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.method === 'codex/request') cards.push(m.params);
  });
  backend.emit('request', { id: 'req-pocket-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'desktop-shared-1', turnId: 'turn-p-1' } });
  await new Promise(r => setTimeout(r, 100));
  assert.equal(cards.length, 1);
  await rpc('request/respond', { requestId: cards[0].id, result: { decision: 'accept' } });
  assert.equal(backend.answers.length, 1);
  assert.equal(backend.answers[0].id, 'req-pocket-1');
});

test('buildBackendLaunch restores native Desktop plugin launch args and runtime env skipped in override mode', async t => {
  const fakeRuntime = await mkdtemp(path.join(tmpdir(), 'pocket-fake-node-repl-'));
  t.after(() => rm(fakeRuntime, { recursive: true, force: true }));
  await writeFile(path.join(fakeRuntime, 'node_repl.exe'), 'fake');
  const baseEnv = {
    ...process.env,
    USERPROFILE: 'C:\\Users\\Test',
    LOCALAPPDATA: path.join(tmpdir(), 'nonexistent-local-appdata'),
    CODEX_MCP_NODE_PATH: path.join(fakeRuntime, 'node.exe'),
  };
  const input = ['app-server', '--analytics-default-enabled', '-c', 'features.prefer_mxc=true'];
  const out = buildBackendLaunch(input, baseEnv);
  assert.ok(out.args.includes('-c') && out.args.includes('features.prefer_mxc=true'));
  assert.ok(out.args.includes('--analytics-default-enabled'));
  assert.equal(out.args.includes('--stdio'), false);
  const i = out.args.indexOf('--plugin-mcp-launch-cwd');
  assert.ok(i > out.args.indexOf('app-server'));
  assert.equal(out.args[i + 1], 'unified-computer-use@openai-bundled');
  assert.equal(out.args[i + 2], 'cua_repl');
  assert.ok(out.args.includes('node_repl') && out.args.includes('artifact_session'));
  assert.equal(out.env.CODEX_CLI_PATH, undefined);
  assert.equal(out.env.CODEX_APP_RUNTIME_CLI_PATH, out.env.POCKET_BRIDGE_REAL_CLI || out.env.CODEX_APP_RUNTIME_CLI_PATH);
  // Calling twice with already-augmented args must not duplicate launch-cwd entries.
  const again = buildBackendLaunch(out.args, baseEnv);
  assert.equal(again.args.filter(a => a === '--mcp-launch-cwd').length, out.args.filter(a => a === '--mcp-launch-cwd').length);
});

test('shared mode opens unmaterialized zero-turn thread and sends first message directly via turn/start', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pocket-unmat-gw-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const backend = new SharedFakeBackend();
  const freshId = '01a30000-0000-7000-8000-000000000099';
  backend.threads.set(freshId, {
    id: freshId, title: 'Fresh empty', model: 'model-desktop', reasoningEffort: 'high',
    cwd: process.cwd(), status: { type: 'idle' }, archived: false, turns: [],
  });
  const baseRequest = backend.request.bind(backend);
  backend.request = async (method, params = {}) => {
    if (params.threadId === freshId && (method === 'thread/resume' || method === 'thread/read' || method === 'thread/turns/list')) {
      throw Object.assign(new Error('no rollout found for thread id ' + freshId), { code: -32600 });
    }
    if (method === 'turn/start' && params.threadId === freshId) {
      backend.calls.push({ method, params });
      return { turn: { id: 'turn-first-shared', status: 'inProgress', items: [] } };
    }
    return baseRequest(method, params);
  };
  await writeFile(path.join(dataDir, 'threads.json'), '[]');
  await writeFile(path.join(dataDir, 'history.json'), JSON.stringify({
    entries: [{ id: freshId, title: 'Fresh empty', workspaceId: 'default', cwd: process.cwd(), updatedAt: Date.now(), source: 'desktop', archived: false }],
    workspaces: [{ id: 'default', name: 'Default', path: process.cwd() }],
    lastSyncedAt: Date.now(),
  }));
  const history = new CodexHistory({ backend, dataDir });
  await history.load();
  const gateway = createGateway({
    root, dataDir, history, backend, password: 'unmat-test-password',
    config: { host: '127.0.0.1', port: 0, sandbox: 'danger-full-access', workspaces: [{ id: 'default', name: 'Default', path: process.cwd() }] },
  });
  t.after(async () => { await gateway.close(); await rm(root, { recursive: true, force: true }); });
  const port = await gateway.listen();
  const origin = `http://127.0.0.1:${port}`;
  const loginRes = await fetch(origin + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ password: 'unmat-test-password' }),
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Cookie: cookie, Origin: origin } });
  await new Promise(r => ws.on('open', r));
  t.after(() => ws.close());
  let seq = 0;
  const pending = new Map();
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, m => m.error ? reject(Object.assign(new Error(m.error.message), m.error)) : resolve(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
  await rpc('bootstrap');
  const open = await rpc('thread/open', { threadId: freshId });
  assert.equal(open.needsHandoff, false);
  assert.deepEqual(open.thread.turns, []);
  const sent = await rpc('turn/send', { threadId: freshId, text: '第一句直接发', clientMessageId: 'unmat-1', model: 'model-pocket' });
  assert.equal(sent.turn.id, 'turn-first-shared');
  assert.equal(backend.calls.some(c => c.method === 'thread/fork'), false);
});

test('bridge monitor normalizes trailing slash in ws url and does not reconnect unnecessarily', async t => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => wss.on('listening', r));
  const port = wss.address().port;
  const dir = await mkdtemp(path.join(tmpdir(), 'pocket-url-norm-'));
  let connections = 0;
  wss.on('connection', socket => {
    connections++;
    socket.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === 'initialize') socket.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });
  // Endpoint file stores without trailing slash; ws.url internally adds trailing slash
  await writeFile(path.join(dir, 'bridge-endpoint.json'), JSON.stringify({ url: `ws://127.0.0.1:${port}`, pid: process.pid }));
  const backend = new AppServer({ cwd: dir, bridgeStateDir: dir, preferBridge: true, startupTimeoutMs: 5000 });
  t.after(async () => {
    await backend.close();
    await new Promise(r => wss.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  await backend.start();
  assert.equal(connections, 1);
  await backend._tickBridgeMonitor();
  await backend._tickBridgeMonitor();
  assert.equal(connections, 1, 'must not reconnect when ws.url only differs by trailing slash');
  assert.equal(backend.shared, true);
});

test('shared mode steer with stale active turn falls back to normal turn/start instead of failing', async t => {
  const { rpc, backend } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });
  backend.threads.get('desktop-shared-1').turns.push({ id: 'turn-stale', status: 'completed', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: 'desktop-shared-1', turn: { id: 'turn-stale', status: 'inProgress', items: [] } } });
  // Mark turn-stale completed on backend without turn/completed notification
  backend.threads.get('desktop-shared-1').turns.find(x => x.id === 'turn-stale').status = 'completed';

  const res = await rpc('turn/steer', {
    threadId: 'desktop-shared-1', text: '继续下一条', expectedTurnId: 'turn-stale', clientMessageId: 'stale-steer-1', model: 'model-pocket',
  });
  assert.equal(res.turn?.id, 'turn-p-1');
  assert.equal(res.steered, undefined);
  assert.ok(backend.calls.some(c => c.method === 'turn/start' && c.params.threadId === 'desktop-shared-1'));
  assert.equal(backend.calls.some(c => c.method === 'turn/steer'), false);
});

test('shared mode stale steer race releases the send lock and falls back to turn/start', async t => {
  const { rpc, backend } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });
  const thread = backend.threads.get('desktop-shared-1');
  thread.turns.push({ id: 'turn-race', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-race', status: 'inProgress', items: [] } } });
  backend.steerError = 'no active turn to steer';

  const res = await rpc('turn/steer', {
    threadId: thread.id,
    text: '掉线后继续发送',
    expectedTurnId: 'turn-race',
    clientMessageId: 'stale-steer-race',
  });
  assert.equal(res.steered, false);
  assert.equal(res.turn?.id, 'turn-p-1');
  assert.ok(backend.calls.some(call => call.method === 'turn/start' && call.params.threadId === thread.id));
});

test('shared mode accepts model changes while a turn is running', async t => {
  const { rpc, backend } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });
  const thread = backend.threads.get('desktop-shared-1');
  thread.turns.push({ id: 'turn-model-live', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-model-live', status: 'inProgress', items: [] } } });

  const values = await rpc('thread/preferences', { threadId: thread.id, model: 'model-pocket', effort: 'ultra', fast: false });
  assert.deepEqual(values, { model: 'model-pocket', effort: 'ultra', fast: false });
  assert.equal(thread.model, 'model-pocket');
  assert.equal(thread.reasoningEffort, 'ultra');
});

test('accepted Pocket steering survives a page refresh until delivered and reports undelivered steers', async t => {
  const { rpc, backend, dataDir } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });
  const thread = backend.threads.get('desktop-shared-1');
  thread.turns.push({ id: 'turn-live-1', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-live-1', status: 'inProgress', items: [] } } });

  const first = await rpc('turn/steer', {
    threadId: thread.id,
    expectedTurnId: 'turn-live-1',
    text: '刷新后仍应看到的引导',
    clientMessageId: 'steer-refresh-1',
  });
  assert.equal(first.pendingSteer.status, 'accepted');
  const reopened = await rpc('thread/open', { threadId: thread.id });
  assert.deepEqual(reopened.pendingSteers.map((item) => ({
    id: item.id, expectedTurnId: item.expectedTurnId, text: item.text, status: item.status,
  })), [{
    id: 'steer-refresh-1',
    expectedTurnId: 'turn-live-1',
    text: '刷新后仍应看到的引导',
    status: 'accepted',
  }]);
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'pending-steers.json'), 'utf8'));
  assert.ok(persisted.some((item) => item.id === 'steer-refresh-1'));

  const delivered = { id: 'u-steer-1', type: 'userMessage', content: [{ type: 'text', text: '刷新后仍应看到的引导' }] };
  backend.emit('notification', { method: 'item/completed', params: { threadId: thread.id, turnId: 'turn-live-1', item: delivered } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const afterDelivery = await rpc('thread/open', { threadId: thread.id });
  assert.deepEqual(afterDelivery.pendingSteers, []);

  thread.turns.push({ id: 'turn-live-2', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-live-2', status: 'inProgress', items: [] } } });
  await rpc('turn/steer', {
    threadId: thread.id,
    expectedTurnId: 'turn-live-2',
    text: '没有进入回合的引导',
    clientMessageId: 'steer-missing-2',
  });
  thread.turns.at(-1).status = 'completed';
  backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'turn-live-2', status: 'completed', items: [] } } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const completed = await rpc('thread/open', { threadId: thread.id });
  assert.equal(completed.pendingSteers.find((item) => item.id === 'steer-missing-2')?.status, 'notDelivered');
});

test('a steer userMessage arriving before the RPC response is not re-added as pending', async t => {
  const { rpc, backend } = await makeSharedGateway(t);
  await rpc('thread/open', { threadId: 'desktop-shared-1' });
  const thread = backend.threads.get('desktop-shared-1');
  thread.turns.push({ id: 'turn-early-item', status: 'inProgress', items: [] });
  backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'turn-early-item', status: 'inProgress', items: [] } } });
  backend.steerHook = async (params) => {
    backend.emit('notification', {
      method: 'item/completed',
      params: {
        threadId: params.threadId,
        turnId: params.expectedTurnId,
        item: { id: 'u-early-steer', type: 'userMessage', content: [{ type: 'text', text: '比 RPC 先到的引导' }] },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await rpc('turn/steer', {
    threadId: thread.id,
    expectedTurnId: 'turn-early-item',
    text: '比 RPC 先到的引导',
    clientMessageId: 'steer-early-item',
  });
  const opened = await rpc('thread/open', { threadId: thread.id });
  assert.deepEqual(opened.pendingSteers, []);
});
