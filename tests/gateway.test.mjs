import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createGateway } from '../lib/gateway.mjs';
import { CodexHistory } from '../lib/history.mjs';

class FakeBackend extends EventEmitter {
  connected = true;
  lastError = '';
  calls = [];
  answers = [];
  errors = [];
  threads = new Map();
  sequence = 0;
  turnHook = null;
  resumeHook = null;
  threadStartHook = null;
  startHook = null;
  closeHook = null;
  rateLimits = {};
  goals = new Map();
  skills = [];
  skillCwd = null;
  skillErrors = [];
  sections = [];
  sectionSequence = 0;
  sectionUnsupported = false;
  compactHook = null;
  lifecycle = [];
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'skills/list') return { data: [{ cwd: this.skillCwd ?? params.cwds?.[0], errors: this.skillErrors, skills: this.skills }] };
    if (method === 'thread/compact/start') return this.compactHook ? await this.compactHook(params) : {};
    if (method === 'thread/goal/get') return { goal: this.goals.get(params.threadId) || null };
    if (method === 'thread/goal/set') {
      const goal = { status: 'active', tokensUsed: 0, timeUsedSeconds: 0, ...this.goals.get(params.threadId), ...params };
      this.goals.set(params.threadId, goal); return { goal };
    }
    if (method === 'thread/goal/clear') return { cleared: this.goals.delete(params.threadId) };
    if (method === 'thread/list') return { data: [...this.threads.values()].filter(t => Boolean(t.archived) === params.archived).map(t => ({ ...t, turns: [] })), nextCursor: null };
    if (method === 'threadSection/list') {
      if (this.sectionUnsupported) throw new Error(`Unexpected fake method: ${method}`);
      return { data: this.sections.map(section => ({ ...section })), nextCursor: null };
    }
    if (method === 'threadSection/create') {
      if (this.sectionUnsupported) throw new Error(`Unexpected fake method: ${method}`);
      const section = { id: `section-${++this.sectionSequence}`, name: params.name, appearance: null };
      this.sections.push(section);
      return { section };
    }
    if (method === 'threadSection/update') {
      if (this.sectionUnsupported) throw new Error(`Unexpected fake method: ${method}`);
      const section = this.sections.find(item => item.id === params.sectionId);
      if (section && params.name) section.name = params.name;
      return { section };
    }
    if (method === 'threadSection/delete') {
      if (this.sectionUnsupported) throw new Error(`Unexpected fake method: ${method}`);
      this.sections = this.sections.filter(item => item.id !== params.sectionId);
      for (const thread of this.threads.values()) if (thread.section?.id === params.sectionId) thread.section = null;
      return {};
    }
    if (method === 'thread/section/move') {
      if (this.sectionUnsupported) throw new Error(`Unexpected fake method: ${method}`);
      const thread = this.threads.get(params.threadId);
      const section = params.sectionId ? this.sections.find(item => item.id === params.sectionId) || null : null;
      if (thread) thread.section = section;
      this.emit('notification', { method: 'thread/section/changed', params: { threadId: params.threadId, sectionId: params.sectionId || null } });
      return {};
    }
    if (method === 'thread/turns/list') {
      const all = [...this.threads.get(params.threadId).turns].reverse(), start = Number(params.cursor || 0), end = start + params.limit;
      return { data: all.slice(start, end), nextCursor: end < all.length ? String(end) : null };
    }
    if (method === 'thread/items/list') {
      const turn = this.threads.get(params.threadId).turns.find(t => t.id === params.turnId);
      return { data: turn.items.map(item => ({ item })), nextCursor: null };
    }
    if (method === 'thread/fork') {
      const thread = structuredClone(this.threads.get(params.threadId));
      thread.id = 'fork-' + ++this.sequence; thread.archived = false; this.threads.set(thread.id, thread);
      return { thread };
    }
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (method === 'thread/settings/update') {
      const thread = this.threads.get(params.threadId);
      if (!thread) throw new Error(`Thread not found: ${params.threadId}`);
      if (params.model) thread.model = params.model;
      if (params.effort) thread.reasoningEffort = params.effort;
      this.emit('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings: { model: thread.model, effort: thread.reasoningEffort || null, serviceTier: 'default' } } });
      return {};
    }
    if (method === 'thread/name/set') {
      const thread = this.threads.get(params.threadId);
      if (thread) thread.name = params.name;
      return {};
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      const thread = this.threads.get(params.threadId);
      thread.archived = method === 'thread/archive';
      return {};
    }
    if (method === 'model/list') return { data: [
      { id: 'test-model', model: 'test-model', displayName: 'Test model', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] },
      { id: 'new-model', model: 'new-model', displayName: 'New model', serviceTiers: [{ id: 'priority', description: 'Fast' }], supportedReasoningEfforts: ['medium', 'xhigh', 'max', 'ultra'].map(reasoningEffort => ({ reasoningEffort, description: '' })) },
    ] };
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'plus', email: 'PRIVATE_ACCOUNT_CANARY', accessToken: 'PRIVATE_TOKEN_CANARY' } };
    if (method === 'account/rateLimits/read') return this.rateLimits;
    if (method === 'thread/start') {
      if (this.threadStartHook) return await this.threadStartHook(params);
      const thread = { id: `thread-${++this.sequence}`, turns: [], cwd: params.cwd };
      this.threads.set(thread.id, thread);
      return { thread };
    }
    if (method === 'thread/resume' && this.resumeHook) return await this.resumeHook(params);
    if (method === 'thread/read' || method === 'thread/resume') return { thread: this.threads.get(params.threadId) };
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    if (method === 'turn/start') return this.turnHook ? await this.turnHook(params) : { turn: { id: `turn-${++this.sequence}`, status: 'inProgress', items: [] } };
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    if (method === 'turn/interrupt') return {};
    throw new Error(`Unexpected fake method: ${method}`);
  }
  respond(id, result) { this.answers.push({ id, result }); }
  respondError(id, message, code = -32601) { this.errors.push({ id, message, code }); }
  async close() {
    this.lifecycle.push('close');
    if (this.closeHook) await this.closeHook();
    this.connected = false;
    this.emit('status', { connected: false, error: '' });
  }
  async start() {
    this.lifecycle.push('start');
    if (this.startHook) await this.startHook();
    this.connected = true;
    this.emit('status', { connected: true, error: '' });
  }
}

class FakeClash {
  current = 'node-a';
  selections = [];
  selectHook = null;
  async status() { return { enabled: true, available: true, mode: 'rule', group: 'CODEX-Pocket', current: this.current, nodes: [{ name: 'node-a', type: 'Trojan' }, { name: 'node-b', type: 'Shadowsocks' }] }; }
  async select(...args) {
    this.selections.push(args);
    if (this.selectHook) await this.selectHook(args[0]);
    if (!['node-a', 'node-b'].includes(args[0])) throw Object.assign(new Error('Unknown dedicated node'), { code: 'CLASH_NODE_INVALID' });
    this.current = args[0];
    return await this.status();
  }
}

class FakeWorkspaceStore {
  root = path.join(tmpdir(), 'codex-pocket-fake-workspaces');
  workspaces = [{ id: 'desktop-project', name: 'Desktop workspace', path: path.join(this.root, 'desktop-project'), available: true, source: 'desktop' }];
  snapshots = [];
  resolutions = [];
  creations = [];
  resolveHook = null;
  lastSyncedAt = null;
  async snapshot(options = {}) {
    this.snapshots.push(options);
    if (options.sync) this.lastSyncedAt = '2026-11-09T00:00:00.000Z';
    return structuredClone({ workspaces: this.workspaces, workspaceManagement: { canCreate: true, creationRoot: this.root, lastSyncedAt: this.lastSyncedAt } });
  }
  async resolve(id) {
    this.resolutions.push(id);
    if (this.resolveHook) return await this.resolveHook(id);
    const workspace = this.workspaces.find(item => item.id === id);
    if (!workspace?.available) throw Object.assign(new Error('工作区目录不可用'), { code: 'WORKSPACE_UNAVAILABLE' });
    return structuredClone(workspace);
  }
  async create(params) {
    this.creations.push(params);
    const workspace = { id: `created-${this.creations.length}`, name: params.name, path: path.join(this.root, `created-${this.creations.length}`), available: true, source: 'pocket' };
    this.workspaces.push(workspace);
    return { workspace: structuredClone(workspace), ...await this.snapshot() };
  }
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fakeHandoffRunner(calls) {
  return ({ manifestPath, requestDir }) => {
    const wait = (async () => {
      calls.push(JSON.parse(await readFile(manifestPath, 'utf8')));
      await writeFile(path.join(requestDir, 'desktop-stopped.flag'), '{}');
      for (let attempt = 0; attempt < 300; attempt++) {
        if (existsSync(path.join(requestDir, 'pocket-ready.flag')) || existsSync(path.join(requestDir, 'abort.flag'))) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await writeFile(path.join(requestDir, 'desktop-started.flag'), '{}');
      if (existsSync(path.join(requestDir, 'abort.flag'))) throw new Error('fixture handoff aborted');
      return { code: 0 };
    })();
    return { wait: () => wait };
  };
}

class Client {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.waiters = new Map();
    this.notifications = new EventEmitter();
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (Object.hasOwn(message, 'id')) {
        const pending = this.waiters.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.waiters.delete(message.id);
        if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
        else pending.resolve(message.result);
      } else this.notifications.emit(message.method, message.params);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const { reject, timer } of this.waiters.values()) {
        clearTimeout(timer);
        reject(new Error('Socket closed'));
      }
      this.waiters.clear();
    });
  }
  rpc(method, params = {}, timeoutMs = 2500) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error(`Test RPC timeout: ${method}`)); }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  event(method) { return once(this.notifications, method).then(([data]) => data); }
}

class FakeChatGptBridge {
  constructor() {
    this.threads = new Map();
    this.projects = [];
    this.running = new Map();
    this.generating = new Set();
    this.calls = [];
    this.cdp = { close: () => {} };
    this.sandboxFiles = new Map();
  }
  async listThreads() {
    this.calls.push(['listThreads']);
    return [...this.threads.values()].map((x) => ({ ...x.meta })).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async getModels() {
    return [
      { id: 'auto', model: 'auto', displayName: 'Auto（自动选择）', isDefault: true, supportedReasoningEfforts: [] },
      { id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', isDefault: false, supportedReasoningEfforts: [] },
    ];
  }
  async listProjects() {
    this.calls.push(['listProjects']);
    return this.projects.map((project) => ({ ...project }));
  }
  async getThread(id) {
    this.calls.push(['getThread', id]);
    if (!this.threads.has(id)) throw new Error('ChatGPT thread missing');
    const t = this.threads.get(id);
    return { thread: { id, turns: structuredClone(t.turns || []) }, meta: { ...t.meta } };
  }
  isRunning(id) { return this.running.has(id); }
  async isThreadGenerating(id) { return this.generating.has(id); }
  getRunningTurn(id) { return this.running.get(id) || null; }
  async renameThread(id, title) {
    this.calls.push(['renameThread', id, title]);
    const item = this.threads.get(id); item.meta.title = title; item.meta.updatedAt = Date.now(); return item.meta;
  }
  async setArchived(id, archived) {
    this.calls.push(['setArchived', id, archived]);
    const item = this.threads.get(id); item.meta.archived = archived; item.meta.updatedAt = Date.now(); return item.meta;
  }
  async stop(id) { this.calls.push(['stop', id]); this.running.delete(id); }
  async resolveSandboxFile(conversationId, messageId, sandboxPath) {
    this.calls.push(['resolveSandboxFile', conversationId, messageId, sandboxPath]);
    const file = this.sandboxFiles.get(`${conversationId}|${messageId}|${sandboxPath}`);
    if (!file) throw Object.assign(new Error('ChatGPT 中已找不到这个附件。'), { status: 404, code: 'CHATGPT_SANDBOX_NOT_FOUND' });
    return { name: file.name, mime: file.mime, size: file.bytes.length, bytes: Buffer.from(file.bytes) };
  }
  startTurn(params) {
    this.onEvent = params.onEvent;
    this.calls.push(['startTurn', {
      threadId: params.threadId,
      text: params.text,
      displayText: params.displayText,
      model: params.model,
      effort: params.effort,
      powerIndex: params.powerIndex,
      projectRoute: params.projectRoute,
    }]);
    const realId = params.threadId || 'cg-real-' + Math.random().toString(36).slice(2, 10);
    const turnId = 'cg-turn-' + Math.random().toString(36).slice(2, 8);
    const previousMeta = this.threads.get(realId)?.meta || {};
    const meta = {
      ...previousMeta,
      id: realId,
      title: (params.displayText || params.text).slice(0, 48),
      kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: Date.now(),
      ...(params.projectRoute ? { projectRoute: params.projectRoute } : {}),
    };
    const userItems = [{ id: 'u-' + turnId, type: 'userMessage', content: [{ type: 'text', text: params.displayText || params.text }] }];
    this.threads.set(realId, { meta, turns: [{ id: 'turn-' + turnId, status: 'inProgress', items: [...structuredClone(userItems), { id: 'agent-' + turnId, type: 'agentMessage', text: 'CHAT_REPLY_OK' }] }] });
    const ready = Promise.resolve({ conversationId: realId, turnId, meta, items: structuredClone(userItems) });
    const self = this;
    const run = {
      turnId,
      readyPromise: ready,
      promise: (async () => {
        await ready;
        params.onEvent('chat/thread/started', { threadId: realId, turnId, meta, items: structuredClone(userItems) });
        params.onEvent('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'agent-' + turnId, delta: 'CHAT_REPLY_OK' });
        params.onEvent('turn/completed', { threadId: realId, turn: { id: turnId, status: 'completed', items: [...structuredClone(userItems), { id: 'agent-' + turnId, type: 'agentMessage', text: 'CHAT_REPLY_OK' }] } });
        self.running.delete(realId);
      })(),
    };
    this.running.set(realId, { id: turnId, status: 'inProgress', items: structuredClone(userItems) });
    run.promise.then(() => { self.running.delete(realId); });
    return run;
  }
  emit(method, params) { this.onEvent?.(method, params); }
}

async function fixture(t, { clash = null, workspaceStore = null, historyEnabled = false, defaultModel, defaultEffort, handoffRunner = null, chatgptBridge = null, preloadChatQueue = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-pocket-gateway-'));
  await mkdir(path.join(root, 'public'));
  await mkdir(path.join(root, '.data'));
  await mkdir(path.join(root, 'workspace'));
  for (const file of ['index.html', 'app.js', 'styles.css']) await writeFile(path.join(root, 'public', file), file === 'index.html' ? '<html>Codex Pocket</html>' : '');
  await writeFile(path.join(root, '.data', 'private.json'), 'PRIVATE_FILE_CANARY');
  await writeFile(path.join(root, 'config.json'), 'PRIVATE_CONFIG_CANARY');
  if (preloadChatQueue) {
    await writeFile(path.join(root, '.data', 'chatgpt-queue.json'), JSON.stringify(preloadChatQueue), { mode: 0o600 });
  }
  const backend = new FakeBackend();
  const config = { host: '127.0.0.1', port: 0, publicOrigin: '', sandbox: 'read-only', ...(defaultModel ? { defaultModel } : {}), ...(defaultEffort ? { defaultEffort } : {}), workspaces: [{ id: 'default', name: 'Test workspace', path: path.join(root, 'workspace') }] };
  let history = null;
  if (historyEnabled) {
    backend.threads.set('desktop-1', { id: 'desktop-1', name: 'Desktop task', source: 'vscode', cwd: config.workspaces[0].path, updatedAt: 1000, historyMode: 'paginated', status: { type: 'notLoaded' }, turns: Array.from({ length: 7 }, (_, i) => ({ id: 'old-' + i, status: 'completed', items: [{ id: 'message-' + i, type: 'agentMessage', text: 'historical ' + i }] })) });
    history = new CodexHistory({ backend, dataDir: path.join(root, '.data') });
  }
  const cgFake = chatgptBridge || new FakeChatGptBridge();
  const gateway = createGateway({ root, config, backend, clash, workspaceStore, history, handoffRunner, generatedImagesRoot: path.join(root, 'generated_images'), password: 'correct-test-password', chatgptBridge: cgFake });
  const port = await gateway.listen();
  const origin = `http://127.0.0.1:${port}`;
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.socket.terminate();
    await gateway.close();
    const target = path.resolve(root);
    assert.equal(path.dirname(target), path.resolve(tmpdir()));
    assert.ok(path.basename(target).startsWith('codex-pocket-gateway-'));
    await rm(target, { recursive: true, force: true });
  });
  async function login(password = 'correct-test-password', selectedOrigin = origin) {
    return await fetch(`${origin}/api/login`, { method: 'POST', headers: { Origin: selectedOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  }
  async function connect(cookie, selectedOrigin = origin) {
    if (!cookie) {
      const response = await login();
      cookie = response.headers.get('set-cookie').split(';')[0];
    }
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: selectedOrigin, Cookie: cookie } });
    await once(socket, 'open');
    const client = new Client(socket);
    clients.push(client);
    return client;
  }
  async function rejectedSocket(headers) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    socket.on('error', () => {});
    return await new Promise((resolve, reject) => {
      socket.once('open', () => { socket.terminate(); reject(new Error('Unauthorized WebSocket opened')); });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        const status = response.statusCode;
        socket.terminate();
        resolve(status);
      });
    });
  }
  return { root, backend, config, gateway, origin, login, connect, rejectedSocket, history, cgFake };
}

test('password login creates HttpOnly session; wrong password and foreign origins fail', async t => {
  const f = await fixture(t);
  assert.equal((await f.login('incorrect')).status, 401);
  assert.equal((await f.login('correct-test-password', 'https://evil.example')).status, 403);
  const response = await f.login();
  assert.equal(response.status, 200);
  const setCookie = response.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  assert.deepEqual(await (await fetch(`${f.origin}/api/session`, { headers: { Cookie: cookie } })).json(), { authenticated: true });
  assert.deepEqual(await (await fetch(`${f.origin}/api/session`)).json(), { authenticated: false });
  assert.ok(!JSON.stringify(await response.json()).includes('correct-test-password'));
});

test('login rate limiting uses the validated Cloudflare visitor address behind a local tunnel', async t => {
  const f = await fixture(t);
  const loginFrom = (address, password = 'wrong-password') => new Promise((resolve, reject) => {
    const req = request(`${f.origin}/api/login`, {
      method: 'POST',
      headers: {
        Origin: f.origin,
        'Content-Type': 'application/json',
        ...(address ? { 'CF-Connecting-IP': address } : {}),
      },
    }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.end(JSON.stringify({ password }));
  });
  for (let i = 0; i < 8; i++) assert.equal(await loginFrom('203.0.113.10'), 401);
  assert.equal(await loginFrom('203.0.113.10'), 429);
  assert.equal(await loginFrom('203.0.113.11'), 401);
  assert.equal(await loginFrom('203.0.113.11', 'correct-test-password'), 200);
});

test('WebSocket rejects missing authentication and a malicious or missing Origin', async t => {
  const f = await fixture(t);
  const cookie = (await f.login()).headers.get('set-cookie').split(';')[0];
  assert.equal(await f.rejectedSocket({ Origin: f.origin }), 403);
  assert.equal(await f.rejectedSocket({ Origin: 'https://evil.example', Cookie: cookie }), 403);
  assert.equal(await f.rejectedSocket({ Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' }), 403);
});

test('same-origin login works when privacy controls omit browser provenance', async t => {
  const f = await fixture(t);
  f.config.publicOrigin = 'https://pocket.example.test';
  const login = headers => new Promise((resolve, reject) => {
    const req = request(`${f.origin}/api/login`, {
      method: 'POST', headers: { Host: 'pocket.example.test', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json', ...headers },
    }, response => {
      response.resume();
      resolve(response);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ password: 'correct-test-password' }));
  });
  const marker = { 'X-Pocket-Request': '1' };
  for (const headers of [{ 'Sec-Fetch-Site': 'same-origin' }, marker]) {
    for (const origin of [{}, { Origin: 'null' }]) {
      const response = await login({ ...origin, ...headers });
      assert.equal(response.statusCode, 200);
      assert.ok(response.headers['set-cookie'][0].includes('; Secure'));
    }
  }
  assert.equal((await login({})).statusCode, 403);
  assert.equal((await login({ Origin: 'null' })).statusCode, 403);
  assert.equal((await login({ ...marker, Origin: 'null', 'Sec-Fetch-Site': 'same-site' })).statusCode, 403);
  assert.equal((await login({ ...marker, 'Sec-Fetch-Site': 'cross-site' })).statusCode, 403);
  assert.equal((await login({ Origin: f.origin, 'Sec-Fetch-Site': 'same-origin' })).statusCode, 403);
  assert.equal((await login({ ...marker, Origin: 'https://evil.example' })).statusCode, 403);

  const preflight = await fetch(`${f.origin}/api/login`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, x-pocket-request' },
  });
  assert.equal(preflight.status, 404);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
});

test('public HTTP requests redirect to HTTPS before serving login or setting cookies', async t => {
  const f = await fixture(t);
  f.config.publicOrigin = 'https://pocket.example.test';
  const publicRequest = (method, path, protocol) => new Promise((resolve, reject) => {
    const req = request(f.origin, {
      method, path, headers: { Host: 'pocket.example.test', 'X-Forwarded-Proto': protocol },
    }, response => {
      response.resume();
      resolve(response);
    });
    req.on('error', reject);
    req.end();
  });
  const redirect = await publicRequest('GET', '/?retry=1', 'http');
  assert.equal(redirect.statusCode, 308);
  assert.equal(redirect.headers.location, 'https://pocket.example.test/?retry=1');
  assert.equal((await publicRequest('GET', '/api/login/challenge', 'http')).headers['set-cookie'], undefined);
  assert.equal((await publicRequest('POST', '/api/login', 'http')).statusCode, 403);
  assert.equal((await publicRequest('GET', '/health', 'https')).statusCode, 200);
  assert.equal((await fetch(`${f.origin}/health`)).status, 200);
});

test('login proof is bound to the requesting browser and works with conflicting source headers', async t => {
  const f = await fixture(t);
  const challenge = async () => {
    const response = await fetch(`${f.origin}/api/login/challenge`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    return { cookie: cookie.split(';')[0], proof: (await response.json()).proof };
  };
  const first = await challenge();
  const second = await challenge();
  const login = (proof, cookie, password = 'correct-test-password') => fetch(`${f.origin}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://embedded.example', 'Sec-Fetch-Site': 'cross-site', Cookie: cookie },
    body: JSON.stringify({ password, proof }),
  });
  assert.equal((await login(first.proof, '')).status, 403);
  assert.equal((await login(first.proof, second.cookie)).status, 403);
  assert.equal((await login(first.proof, first.cookie, 'incorrect')).status, 401);
  assert.equal((await login(first.proof, first.cookie)).status, 200);
});

test('static asset allowlist never exposes private data or configuration', async t => {
  const f = await fixture(t);
  const index = await fetch(f.origin);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  await mkdir(path.join(f.root, 'public', 'fonts'));
  await writeFile(path.join(f.root, 'public', 'fonts', 'pocket-sans-sc-v1.woff2'), 'FONT_ASSET');
  await writeFile(path.join(f.root, 'public', 'styles.css'), '.pocket-test{display:block}'.repeat(80));
  const compressedHeaders = await new Promise((resolve, reject) => {
    const req = request(`${f.origin}/styles.css`, { headers: { 'Accept-Encoding': 'br' } }, response => {
      response.resume();
      response.once('end', () => resolve(response.headers));
    });
    req.once('error', reject);
    req.end();
  });
  assert.equal(compressedHeaders['content-encoding'], 'br');
  assert.match(compressedHeaders.vary || '', /Accept-Encoding/i);
  assert.equal(compressedHeaders['cache-control'], 'public, max-age=0, must-revalidate');
  assert.ok(compressedHeaders.etag);
  const cachedStyle = await fetch(`${f.origin}/styles.css`, { headers: { 'If-None-Match': compressedHeaders.etag } });
  assert.equal(cachedStyle.status, 304);
  const font = await fetch(f.origin + '/fonts/pocket-sans-sc-v1.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal(font.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await font.text(), 'FONT_ASSET');
  for (const route of ['/.data/private.json', '/config.json', '/public/../config.json', '/%2e%2e/config.json', '/%2e%2e%2f.data/private.json', '/lib/gateway.mjs']) {
    const response = await fetch(f.origin + route);
    assert.equal(response.status, 404, route);
    assert.doesNotMatch(await response.text(), /PRIVATE_.*CANARY/);
  }
  await writeFile(path.join(f.root, 'public', 'diff.bundle.js'), 'export const ok = 1;');
  await writeFile(path.join(f.root, 'public', 'diff2html.min.css'), '.d2h-wrapper{}');
  assert.equal((await fetch(f.origin + '/diff.bundle.js')).status, 200);
  assert.match((await fetch(f.origin + '/diff2html.min.css')).headers.get('content-type') || '', /text\/css/);
});

test('bootstrap strips account secrets and arbitrary RPCs or unowned threads are rejected', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const bootstrap = await client.rpc('bootstrap');
  assert.deepEqual(bootstrap.account, { loggedIn: true, type: 'chatgpt', plan: 'plus' });
  assert.doesNotMatch(JSON.stringify(bootstrap), /PRIVATE_.*CANARY/);
  for (const method of ['account/read', 'config/write', 'command/exec', 'thread/start']) await assert.rejects(client.rpc(method), { code: 'METHOD_NOT_FOUND' });
  await assert.rejects(client.rpc('thread/open', { threadId: 'someone-elses-thread' }), { code: 'NOT_FOUND' });
  await assert.rejects(client.rpc('turn/send', { threadId: 'someone-elses-thread', text: 'hello', clientMessageId: 'msg1' }), { code: 'NOT_FOUND' });
  await assert.rejects(client.rpc('turn/stop', { threadId: 'someone-elses-thread', turnId: 'turn1' }), { code: 'NOT_FOUND' });
  assert.ok(!f.backend.calls.some(call => ['config/write', 'command/exec', 'thread/start', 'turn/start'].includes(call.method)));
});

test('usage quota returns five-hour and seven-day windows with only display fields', async t => {
  const f = await fixture(t);
  const week = { windowDurationMins: 10080, usedPercent: 51, resetsAt: 1794798059 };
  f.backend.rateLimits = {
    rateLimits: { limitId: 'codex', secondary: { ...week, usedPercent: 10 } },
    rateLimitsByLimitId: {
      short: { primary: { windowDurationMins: 300, usedPercent: 80 } },
      codex: { primary: { windowDurationMins: 300, usedPercent: 90 }, secondary: week },
      separate: { limitName: 'Separate quota', primary: { ...week, usedPercent: 100, resetsAt: null } },
    },
    credits: { id: 'PRIVATE_QUOTA_CANARY' },
  };
  const client = await f.connect();
  const { windows, fetchedAt } = await client.rpc('usage/weekly');
  assert.deepEqual(windows, [
    { label: 'Codex', windowMinutes: 300, remainingPercent: 10, resetsAt: null },
    { label: 'short', windowMinutes: 300, remainingPercent: 20, resetsAt: null },
    { label: 'Codex', windowMinutes: 10080, remainingPercent: 49, resetsAt: week.resetsAt },
    { label: 'Separate quota', windowMinutes: 10080, remainingPercent: 0, resetsAt: null },
  ]);
  assert.ok(Number.isFinite(fetchedAt));
  await assert.rejects(client.rpc('account/rateLimits/read'), { code: 'METHOD_NOT_FOUND' });
});

test('thread/create uses server workspace and policy despite browser overrides', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const created = await client.rpc('thread/create', { workspaceId: 'default', model: 'test-model', cwd: 'C:\\', sandbox: 'danger-full-access', approvalsReviewer: 'auto_review', approvalPolicy: 'never', config: { anything: 'unsafe' } });
  const call = f.backend.calls.find(c => c.method === 'thread/start');
  assert.deepEqual(call.params, { cwd: f.config.workspaces[0].path, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'test-model', serviceName: 'codex-pocket-local' });
  assert.equal((await client.rpc('thread/open', { threadId: created.thread.id })).thread.id, created.thread.id);
  await assert.rejects(client.rpc('thread/create', { workspaceId: 'unknown' }), /工作区不存在/);
});

test('workspace listing, syncing and creation work offline and broadcast to authenticated clients', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  const f = await fixture(t, { workspaceStore });
  f.backend.connected = false;
  const client = await f.connect();
  const observer = await f.connect();
  const listed = await client.rpc('workspace/list');
  assert.deepEqual(listed.workspaces, workspaceStore.workspaces);
  assert.equal(listed.workspaceManagement.canCreate, true);
  assert.deepEqual(workspaceStore.snapshots, [{ sync: false }]);

  const syncEvents = [client.event('workspaces/changed'), observer.event('workspaces/changed')];
  const synced = await client.rpc('workspace/sync');
  assert.deepEqual(await Promise.all(syncEvents), [synced, synced]);
  assert.equal(synced.workspaceManagement.lastSyncedAt, workspaceStore.lastSyncedAt);
  assert.deepEqual(workspaceStore.snapshots.at(-1), { sync: true });

  const createEvents = [client.event('workspaces/changed'), observer.event('workspaces/changed')];
  const created = await client.rpc('workspace/create', { name: 'Remote project', requestId: 'create-offline-1' });
  assert.deepEqual(workspaceStore.creations, [{ name: 'Remote project', requestId: 'create-offline-1' }]);
  assert.equal(created.workspace.name, 'Remote project');
  assert.equal(created.workspaces.length, 2);
  const changed = { workspaces: created.workspaces, workspaceManagement: created.workspaceManagement };
  assert.deepEqual(await Promise.all(createEvents), [changed, changed]);
  const bootstrap = await client.rpc('bootstrap');
  assert.deepEqual(bootstrap.workspaces, created.workspaces);
  assert.deepEqual(bootstrap.workspaceManagement, created.workspaceManagement);
  assert.equal(bootstrap.backend.connected, false);
  assert.deepEqual(f.backend.calls, []);
});

test('workspace creation rejects browser-selected paths and other unexpected fields before touching the store', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  const f = await fixture(t, { workspaceStore });
  const client = await f.connect();
  for (const extra of [{ path: 'C:\\' }, { cwd: 'C:\\' }, { roots: [{ path: 'C:\\' }] }, { sandbox: 'danger-full-access' }]) {
    await assert.rejects(client.rpc('workspace/create', { name: 'Remote project', requestId: 'rejected-create', ...extra }), { code: 'INVALID_REQUEST' });
  }
  assert.deepEqual(workspaceStore.creations, []);
  assert.deepEqual(f.backend.calls, []);
  const disabled = await fixture(t);
  await assert.rejects((await disabled.connect()).rpc('workspace/create', { name: 'No store' }), { code: 'WORKSPACE_CREATE_DISABLED' });
});

test('new conversations resolve synchronized workspace paths and preserve read-only and human approval policies', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  const f = await fixture(t, { workspaceStore });
  const client = await f.connect();
  const selected = workspaceStore.workspaces[0];
  assert.notEqual(selected.path, f.config.workspaces[0].path);
  const { thread, meta } = await client.rpc('thread/create', {
    workspaceId: selected.id, model: 'test-model', cwd: 'C:\\', path: 'C:\\',
    sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'auto_review',
  });
  const call = f.backend.calls.find(item => item.method === 'thread/start');
  assert.deepEqual(call.params, { cwd: selected.path, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'test-model', serviceName: 'codex-pocket-local' });
  assert.ok(workspaceStore.resolutions.length > 0);
  assert.ok(workspaceStore.resolutions.every(id => id === selected.id));
  assert.equal(meta.workspaceId, selected.id);
  assert.equal(thread.cwd, selected.path);
});

test('legacy history workspace ids resolve to the current synchronized workspace id', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  workspaceStore.workspaces = [
    { id: 'ws-a6b1747c6190c66b68314326', name: 'Brain', path: path.join(workspaceStore.root, 'Brain'), available: true, source: 'desktop' },
  ];
  const f = await fixture(t, { workspaceStore });
  const client = await f.connect();
  const { meta, thread } = await client.rpc('thread/create', { workspaceId: 'history-a6b1747c6190c66b68314326' });
  const call = f.backend.calls.find(item => item.method === 'thread/start');
  assert.equal(call.params.cwd, workspaceStore.workspaces[0].path);
  assert.equal(meta.workspaceId, workspaceStore.workspaces[0].id);
  assert.equal(thread.cwd, workspaceStore.workspaces[0].path);
});

test('unavailable synchronized workspaces prevent starting a conversation', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  workspaceStore.workspaces[0].available = false;
  const f = await fixture(t, { workspaceStore });
  const client = await f.connect();
  assert.equal((await client.rpc('workspace/list')).workspaces[0].available, false);
  await assert.rejects(client.rpc('thread/create', { workspaceId: workspaceStore.workspaces[0].id }), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.ok(!f.backend.calls.some(call => call.method === 'thread/start'));
  assert.deepEqual((await client.rpc('bootstrap')).threads, []);
});

test('node switching stays locked while a synchronized workspace is resolving for a new conversation', async t => {
  const workspaceStore = new FakeWorkspaceStore();
  const clash = new FakeClash();
  const f = await fixture(t, { clash, workspaceStore });
  const client = await f.connect();
  const entered = deferred();
  const release = deferred();
  workspaceStore.resolveHook = async () => { entered.resolve(); await release.promise; return workspaceStore.workspaces[0]; };
  const creating = client.rpc('thread/create', { workspaceId: workspaceStore.workspaces[0].id });
  await entered.promise;
  try {
    await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  } finally {
    release.resolve();
    await creating;
  }
  assert.deepEqual(clash.selections, []);
  assert.deepEqual(f.backend.lifecycle, []);
  assert.equal((await client.rpc('clash/select', { name: 'node-b' })).current, 'node-b');
});

test('concurrent duplicate message IDs result in one turn and reject another active turn', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  f.backend.turnHook = async () => { await new Promise(resolve => setTimeout(resolve, 40)); return { turn: { id: 'turn-1', status: 'inProgress' } }; };
  const params = { threadId: thread.id, text: 'hello', clientMessageId: 'same-message', cwd: 'C:\\', sandboxPolicy: { type: 'dangerFullAccess' } };
  const [a, b] = await Promise.all([client.rpc('turn/send', params), client.rpc('turn/send', params)]);
  assert.deepEqual(a, b);
  const starts = f.backend.calls.filter(c => c.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].params, { threadId: thread.id, input: [{ type: 'text', text: 'hello', text_elements: [] }], approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false } });
  await assert.rejects(client.rpc('turn/send', { ...params, clientMessageId: 'different-message' }), { code: 'TURN_ACTIVE' });
});

test('steering sends input into the active turn and rejects stale expected turn IDs', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const started = await client.rpc('turn/send', { threadId: thread.id, text: 'first', clientMessageId: 'first-message' });
  const steering = { threadId: thread.id, expectedTurnId: started.turn.id, text: 'change direction', clientMessageId: 'steer-message' };
  const [first, duplicate] = await Promise.all([client.rpc('turn/steer', steering), client.rpc('turn/steer', steering)]);
  assert.deepEqual(first, duplicate);
  const calls = f.backend.calls.filter(call => call.method === 'turn/steer');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { threadId: thread.id, expectedTurnId: started.turn.id, clientUserMessageId: 'steer-message', input: [{ type: 'text', text: 'change direction', text_elements: [] }] });
  await assert.rejects(client.rpc('turn/steer', { ...steering, expectedTurnId: 'stale', clientMessageId: 'stale-steer' }), { code: 'TURN_NOT_ACTIVE' });
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { ...started.turn, status: 'completed' } } });
  await assert.rejects(client.rpc('turn/steer', { ...steering, clientMessageId: 'late-steer' }), { code: 'TURN_NOT_ACTIVE' });
});

test('approval replies only allow one-time decisions and become unusable after answering', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  for (const decision of ['accept', 'decline', 'cancel']) {
    const incoming = client.event('codex/request');
    f.backend.emit('request', { id: `raw-${decision}`, method: decision === 'cancel' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: 'turn1', command: 'test command' } });
    const request = await incoming;
    assert.equal(request.rawId, undefined);
    await assert.rejects(client.rpc('request/respond', { requestId: request.id, result: { decision: 'acceptForSession' } }), /本次允许/);
    await assert.rejects(client.rpc('request/respond', { requestId: request.id, result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['*'] } } } }), /本次允许/);
    await client.rpc('request/respond', { requestId: request.id, result: { decision, unexpected: 'ignored' } });
    assert.deepEqual(f.backend.answers.at(-1), { id: `raw-${decision}`, result: { decision } });
    await assert.rejects(client.rpc('request/respond', { requestId: request.id, result: { decision } }), { code: 'REQUEST_EXPIRED' });
  }
});

test('unsupported backend requests are denied automatically and unowned events are hidden', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const params = { threadId: thread.id };
  const events = [];
  client.notifications.on('codex/event', event => events.push(event));
  f.backend.emit('request', { id: 'p', method: 'item/permissions/requestApproval', params });
  assert.deepEqual(f.backend.answers.at(-1), { id: 'p', result: { permissions: {}, scope: 'turn' } });
  f.backend.emit('request', { id: 'm', method: 'mcpServer/elicitation/request', params });
  assert.deepEqual(f.backend.answers.at(-1), { id: 'm', result: { action: 'decline' } });
  f.backend.emit('request', { id: 'u', method: 'future/unsafeRequest', params });
  assert.equal(f.backend.errors.at(-1).id, 'u');
  f.backend.emit('request', { id: 'foreign', method: 'item/commandExecution/requestApproval', params: { threadId: 'other-thread' } });
  assert.equal(f.backend.errors.at(-1).id, 'foreign');
  f.backend.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'other-thread', delta: 'PRIVATE_THREAD_CANARY' } });
  f.backend.emit('notification', { method: 'account/updated', params: { threadId: thread.id, token: 'PRIVATE_AUTH_CANARY' } });
  assert.equal((await client.rpc('bootstrap')).pendingRequests.length, 0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_.*CANARY/);
});

test('logout invalidates existing sockets and cookie reuse', async t => {
  const f = await fixture(t);
  const cookie = (await f.login()).headers.get('set-cookie').split(';')[0];
  const client = await f.connect(cookie);
  const closed = once(client.socket, 'close');
  const response = await fetch(`${f.origin}/api/logout`, { method: 'POST', headers: { Origin: f.origin, Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.equal((await closed)[0], 4001);
  assert.deepEqual(await (await fetch(`${f.origin}/api/session`, { headers: { Cookie: cookie } })).json(), { authenticated: false });
  assert.equal(await f.rejectedSocket({ Origin: f.origin, Cookie: cookie }), 403);
});

test('fast completion before the turn/start promise resolves does not leave a stale active turn', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  let count = 0;
  f.backend.turnHook = async params => {
    const turn = { id: `fast-${++count}`, status: 'inProgress' };
    f.backend.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn: { ...turn, status: 'completed' } } });
    return { turn };
  };
  await client.rpc('turn/send', { threadId: thread.id, text: 'first', clientMessageId: 'fast-first' });
  await client.rpc('turn/send', { threadId: thread.id, text: 'second', clientMessageId: 'fast-second' });
  assert.equal(count, 2);
});

test('refreshing the browser discovers newly advertised models on a running gateway', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const initial = await client.rpc('bootstrap');
  const newModel = 'freshly-released';
  assert.ok(!initial.models.some(m => m.model === newModel));
  const request = f.backend.request.bind(f.backend);
  f.backend.request = async (method, params) => {
    const result = await request(method, params);
    if (method === 'model/list') result.data.push({ model: newModel, id: newModel, displayName: 'New release' });
    return result;
  };
  const refreshed = await client.rpc('bootstrap');
  assert.ok(refreshed.models.some(m => m.model === newModel));
  await client.rpc('thread/create', { workspaceId: 'default', model: newModel });
  assert.equal(f.backend.calls.findLast(c => c.method === 'thread/start').params.model, newModel);
});

test('configured default model and effort are advertised to the browser', async t => {
  const f = await fixture(t, { defaultModel: 'new-model', defaultEffort: 'ultra' });
  const client = await f.connect();
  const { models } = await client.rpc('bootstrap');
  const selected = models.find(model => model.isDefault);
  assert.equal(selected.model, 'new-model');
  assert.equal(selected.defaultReasoningEffort, 'ultra');
  assert.equal(models.filter(model => model.isDefault).length, 1);
});

test('reasoning effort accepts max and ultra advertised by the chosen model and rejects unsupported values', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const bootstrap = await client.rpc('bootstrap');
  assert.ok(bootstrap.models.find(model => model.model === 'new-model').supportedReasoningEfforts.some(e => e.reasoningEffort === 'ultra'));
  for (const effort of ['max', 'ultra']) {
    const { thread } = await client.rpc('thread/create', { workspaceId: 'default', model: 'new-model' });
    await client.rpc('turn/send', { threadId: thread.id, model: 'new-model', effort, text: 'hello', clientMessageId: effort });
    assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').at(-1).params.effort, effort);
  }
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default', model: 'test-model' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, model: 'test-model', effort: 'ultra', text: 'hello', clientMessageId: 'unsupported-for-model' }), /不支持/);
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, model: 'new-model', effort: 'invented-effort', text: 'hello', clientMessageId: 'not-in-catalog' }), /强度无效/);
});

test('Fast uses the model catalog tier for one turn, and switching it off requests standard speed', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const boot = await client.rpc('bootstrap');
  assert.equal(boot.models.find(model => model.model === 'new-model').fastTier, 'priority');
  assert.equal(boot.models.find(model => model.model === 'test-model').fastTier, null);
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default', model: 'new-model' });
  f.backend.turnHook = async () => ({ turn: { id: 'turn-' + ++f.backend.sequence, status: 'completed' } });
  const turn = { threadId: thread.id, model: 'new-model', text: 'hello', mode: 'default', effort: 'xhigh' };
  await client.rpc('turn/send', { ...turn, clientMessageId: 'fast-on', fast: true });
  await client.rpc('turn/send', { ...turn, clientMessageId: 'fast-off', fast: false, effort: 'max' });
  const sent = f.backend.calls.filter(call => call.method === 'turn/start').map(call => call.params);
  assert.deepEqual(sent.map(p => [p.serviceTierForTurn, p.effort, p.collaborationMode.settings.reasoning_effort]), [['priority', 'xhigh', 'xhigh'], ['default', 'max', 'max']]);
  assert.ok(sent.every(p => !Object.hasOwn(p, 'serviceTier')));
  await assert.rejects(client.rpc('turn/send', { ...turn, model: 'test-model', effort: 'medium', clientMessageId: 'fast-unsupported', fast: true }), { code: 'FAST_UNAVAILABLE' });
  await assert.rejects(client.rpc('turn/send', { ...turn, clientMessageId: 'fast-invalid', fast: 'ultrafast' }), /开关参数无效/);
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 2);
});

test('model, effort and fast preferences stay independent per conversation and survive restart', async t => {
  const f = await fixture(t);
  const originalRequest = f.backend.request.bind(f.backend);
  f.backend.request = async (method, params) => {
    const result = await originalRequest(method, params);
    if (method === 'model/list') result.data.push({
      id: 'third-model', model: 'third-model', displayName: 'Third model',
      supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort, description: '' })),
    });
    return result;
  };
  const client = await f.connect();
  const a = await client.rpc('thread/create', { workspaceId: 'default', model: 'new-model', effort: 'ultra', fast: true });
  const b = await client.rpc('thread/create', { workspaceId: 'default', model: 'third-model', effort: 'low' });
  assert.deepEqual({ model: a.meta.model, effort: a.meta.effort, fast: a.meta.fast }, { model: 'new-model', effort: 'ultra', fast: true });
  assert.deepEqual({ model: b.meta.model, effort: b.meta.effort, fast: b.meta.fast }, { model: 'third-model', effort: 'low', fast: false });
  assert.equal((await client.rpc('thread/open', { threadId: a.thread.id })).meta.model, 'new-model');
  assert.equal((await client.rpc('thread/open', { threadId: b.thread.id })).meta.model, 'third-model');

  assert.deepEqual(
    await client.rpc('thread/preferences', { threadId: a.thread.id, model: 'test-model', effort: 'medium', fast: false }),
    { model: 'test-model', effort: 'medium', fast: false },
  );
  assert.equal((await client.rpc('thread/open', { threadId: b.thread.id })).meta.model, 'third-model');
  assert.equal((await client.rpc('thread/open', { threadId: a.thread.id })).meta.model, 'test-model');
  f.backend.turnHook = async () => ({ turn: { id: 'saved-preferences-turn', status: 'completed', items: [] } });
  await client.rpc('turn/send', { threadId: a.thread.id, text: 'use stored preferences', clientMessageId: 'stored-preferences' });
  const turn = f.backend.calls.findLast(call => call.method === 'turn/start').params;
  assert.equal(turn.model, 'test-model');
  assert.equal(turn.effort, 'medium');
  assert.equal(turn.serviceTierForTurn, 'default');

  const login = await f.login();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  await f.gateway.close(); f.gateway.close = async () => {};
  await f.backend.start();
  const next = createGateway({ root: f.root, config: f.config, backend: f.backend, password: 'correct-test-password' });
  const port = await next.listen(); t.after(() => next.close());
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookie } });
  await once(socket, 'open');
  try {
    const reopened = new Client(socket);
    const savedA = await reopened.rpc('thread/open', { threadId: a.thread.id });
    const savedB = await reopened.rpc('thread/open', { threadId: b.thread.id });
    assert.deepEqual({ model: savedA.meta.model, effort: savedA.meta.effort, fast: savedA.meta.fast }, { model: 'test-model', effort: 'medium', fast: false });
    assert.deepEqual({ model: savedB.meta.model, effort: savedB.meta.effort, fast: savedB.meta.fast }, { model: 'third-model', effort: 'low', fast: false });
  } finally {
    socket.terminate();
  }
});

test('failed resume remains retryable and opening a restored active thread blocks another turn', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  f.backend.emit('status', { connected: false, error: 'temporary disconnect' });
  f.backend.emit('status', { connected: true, error: '' });
  let attempts = 0;
  f.backend.resumeHook = async () => {
    if (++attempts === 1) throw new Error('Transient resume failure');
    return { thread: f.backend.threads.get(thread.id) };
  };
  f.backend.threads.set(thread.id, { ...thread, status: { type: 'active' }, turns: [{ id: 'already-running', status: 'inProgress', items: [] }] });
  await assert.rejects(client.rpc('thread/open', { threadId: thread.id }), /Transient resume failure/);
  const reopened = await client.rpc('thread/open', { threadId: thread.id });
  assert.equal(reopened.thread.status.type, 'active');
  assert.equal(attempts, 2);
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'do not duplicate', clientMessageId: 'after-reopen' }), { code: 'TURN_ACTIVE' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('sending immediately after reconnect rechecks active status after resume', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  f.backend.emit('status', { connected: false, error: 'temporary disconnect' });
  f.backend.emit('status', { connected: true, error: '' });
  // Some app-server versions report live status without including paginated turns.
  f.backend.threads.set(thread.id, { ...thread, status: { type: 'active' }, turns: [] });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'do not duplicate', clientMessageId: 'direct-after-reconnect' }), { code: 'TURN_ACTIVE' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('Clash is disabled without the local client and raw controller methods stay inaccessible', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  assert.deepEqual(await client.rpc('clash/status'), { enabled: false, available: false, mode: null, group: 'CODEX-Pocket', current: null, nodes: [] });
  await assert.rejects(client.rpc('clash/select', { name: 'node-a' }), /不可用/);
  for (const method of ['clash/request', 'clash/configs', 'clash/mode', 'clash/proxies', '/proxies/GLOBAL']) {
    await assert.rejects(client.rpc(method, { method: 'PUT', path: '/configs', mode: 'global' }), { code: 'METHOD_NOT_FOUND' });
  }
});

test('Clash selection accepts only a node name, broadcasts state and restarts only the owned app-server', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  assert.equal((await client.rpc('clash/status')).current, 'node-a');
  const changed = client.event('clash/changed');
  const result = await client.rpc('clash/select', { name: 'node-b', group: 'GLOBAL', endpoint: '/configs', mode: 'global', password: 'IGNORED' });
  assert.equal(result.current, 'node-b');
  assert.deepEqual(await changed, result);
  assert.deepEqual(clash.selections, [['node-b']]);
  assert.deepEqual(f.backend.lifecycle, ['close', 'start']);
  assert.equal((await client.rpc('bootstrap')).backend.connected, true);
  assert.equal((await client.rpc('thread/open', { threadId: thread.id })).thread.id, thread.id);
  assert.equal(f.backend.calls.filter(call => call.method === 'thread/resume').length, 1);
});

test('Clash selection is blocked during an in-flight send and an active turn', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const entered = deferred();
  const release = deferred();
  f.backend.turnHook = async () => { entered.resolve(); await release.promise; return { turn: { id: 'busy-turn', status: 'inProgress' } }; };
  const sending = client.rpc('turn/send', { threadId: thread.id, text: 'working', clientMessageId: 'busy-send' });
  await entered.promise;
  await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  release.resolve();
  await sending;
  await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  assert.equal(clash.selections.length, 0);
  assert.deepEqual(f.backend.lifecycle, []);
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'busy-turn', status: 'completed' } } });
  assert.equal((await client.rpc('clash/select', { name: 'node-b' })).current, 'node-b');
});

test('Clash selection waits for outstanding approvals and a resume operation', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const question = client.event('codex/request');
  f.backend.emit('request', { id: 'pending-approval', method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: 'test-turn' } });
  const approval = await question;
  await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  await client.rpc('request/respond', { requestId: approval.id, result: { decision: 'decline' } });
  f.backend.emit('status', { connected: false, error: '' });
  f.backend.emit('status', { connected: true, error: '' });
  const entered = deferred();
  const release = deferred();
  f.backend.resumeHook = async () => { entered.resolve(); await release.promise; return { thread }; };
  const opening = client.rpc('thread/open', { threadId: thread.id });
  await entered.promise;
  await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  release.resolve();
  await opening;
  assert.equal(clash.selections.length, 0);
  assert.equal((await client.rpc('clash/select', { name: 'node-b' })).current, 'node-b');
});

test('network-changing lock covers concurrent switches, sends and the app-server restart', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const entered = deferred();
  const releaseSelection = deferred();
  const restarting = deferred();
  const releaseRestart = deferred();
  clash.selectHook = async () => { entered.resolve(); await releaseSelection.promise; };
  f.backend.startHook = async () => { restarting.resolve(); await releaseRestart.promise; };
  const switching = client.rpc('clash/select', { name: 'node-b' });
  await entered.promise;
  await assert.rejects(client.rpc('clash/select', { name: 'node-a' }), { code: 'CLASH_BUSY' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'blocked', clientMessageId: 'while-switching' }), { code: 'CLASH_BUSY' });
  await assert.rejects(client.rpc('thread/create', { workspaceId: 'default' }), { code: 'CLASH_BUSY' });
  assert.equal((await client.rpc('clash/status')).available, true);
  releaseSelection.resolve();
  await restarting.promise;
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'still blocked', clientMessageId: 'while-restarting' }), { code: 'CLASH_BUSY' });
  releaseRestart.resolve();
  await switching;
  assert.equal((await client.rpc('bootstrap')).backend.connected, true);
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('failed selection does not restart the backend and restart failure releases the switching lock', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  await assert.rejects(client.rpc('clash/select', { name: 'invalid-node' }), { code: 'CLASH_NODE_INVALID' });
  assert.deepEqual(f.backend.lifecycle, []);
  f.backend.startHook = async () => { throw new Error('Test restart failure'); };
  await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), /restart failure/);
  assert.equal((await client.rpc('clash/status')).current, 'node-b');
  assert.equal((await client.rpc('bootstrap')).backend.connected, false);
  f.backend.startHook = null;
  assert.equal((await client.rpc('clash/select', { name: 'node-a' })).current, 'node-a');
  assert.equal((await client.rpc('bootstrap')).backend.connected, true);
});

test('a thread creation already in progress cannot be interrupted by a node switch', async t => {
  const clash = new FakeClash();
  const f = await fixture(t, { clash });
  const client = await f.connect();
  const entered = deferred();
  const release = deferred();
  f.backend.threadStartHook = async () => { entered.resolve(); await release.promise; return { thread: { id: 'slow-new-thread', turns: [] } }; };
  const creating = client.rpc('thread/create', { workspaceId: 'default' });
  await entered.promise;
  try {
    await assert.rejects(client.rpc('clash/select', { name: 'node-b' }), { code: 'CLASH_TASK_ACTIVE' });
  } finally {
    release.resolve();
    await creating;
  }
  assert.equal(clash.selections.length, 0);
  assert.deepEqual(f.backend.lifecycle, []);
});

test('file transfers require login and same-origin uploads, preserve bytes, and feed validated attachments to turns', async t => {
  const f = await fixture(t);
  const login = await f.login(); const cookie = login.headers.get('set-cookie').split(';')[0];
  const url = f.origin + '/api/files/upload?workspaceId=default&name=' + encodeURIComponent('材料.txt');
  assert.equal((await fetch(url, { method: 'POST', body: 'x' })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { Cookie: cookie, Origin: 'https://evil.example' }, body: 'x' })).status, 403);
  const uploaded = await fetch(url, { method: 'POST', headers: { Cookie: cookie, Origin: f.origin }, body: 'ATTACHMENT_CANARY' });
  assert.equal(uploaded.status, 201); const file = await uploaded.json();
  const downloadUrl = f.origin + '/api/files/download?' + new URLSearchParams({ workspaceId: 'default', path: file.path });
  assert.equal((await fetch(downloadUrl)).status, 401);
  const downloaded = await fetch(downloadUrl, { headers: { Cookie: cookie } });
  assert.match(downloaded.headers.get('content-disposition'), /^attachment;/);
  assert.equal(await downloaded.text(), 'ATTACHMENT_CANARY');
  const client = await f.connect(cookie);
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'test', attachments: ['../config.json'], clientMessageId: 'escape' }));
  assert.equal(f.backend.calls.filter(c => c.method === 'turn/start').length, 0);
  await client.rpc('turn/send', { threadId: thread.id, text: '', attachments: [file.path], mode: 'plan', clientMessageId: 'with-file' });
  const call = f.backend.calls.find(c => c.method === 'turn/start');
  assert.match(call.params.input[0].text, /材料.txt/);
  assert.equal(call.params.collaborationMode.mode, 'plan');
  assert.equal(call.params.collaborationMode.settings.model, 'test-model');
  assert.equal(call.params.collaborationMode.settings.developer_instructions, null);
  const rejected = await fetch(f.origin + '/api/files/download?' + new URLSearchParams({ workspaceId: 'default', path: '../config.json' }), { headers: { Cookie: cookie } });
  assert.equal(rejected.status, 400);
});

test('ChatGPT sandbox attachments require login, stay scoped to a known chat message, and never leak signed URLs', async t => {
  const f = await fixture(t);
  const login = await f.login(); const cookie = login.headers.get('set-cookie').split(';')[0];
  const threadId = 'cg-sandbox-thread';
  const messageId = 'msg-file-1';
  const sandboxPath = '/mnt/data/2612290931_v1_A_request.md';
  f.cgFake.threads.set(threadId, {
    meta: { id: threadId, title: '心脏大模型对话定位', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
    turns: [],
  });
  f.cgFake.sandboxFiles.set(`${threadId}|${messageId}|${sandboxPath}`, {
    name: '2612290931_v1_A_request.md',
    mime: 'text/markdown',
    bytes: Buffer.from('# 任务清单\n\n- 第一项\n', 'utf8'),
  });
  const client = await f.connect(cookie);
  await client.rpc('chatgpt/list');
  const query = new URLSearchParams({ threadId, messageId, sandboxPath });
  const endpoint = f.origin + '/api/chatgpt-file?' + query;

  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

  const preview = await fetch(endpoint, { headers: { Cookie: cookie } });
  assert.equal(preview.status, 200);
  const payload = await preview.json();
  assert.equal(payload.name, '2612290931_v1_A_request.md');
  assert.equal(payload.mime, 'text/markdown');
  assert.equal(Buffer.from(payload.base64, 'base64').toString('utf8'), '# 任务清单\n\n- 第一项\n');
  assert.doesNotMatch(JSON.stringify(payload), /download_url|estuary|accessToken|Bearer/i);

  const chinesePath = '/mnt/data/Heart-VLM-项目与实验介绍-2026-12-28.md';
  f.cgFake.sandboxFiles.set(`${threadId}|${messageId}|${chinesePath}`, {
    name: 'Heart-VLM-项目与实验介绍-2026-12-28.md',
    mime: 'text/plain',
    bytes: Buffer.from('# 项目介绍\n', 'utf8'),
  });
  const chinese = await fetch(f.origin + '/api/chatgpt-file?' + new URLSearchParams({ threadId, messageId, sandboxPath: chinesePath }), { headers: { Cookie: cookie } });
  assert.equal(chinese.status, 200);
  assert.equal((await chinese.json()).name, 'Heart-VLM-项目与实验介绍-2026-12-28.md');

  const download = await fetch(endpoint + '&download=1', { headers: { Cookie: cookie } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await download.text(), '# 任务清单\n\n- 第一项\n');

  const invalidPath = await fetch(f.origin + '/api/chatgpt-file?' + new URLSearchParams({ threadId, messageId, sandboxPath: '/mnt/data/../secret.txt' }), { headers: { Cookie: cookie } });
  assert.equal(invalidPath.status, 400);
  const unknownThread = await fetch(f.origin + '/api/chatgpt-file?' + new URLSearchParams({ threadId: 'missing-thread', messageId, sandboxPath }), { headers: { Cookie: cookie } });
  assert.equal(unknownThread.status, 404);
  const missing = await fetch(f.origin + '/api/chatgpt-file?' + new URLSearchParams({ threadId, messageId, sandboxPath: '/mnt/data/not-there.md' }), { headers: { Cookie: cookie } });
  assert.equal(missing.status, 404);
});

test('file previews require login and same-origin access, return bounded text and guard binary headers', async t => {
  const f = await fixture(t);
  const login = await f.login(); const cookie = login.headers.get('set-cookie').split(';')[0];
  const textPath = 'notes.md';
  const imagePath = 'photo.png';
  const textUrl = f.origin + '/api/files/preview?' + new URLSearchParams({ workspaceId: 'default', path: textPath });
  const imageUrl = f.origin + '/api/files/preview?' + new URLSearchParams({ workspaceId: 'default', path: imagePath });
  await writeFile(path.join(f.config.workspaces[0].path, textPath), '# 预览\n\n小陈总的本地文件。');
  await writeFile(path.join(f.config.workspaces[0].path, imagePath), Buffer.from('89504e470d0a1a0a', 'hex'));
  assert.equal((await fetch(textUrl)).status, 401);
  assert.equal((await fetch(textUrl, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const text = await fetch(textUrl, { headers: { Cookie: cookie } });
  assert.equal(text.status, 200);
  assert.equal(text.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual((await text.json()).text, '# 预览\n\n小陈总的本地文件。');
  const describeUrl = imageUrl + '&describe=1';
  const description = await fetch(describeUrl, { headers: { Cookie: cookie } });
  assert.equal(description.status, 200);
  assert.deepEqual(await description.json(), { kind: 'image/png', name: 'photo.png', size: 8 });
  const image = await fetch(imageUrl, { headers: { Cookie: cookie } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('content-disposition'), 'inline');
  assert.equal(image.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(image.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(image.headers.get('content-security-policy'), /sandbox/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from('89504e470d0a1a0a', 'hex'));
  const pdfPath = 'paper.pdf';
  const pdfUrl = f.origin + '/api/files/preview?' + new URLSearchParams({ workspaceId: 'default', path: pdfPath });
  await writeFile(path.join(f.config.workspaces[0].path, pdfPath), Buffer.from('%PDF-1.7\n'));
  const pdf = await fetch(pdfUrl, { headers: { Cookie: cookie } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.doesNotMatch(pdf.headers.get('content-security-policy'), /sandbox/);
  await pdf.arrayBuffer();
  const escaping = f.origin + '/api/files/preview?' + new URLSearchParams({ workspaceId: 'default', path: '../config.json' });
  assert.equal((await fetch(escaping, { headers: { Cookie: cookie } })).status, 400);
});

test('native image attachments use workspace paths and invalid modes never start a turn', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'workspace', 'image.png'), Buffer.from('fixture'));
  const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'hello', mode: 'unknown', clientMessageId: 'bad-mode' }), /模式/);
  await client.rpc('turn/send', { threadId: thread.id, text: '描述图片', attachments: ['image.png'], mode: 'default', clientMessageId: 'image' });
  const call = f.backend.calls.find(c => c.method === 'turn/start');
  assert.deepEqual(call.params.input[1], { type: 'localImage', path: path.join(f.root, 'workspace', 'image.png') });
});

test('workspace-free chats keep attachments and history scoped to the chat', async t => {
  const f = await fixture(t, { historyEnabled: true });
  const cookie = (await f.login()).headers.get('set-cookie').split(';')[0];
  const client = await f.connect(cookie);
  const { thread, meta } = await client.rpc('thread/create', { kind: 'chat' });
  const other = (await client.rpc('thread/create', { kind: 'chat' })).thread;
  assert.equal(meta.kind, 'chat');
  assert.equal(meta.workspaceId, undefined);
  assert.equal(f.backend.calls.filter(call => call.method === 'thread/start').length, 0);

  const url = (action, threadId, params = {}) => `${f.origin}/api/files/${action}?${new URLSearchParams({ threadId, ...params })}`;
  const headers = { Cookie: cookie, Origin: f.origin };
  assert.equal((await fetch(url('list', thread.id))).status, 401);
  const uploaded = await fetch(url('upload', thread.id, { name: '笔记.txt' }), { method: 'POST', headers, body: 'chat contents' });
  assert.equal(uploaded.status, 201);
  const file = await uploaded.json();
  f.backend.emit('status', { connected: false });
  f.backend.emit('status', { connected: true });
  assert.deepEqual((await client.rpc('thread/open', { threadId: thread.id })).thread.turns, []);
  assert.deepEqual((await fetch(url('list', thread.id), { headers }).then(r => r.json())).entries.map(entry => entry.name), ['笔记.txt']);
  assert.deepEqual((await fetch(url('list', other.id), { headers }).then(r => r.json())).entries, []);
  assert.equal(await fetch(url('download', thread.id, { path: file.path }), { headers }).then(r => r.text()), 'chat contents');
  assert.ok((await fetch(url('download', other.id, { path: file.path }), { headers })).status >= 400);
  assert.ok((await fetch(url('download', thread.id, { path: '../threads.json' }), { headers })).status >= 400);
  await assert.rejects(client.rpc('turn/send', { threadId: other.id, text: 'read', attachments: [file.path], clientMessageId: 'foreign' }));
  await client.rpc('turn/send', { threadId: thread.id, text: 'read', attachments: [file.path], clientMessageId: 'own' });
  const sent = f.backend.calls.filter(call => call.method === 'turn/start');
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.input[0].text, /笔记\.txt/);
  assert.match(sent[0].params.input[0].text, /chat contents/);
  const policy = f.backend.calls.find(call => call.method === 'thread/start').params;
  assert.equal(path.dirname(policy.cwd), path.join(f.root, '.data', 'chat-files'));
  assert.equal(policy.sandbox, 'read-only');
  assert.equal(policy.approvalPolicy, 'never');
  assert.notEqual(sent[0].params.threadId, thread.id);
  const completed = client.event('codex/event');
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: sent[0].params.threadId, turn: { id: 'chat-turn', status: 'completed' } } });
  assert.equal((await completed).params.threadId, thread.id);

  const synced = await client.rpc('history/sync');
  assert.ok(synced.workspaces.every(workspace => !workspace.path.includes('chat-files')));
  assert.equal(synced.threads.find(entry => entry.id === thread.id).kind, 'chat');
  f.backend.emit('status', { connected: false });
  f.backend.emit('status', { connected: true });
  const opened = await client.rpc('thread/open', { threadId: thread.id });
  assert.equal(opened.needsHandoff, false);
  assert.equal(f.backend.calls.find(call => call.method === 'thread/resume').params.cwd, policy.cwd);
});

test('multiple user questions survive reconnect and answers are validated and delivered once', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const incoming = client.event('codex/request');
  f.backend.emit('request', { id: 'raw-question', method: 'item/tool/requestUserInput', params: { threadId: thread.id, turnId: 'turn-q', questions: [
    { id: 'choice', question: 'Which?', options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] },
    { id: 'notes', question: 'Notes?', options: null },
  ] } });
  const request = await incoming;
  const reconnected = await f.connect();
  assert.equal((await reconnected.rpc('bootstrap')).pendingRequests[0].id, request.id);
  assert.equal((await reconnected.rpc('thread/open', { threadId: thread.id })).pendingRequests[0].id, request.id);
  await assert.rejects(reconnected.rpc('request/respond', { requestId: request.id, result: { answers: { choice: { answers: ['A'] } } } }), /所有问题/);
  const answers = { choice: { answers: ['A'] }, notes: { answers: ['custom answer'] } };
  await reconnected.rpc('request/respond', { requestId: request.id, result: { answers } });
  assert.deepEqual(f.backend.answers.at(-1), { id: 'raw-question', result: { answers } });
  await assert.rejects(client.rpc('request/respond', { requestId: request.id, result: { answers } }), { code: 'REQUEST_EXPIRED' });
});

test('desktop history opens read-only and paginates without resuming or accepting arbitrary IDs', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect();
  const boot = await client.rpc('bootstrap');
  assert.equal(boot.threads[0].title, 'Desktop task'); assert.equal(boot.threads[0].source, 'desktop');
  const opened = await client.rpc('thread/open', { threadId: 'desktop-1' });
  assert.equal(opened.needsHandoff, true); assert.equal(opened.thread.turns.length, 5);
  assert.equal(opened.thread.turns[0].id, 'old-2');
  const older = await client.rpc('thread/more', { threadId: 'desktop-1', cursor: opened.nextCursor });
  assert.deepEqual(older.thread.turns.map(t => t.id), ['old-0', 'old-1']);
  assert.equal(f.backend.calls.filter(c => c.method === 'thread/resume').length, 0);
  await assert.rejects(client.rpc('turn/send', { threadId: 'desktop-1', text: 'continue', clientMessageId: 'bypass' }), { code: 'DESKTOP_HANDOFF_REQUIRED' });
  await assert.rejects(client.rpc('thread/open', { threadId: 'not-discovered' }), { code: 'NOT_FOUND' });
  await assert.rejects(client.rpc('thread/more', { threadId: 'not-discovered', cursor: '2' }), { code: 'NOT_FOUND' });
});

test('generated images restore from summary history, stream exact PNG bytes and stay within the authorized thread', async t => {
  const f = await fixture(t, { historyEnabled: true });
  const threadId = '00000000-0000-4000-8000-000000000001';
  const name = 'exec-00000000-0000-4000-8000-000000000002.png';
  const directory = path.join(f.root, 'generated_images', threadId);
  const savedPath = path.join(directory, name);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/iQAAAAASUVORK5CYII=', 'base64');
  await mkdir(directory, { recursive: true });
  await writeFile(savedPath, png);
  const thread = { ...f.backend.threads.get('desktop-1'), id: threadId };
  f.backend.threadStartHook = async () => { f.backend.threads.set(threadId, thread); return { thread }; };
  const cookie = (await f.login()).headers.get('set-cookie').split(';')[0];
  const client = await f.connect(cookie);
  await client.rpc('thread/create', { workspaceId: 'default' });
  const notified = client.event('codex/event');
  f.backend.emit('notification', { method: 'item/completed', params: { threadId, turnId: 'old-6', item: { id: 'image-1', type: 'imageGeneration', status: 'completed', savedPath, result: png.toString('base64') } } });
  assert.deepEqual((await notified).params.item, { id: 'image-1', type: 'imageGeneration', status: 'completed', image: { name } });
  await client.rpc('bootstrap');
  const opened = await client.rpc('thread/open', { threadId });
  assert.deepEqual(opened.images, [{ name }]);
  assert.ok(opened.thread.turns.every(turn => turn.items.every(item => item.type !== 'imageGeneration')));
  const url = `${f.origin}/api/images/generated?` + new URLSearchParams({ threadId, name });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const preview = await fetch(url, { headers: { Cookie: cookie } });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.equal(preview.headers.get('content-disposition'), null);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  const download = await fetch(url + '&download=1', { headers: { Cookie: cookie } });
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.ok(download.headers.get('content-disposition').includes(name));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  const otherId = '00000000-0000-4000-8000-000000000003';
  await symlink(directory, path.join(f.root, 'generated_images', otherId), 'junction');
  assert.equal((await fetch(url.replace(threadId, otherId), { headers: { Cookie: cookie } })).status, 404);
  f.backend.threads.set(otherId, { ...thread, id: otherId });
  await client.rpc('history/sync');
  assert.equal((await fetch(url.replace(threadId, otherId), { headers: { Cookie: cookie } })).status, 404);
  const traversal = `${f.origin}/api/images/generated?` + new URLSearchParams({ threadId, name: '../' + name });
  assert.equal((await fetch(traversal, { headers: { Cookie: cookie } })).status, 404);
});

test('desktop user-message local images stream through the authorized thread-image endpoint', async t => {
  const f = await fixture(t);
  const threadId = 'image-thread-1';
  const imageDir = path.join(f.root, 'user-images');
  const imagePath = path.join(imageDir, 'photo.png');
  const textPath = path.join(imageDir, 'not-image.txt');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/iQAAAAASUVORK5CYII=', 'base64');
  await mkdir(imageDir, { recursive: true });
  await writeFile(imagePath, png);
  await writeFile(textPath, 'not an image');
  f.backend.threads.set(threadId, {
    id: threadId,
    turns: [{
      id: 'turn-1',
      status: 'completed',
      items: [
        { id: 'msg-images', type: 'userMessage', content: [
          { type: 'text', text: '看这张图' },
          { type: 'localImage', path: imagePath },
          { type: 'localImage', path: imagePath },
        ] },
        { id: 'msg-text-file', type: 'userMessage', content: [
          { type: 'text', text: '不是图片' },
          { type: 'localImage', path: textPath },
        ] },
      ],
    }],
  });
  const cookie = (await f.login()).headers.get('set-cookie').split(';')[0];
  const url = `${f.origin}/api/thread-image?` + new URLSearchParams({ threadId, itemId: 'msg-images', index: '0' });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  const response = await fetch(url, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('content-disposition'), 'inline');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.equal((await fetch(url.replace('index=0', 'index=9'), { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(url.replace('msg-images', 'missing-item'), { headers: { Cookie: cookie } })).status, 404);
  const nonImage = `${f.origin}/api/thread-image?` + new URLSearchParams({ threadId, itemId: 'msg-text-file', index: '0' });
  assert.equal((await fetch(nonImage, { headers: { Cookie: cookie } })).status, 415);
  await rm(imagePath);
  const cached = await fetch(url, { headers: { Cookie: cookie } });
  assert.equal(cached.status, 200);
  assert.deepEqual(Buffer.from(await cached.arrayBuffer()), png);
});

test('desktop handoff resumes the same ID with gateway policy and is required again after backend restart', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  await assert.rejects(client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume' }), /确认/);
  const result = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true, cwd: 'C:/other', sandbox: 'danger-full-access' });
  assert.equal(result.thread.id, 'desktop-1');
  const call = f.backend.calls.find(c => c.method === 'thread/resume');
  assert.equal(call.params.cwd, f.config.workspaces[0].path); assert.equal(call.params.sandbox, 'read-only'); assert.equal(call.params.excludeTurns, true);
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).needsHandoff, false);
  await client.rpc('turn/send', { threadId: 'desktop-1', text: 'continue', clientMessageId: 'resume-1' });
  assert.equal(f.backend.calls.find(c => c.method === 'turn/start').params.threadId, 'desktop-1');
  f.backend.emit('status', { connected: false }); f.backend.emit('status', { connected: true });
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).needsHandoff, true);
  await assert.rejects(client.rpc('turn/send', { threadId: 'desktop-1', text: 'continue', clientMessageId: 'resume-2' }), { code: 'DESKTOP_HANDOFF_REQUIRED' });
});

test('forced takeover requires an explicit phrase and interrupts the active desktop turn', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const desktop = f.backend.threads.get('desktop-1');
  desktop.status = { type: 'active' };
  Object.assign(desktop.turns.at(-1), { id: 'active-desktop-turn', status: 'inProgress' });
  await assert.rejects(client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true }), { code: 'TURN_ACTIVE' });
  await assert.rejects(client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', forceTakeover: true, forcePhrase: 'WRONG' }), /确认/);
  const result = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', forceTakeover: true, forcePhrase: 'takeover' });
  assert.equal(result.thread.id, 'desktop-1');
  assert.ok(f.backend.calls.some(call => call.method === 'turn/interrupt' && call.params.threadId === 'desktop-1' && call.params.turnId === 'active-desktop-turn'));
  assert.ok(f.backend.calls.some(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1'));
});

test('forced takeover reports an active writer instead of silently forking', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const desktop = f.backend.threads.get('desktop-1');
  desktop.status = { type: 'active' };
  Object.assign(desktop.turns.at(-1), { id: 'writer-turn', status: 'inProgress' });
  f.backend.resumeHook = async ({ threadId }) => {
    if (threadId === 'desktop-1') throw new Error('thread desktop-1 already has an active writer');
  };
  await assert.rejects(
    client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', forceTakeover: true, forcePhrase: 'Take Over' }),
    { code: 'ACTIVE_WRITER_CONFLICT' },
  );
  assert.ok(f.backend.calls.some(call => call.method === 'turn/interrupt' && call.params.turnId === 'writer-turn'));
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
  assert.equal([...f.backend.threads.keys()].filter(id => id.startsWith('fork-')).length, 0);
});

test('automatic continuation reports an active writer without forking', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  f.backend.resumeHook = async ({ threadId }) => {
    if (threadId === 'desktop-1') throw new Error('thread desktop-1 already has an active writer');
  };
  await assert.rejects(
    client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true }),
    { code: 'ACTIVE_WRITER_CONFLICT' },
  );
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
  assert.equal([...f.backend.threads.keys()].filter(id => id.startsWith('fork-')).length, 0);
});

test('archiving waits for an in-flight continuation to settle', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const entered = deferred(), release = deferred();
  f.backend.resumeHook = async ({ threadId }) => {
    if (threadId === 'desktop-1') { entered.resolve(); await release.promise; }
    return { thread: f.backend.threads.get(threadId) };
  };
  const continuation = client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  await entered.promise;
  try {
    await assert.rejects(client.rpc('thread/archive', { threadId: 'desktop-1' }), { code: 'TURN_ACTIVE' });
  } finally {
    release.resolve();
  }
  await continuation;
  assert.equal(f.backend.calls.some(call => call.method === 'thread/archive'), false);
});

test('ownership handoff keeps selected threads, releases unselected threads, and never forks', async t => {
  const handoffCalls = [];
  const f = await fixture(t, { historyEnabled: true, handoffRunner: fakeHandoffRunner(handoffCalls) });
  const template = f.backend.threads.get('desktop-1');
  for (const id of ['desktop-2', 'desktop-3']) {
    f.backend.threads.set(id, { ...structuredClone(template), id, name: `Desktop ${id}`, turns: [] });
  }
  f.backend.threads.get('desktop-2').status = { type: 'active' };
  const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  await client.rpc('thread/continue', { threadId: 'desktop-3', mode: 'resume', confirmDesktopIdle: true });
  const result = await client.rpc('ownership/handoff', {
    mode: 'restart', selectedThreadIds: ['desktop-2'], releaseThreadIds: ['desktop-3'], confirmDesktopRestart: true,
  }, 5000);
  assert.equal(handoffCalls.length, 1);
  assert.deepEqual(handoffCalls[0].selectedThreadIds, ['desktop-2']);
  assert.deepEqual(result.selectedThreadIds, ['desktop-2']);
  assert.deepEqual(result.releasedThreadIds, ['desktop-3']);
  assert.ok(f.backend.calls.some(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-2'));
  assert.ok(f.backend.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'desktop-3'));
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
  const metadata = new Map(result.threads.map(thread => [thread.id, thread]));
  assert.equal(metadata.get('desktop-1').webHoldsThread, true);
  assert.equal(metadata.get('desktop-2').webHoldsThread, true);
  assert.equal(metadata.get('desktop-3').webHoldsThread, false);
  assert.equal(metadata.get('desktop-3').released, true);
  await client.rpc('turn/send', { threadId: 'desktop-2', text: 'continue after handoff', clientMessageId: 'after-handoff' });
  assert.ok(f.backend.calls.some(call => call.method === 'turn/start' && call.params.threadId === 'desktop-2'));
});

test('ownership handoff continues past individual failures and reports needRestart without forking', async t => {
  const handoffCalls = [];
  const f = await fixture(t, { historyEnabled: true, handoffRunner: fakeHandoffRunner(handoffCalls) });
  const template = f.backend.threads.get('desktop-1');
  f.backend.threads.set('desktop-2', { ...structuredClone(template), id: 'desktop-2', name: 'Desktop 2', turns: [] });
  f.backend.threads.set('desktop-3', { ...structuredClone(template), id: 'desktop-3', name: 'Desktop 3', turns: [] });
  const client = await f.connect(); await client.rpc('bootstrap');
  f.backend.resumeHook = async ({ threadId }) => {
    if (threadId === 'desktop-2') throw new Error('fixture resume failure');
    return { thread: f.backend.threads.get(threadId) };
  };
  const result = await client.rpc('ownership/handoff', {
    mode: 'restart', selectedThreadIds: ['desktop-2', 'desktop-3'], confirmDesktopRestart: true,
  }, 5000);
  assert.deepEqual(handoffCalls.map(call => call.selectedThreadIds), [['desktop-2', 'desktop-3']]);
  assert.deepEqual(result.selectedThreadIds, ['desktop-3']);
  assert.deepEqual(result.needRestart, ['desktop-2']);
  assert.equal(result.restartedDesktop, true);
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
});

test('direct ownership handoff resumes what it can without restarting Desktop and returns needRestart otherwise', async t => {
  let runnerCalls = 0;
  const f = await fixture(t, {
    historyEnabled: true,
    handoffRunner: () => { runnerCalls++; throw new Error('direct mode must never run restart script'); },
  });
  const template = f.backend.threads.get('desktop-1');
  f.backend.threads.set('desktop-2', { ...structuredClone(template), id: 'desktop-2', name: 'Desktop 2', turns: [] });
  const client = await f.connect(); await client.rpc('bootstrap');
  f.backend.resumeHook = async ({ threadId }) => {
    if (threadId === 'desktop-2') throw new Error('thread desktop-2 already has an active writer');
    return { thread: f.backend.threads.get(threadId) };
  };
  const result = await client.rpc('ownership/handoff', { mode: 'direct', selectedThreadIds: ['desktop-1', 'desktop-2'] }, 5000);
  assert.equal(runnerCalls, 0);
  assert.equal(result.restartedDesktop, false);
  assert.deepEqual(result.selectedThreadIds, ['desktop-1']);
  assert.deepEqual(result.needRestart, ['desktop-2']);
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
  const metadata = new Map(result.threads.map(thread => [thread.id, thread]));
  assert.equal(metadata.get('desktop-1').webHoldsThread, true);
  assert.equal(metadata.get('desktop-2').webHoldsThread, false);
});

test('ownership handoff aborts and recovers Desktop without unhandled rejection when release fails fatally', async t => {
  let sawAbort = false;
  const runner = ({ requestDir }) => {
    const wait = (async () => {
      await writeFile(path.join(requestDir, 'desktop-stopped.flag'), '{}');
      for (let attempt = 0; attempt < 300; attempt++) {
        if (existsSync(path.join(requestDir, 'abort.flag'))) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      sawAbort = existsSync(path.join(requestDir, 'abort.flag'));
      await writeFile(path.join(requestDir, 'desktop-started.flag'), '{}');
      return { code: 1 };
    })();
    return { wait: () => wait, kill() {} };
  };
  const f = await fixture(t, { historyEnabled: true, handoffRunner: runner });
  const template = f.backend.threads.get('desktop-1');
  f.backend.threads.set('desktop-3', { ...structuredClone(template), id: 'desktop-3', name: 'Desktop 3', turns: [] });
  const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-3', mode: 'resume', confirmDesktopIdle: true });
  f.backend.calls = [];
  f.backend.request = new Proxy(f.backend.request.bind(f.backend), {
    apply(target, thisArg, args) {
      if (args[0] === 'thread/unsubscribe') return Promise.reject(new Error('fatal unsubscribe failure'));
      return Reflect.apply(target, thisArg, args);
    },
  });
  await assert.rejects(client.rpc('ownership/handoff', {
    mode: 'restart', selectedThreadIds: ['desktop-1'], releaseThreadIds: ['desktop-3'], confirmDesktopRestart: true,
  }, 5000), /fatal unsubscribe failure/);
  assert.equal(sawAbort, true);
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
});

test('ownership handoff refuses to release a running Pocket thread', async t => {
  let started = 0;
  const f = await fixture(t, { historyEnabled: true, handoffRunner: () => { started++; throw new Error('handoff should not start'); } });
  const template = f.backend.threads.get('desktop-1');
  f.backend.threads.set('desktop-2', { ...structuredClone(template), id: 'desktop-2', name: 'Desktop 2', turns: [] });
  const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  await client.rpc('turn/send', { threadId: 'desktop-1', text: 'running', clientMessageId: 'handoff-active' });
  await assert.rejects(
    client.rpc('ownership/handoff', { mode: 'restart', selectedThreadIds: ['desktop-2'], releaseThreadIds: ['desktop-1'], confirmDesktopRestart: true }, 5000),
    { code: 'TURN_ACTIVE' },
  );
  assert.equal(started, 0);
});

test('ownership handoff accepts PowerShell UTF-8 BOM handshake flags', async t => {
  const runner = ({ requestDir }) => {
    const wait = (async () => {
      await writeFile(path.join(requestDir, 'desktop-stopped.flag'), '\uFEFF{"ok":true}');
      for (let attempt = 0; attempt < 300; attempt++) {
        if (existsSync(path.join(requestDir, 'pocket-ready.flag'))) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await writeFile(path.join(requestDir, 'desktop-started.flag'), '\uFEFF{"ok":true}');
      return { code: 0 };
    })();
    return { wait: () => wait };
  };
  const f = await fixture(t, { historyEnabled: true, handoffRunner: runner });
  const client = await f.connect(); await client.rpc('bootstrap');
  const result = await client.rpc('ownership/handoff', {
    mode: 'restart', selectedThreadIds: ['desktop-1'], confirmDesktopRestart: true,
  }, 5000);
  assert.deepEqual(result.selectedThreadIds, ['desktop-1']);
  assert.equal(result.restartedDesktop, true);
});

test('forked continuation preserves source history and defers automatic goal execution', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const source = structuredClone(f.backend.threads.get('desktop-1'));
  await client.rpc('thread/preferences', { threadId: 'desktop-1', model: 'new-model', effort: 'ultra', fast: true });
  // thread/preferences now also persists into Codex thread settings immediately.
  assert.equal(f.backend.threads.get('desktop-1').model, 'new-model');
  assert.equal(f.backend.threads.get('desktop-1').reasoningEffort, 'ultra');
  const result = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' });
  assert.notEqual(result.thread.id, source.id); assert.equal(result.meta.continuedFrom, source.id);
  assert.deepEqual({ model: result.meta.model, effort: result.meta.effort, fast: result.meta.fast }, { model: 'new-model', effort: 'ultra', fast: true });
  assert.equal(f.backend.threads.get('desktop-1').name, source.name);
  assert.deepEqual(f.backend.threads.get('desktop-1').turns, source.turns);
  const call = f.backend.calls.find(c => c.method === 'thread/fork');
  assert.equal(call.params.deferGoalContinuation, true); assert.equal(call.params.sandbox, 'read-only');
  assert.equal(f.backend.calls.filter(c => c.method === 'turn/start').length, 0);
});

test('model choice round-trips: Pocket writes to Codex, survives release, and picks up Desktop changes on return', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  // Pocket changes model -> written into Codex immediately.
  await client.rpc('thread/preferences', { threadId: 'desktop-1', model: 'new-model', effort: 'max', fast: true });
  assert.equal(f.backend.threads.get('desktop-1').model, 'new-model');
  assert.equal(f.backend.threads.get('desktop-1').reasoningEffort, 'max');

  // Release to Desktop -> settings/update happens before unsubscribe, preferences remain saved.
  await client.rpc('thread/release', { threadId: 'desktop-1' });
  const callsBeforeDesktop = f.backend.calls.length;
  const releaseIdx = f.backend.calls.findIndex(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'desktop-1');
  const updateIdx = f.backend.calls.findLastIndex(call => call.method === 'thread/settings/update' && call.params.threadId === 'desktop-1');
  assert.ok(updateIdx >= 0 && releaseIdx > updateIdx, 'model settings must be written before unsubscribe');
  assert.equal(f.backend.threads.get('desktop-1').model, 'new-model');

  // Simulate user switching model inside Codex Desktop while Pocket is released.
  f.backend.threads.get('desktop-1').model = 'test-model';
  f.backend.threads.get('desktop-1').reasoningEffort = 'medium';
  const openedWhileDesktop = await client.rpc('thread/open', { threadId: 'desktop-1' });
  assert.equal(openedWhileDesktop.needsHandoff, true);
  assert.equal(openedWhileDesktop.meta.model, 'test-model');
  assert.equal(openedWhileDesktop.meta.effort, 'medium');

  // Simulate backend restart so local resumed cache is cleared, then explicit continue resumes same ID.
  f.backend.emit('status', { connected: false });
  f.backend.emit('status', { connected: true });
  const continued = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  assert.equal(continued.thread.id, 'desktop-1');
  assert.equal(continued.meta.model, 'test-model');
  assert.equal(continued.meta.effort, 'medium');

  // Send without passing model/effort -> gateway uses this thread's current synced model.
  f.backend.turnHook = async () => ({ turn: { id: 'roundtrip-turn', status: 'completed', items: [] } });
  await client.rpc('turn/send', { threadId: 'desktop-1', text: 'back in pocket', clientMessageId: 'roundtrip-1' });
  const turn = f.backend.calls.findLast(call => call.method === 'turn/start').params;
  assert.equal(turn.threadId, 'desktop-1');
  assert.equal(turn.model, 'test-model');
  assert.equal(turn.effort, 'medium');
  assert.equal(f.backend.calls.some(call => call.method === 'thread/fork'), false);
});

test('continuing a desktop thread inherits its rollout permission and bypasses workspace resolution queue', async t => {
  let resolveCalls = 0;
  const workspaceStore = {
    async snapshot() {
      return { workspaces: [], workspaceManagement: { canCreate: false } };
    },
    async resolve(id) { resolveCalls++; throw new Error('workspaceStore.resolve should not be called: ' + id); },
    async create() { throw new Error('not needed'); },
  };
  const f = await fixture(t, { historyEnabled: true, workspaceStore });
  const client = await f.connect(); await client.rpc('bootstrap');
  const rolloutPath = path.join(f.root, 'rollout-permission.jsonl');
  const line = JSON.stringify({
    type: 'turn_context',
    payload: {
      cwd: f.config.workspaces[0].path,
      model: 'workbuddy/deepseek-v4.1-flash',
      effort: 'ultra',
      approval_policy: 'never',
      permission_profile: { type: 'disabled' },
      sandbox_policy: { type: 'disabled' },
    },
  }) + '\n';
  await writeFile(rolloutPath, line);
  f.backend.threads.get('desktop-1').path = rolloutPath;

  const result = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  const resumeCall = f.backend.calls.findLast(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1');
  assert.equal(result.meta.permission, 'danger-full-access');
  assert.equal(resumeCall.params.sandbox, 'danger-full-access');
  assert.equal(resumeCall.params.approvalPolicy, 'never');
  assert.equal(resumeCall.params.cwd, f.config.workspaces[0].path);
  assert.equal(resolveCalls, 0, 'must not touch workspaceStore.resolve queue');
});

test('releasing a web fork persists handoff and blocks reconnect auto-resume', async t => {
  const f = await fixture(t, { historyEnabled: true });
  const client = await f.connect(); await client.rpc('bootstrap');
  const fork = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' });
  await client.rpc('history/sync');
  const resumes = f.backend.calls.filter(c => c.method === 'thread/resume').length;
  await client.rpc('thread/release', { threadId: fork.thread.id });
  assert.ok(f.backend.calls.some(c => c.method === 'thread/unsubscribe' && c.params.threadId === fork.thread.id));
  const opened = await client.rpc('thread/open', { threadId: fork.thread.id });
  assert.equal(opened.needsHandoff, true);
  assert.equal(f.backend.calls.filter(c => c.method === 'thread/resume').length, resumes);
  await assert.rejects(client.rpc('turn/send', { threadId: fork.thread.id, text: 'blocked', clientMessageId: 'released' }), { code: 'DESKTOP_HANDOFF_REQUIRED' });
  const auth = await f.login();
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  await f.gateway.close(); f.gateway.close = async () => {};
  const next = createGateway({ root: f.root, config: f.config, backend: f.backend, history: f.history, generatedImagesRoot: path.join(f.root, 'generated_images'), password: 'correct-test-password' });
  const port = await next.listen();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookie } });
  await once(socket, 'open');
  try {
    assert.equal((await new Client(socket).rpc('thread/open', { threadId: fork.thread.id })).needsHandoff, true);
  } finally {
    socket.terminate();
    await next.close();
  }
});

test('an unsynced web fork opens with summary history and can page and expand its inherited turns', async t => {
  const f = await fixture(t, { historyEnabled: true });
  const client = await f.connect();
  await client.rpc('bootstrap');
  const { thread: fork } = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' });
  const opened = await client.rpc('thread/open', { threadId: fork.id });
  assert.equal(opened.needsHandoff, false);
  assert.deepEqual(opened.thread.turns.map(t => t.id), ['old-2', 'old-3', 'old-4', 'old-5', 'old-6']);
  const older = await client.rpc('thread/more', { threadId: fork.id, cursor: opened.nextCursor });
  assert.deepEqual(older.thread.turns.map(t => t.id), ['old-0', 'old-1']);
  const details = await client.rpc('thread/details', { threadId: fork.id, turnId: 'old-0' });
  assert.equal(details.data[0].item.id, 'message-0');
  const forkReads = f.backend.calls.filter(c => c.params.threadId === fork.id);
  assert.equal(forkReads.some(c => c.method === 'thread/read' && c.params.includeTurns), false);
  assert.equal(forkReads.filter(c => c.method === 'thread/turns/list' && c.params.itemsView === 'summary').length, 2);
  await assert.rejects(client.rpc('thread/details', { threadId: 'not-discovered', turnId: 'old-0' }), { code: 'NOT_FOUND' });
});

test('an unsynced private fork can resume without its history index entry', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const { thread: fork } = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' });
  f.history.entries.delete(fork.id);
  const auth = await f.login(); const cookie = auth.headers.get('set-cookie').split(';')[0];
  await f.gateway.close(); f.gateway.close = async () => {};
  const next = createGateway({ root: f.root, config: f.config, backend: f.backend, history: f.history, generatedImagesRoot: path.join(f.root, 'generated_images'), password: 'correct-test-password' });
  const port = await next.listen();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookie } });
  await once(socket, 'open');
  try {
    const reopened = new Client(socket);
    assert.equal((await reopened.rpc('thread/open', { threadId: fork.id })).needsHandoff, true);
    const resumed = await reopened.rpc('thread/continue', { threadId: fork.id, mode: 'resume', confirmDesktopIdle: true });
    assert.equal(resumed.thread.id, fork.id);
    assert.equal(resumed.meta.source, 'web');
    assert.equal(resumed.meta.continuedFrom, 'desktop-1');
    assert.equal((await reopened.rpc('thread/open', { threadId: fork.id })).needsHandoff, false);
  } finally {
    socket.terminate();
    await next.close();
  }
});

test('an indexed private fork keeps branch ownership when resumed after restart', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const { thread: fork } = await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' });
  await client.rpc('history/sync');
  assert.ok(f.history.entries.has(fork.id));
  const auth = await f.login(); const cookie = auth.headers.get('set-cookie').split(';')[0];
  await f.gateway.close(); f.gateway.close = async () => {};
  const next = createGateway({ root: f.root, config: f.config, backend: f.backend, history: f.history, generatedImagesRoot: path.join(f.root, 'generated_images'), password: 'correct-test-password' });
  const port = await next.listen();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: cookie } });
  await once(socket, 'open');
  try {
    const reopened = new Client(socket);
    assert.equal((await reopened.rpc('thread/open', { threadId: fork.id })).needsHandoff, true);
    const resumed = await reopened.rpc('thread/continue', { threadId: fork.id, mode: 'resume', confirmDesktopIdle: true });
    assert.equal(resumed.thread.id, fork.id);
    assert.equal(resumed.meta.source, 'web');
    assert.equal(resumed.meta.continuedFrom, 'desktop-1');
  } finally {
    socket.terminate();
    await next.close();
  }
});

test('archived history is visible but cannot be resumed in place', async t => {
  const f = await fixture(t, { historyEnabled: true }); f.backend.threads.get('desktop-1').archived = true;
  const client = await f.connect(); const boot = await client.rpc('bootstrap');
  assert.equal(boot.threads[0].archived, true);
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).thread.turns.length, 5);
  await assert.rejects(client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true }), /归档/);
  assert.ok((await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'fork' })).thread.id);
});

test('archiving desktop history refreshes Pocket metadata and can be undone', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect();
  await client.rpc('bootstrap');
  assert.deepEqual(await client.rpc('thread/archive', { threadId: 'desktop-1' }), { archived: true });
  assert.ok(f.backend.calls.some(call => call.method === 'thread/archive' && call.params.threadId === 'desktop-1'));
  assert.equal((await client.rpc('history/sync')).threads.find(thread => thread.id === 'desktop-1').archived, true);
  assert.deepEqual(await client.rpc('thread/unarchive', { threadId: 'desktop-1' }), { archived: false });
  assert.ok(f.backend.calls.some(call => call.method === 'thread/unarchive' && call.params.threadId === 'desktop-1'));
  assert.equal((await client.rpc('history/sync')).threads.find(thread => thread.id === 'desktop-1').archived, false);
});

test('archiving an active conversation is rejected and archived conversations reject new turns', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const started = await client.rpc('turn/send', { threadId: thread.id, text: 'working', clientMessageId: 'working-turn' });
  await assert.rejects(client.rpc('thread/archive', { threadId: thread.id }), { code: 'TURN_ACTIVE' });
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { ...started.turn, status: 'completed' } } });
  await client.rpc('thread/archive', { threadId: thread.id });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'blocked', clientMessageId: 'archived-turn' }), { code: 'THREAD_ARCHIVED' });
  await client.rpc('thread/unarchive', { threadId: thread.id });
  await client.rpc('turn/send', { threadId: thread.id, text: 'allowed', clientMessageId: 'unarchived-turn' });
});

test('renaming conversations updates Codex history and keeps chats local', async t => {
  const f = await fixture(t, { historyEnabled: true });
  const client = await f.connect();
  await client.rpc('bootstrap');
  assert.deepEqual(await client.rpc('thread/rename', { threadId: 'desktop-1', name: '  已重命名\n任务  ' }), { threadId: 'desktop-1', title: '已重命名 任务' });
  assert.equal(f.backend.calls.find(call => call.method === 'thread/name/set').params.name, '已重命名 任务');
  const renamed = await client.rpc('thread/open', { threadId: 'desktop-1' });
  assert.equal(renamed.meta.title, '已重命名 任务');
  const { thread } = await client.rpc('thread/create', { kind: 'chat' });
  await client.rpc('thread/rename', { threadId: thread.id, name: '我的新标题' });
  assert.equal(f.backend.calls.filter(call => call.method === 'thread/name/set').length, 1);
  assert.equal((await client.rpc('thread/open', { threadId: thread.id })).meta.title, '我的新标题');
  await assert.rejects(client.rpc('thread/rename', { threadId: thread.id, name: '   ' }), /1 到 160/);
  await assert.rejects(client.rpc('thread/rename', { threadId: 'unknown-thread', name: '不存在' }), { code: 'NOT_FOUND' });
});

test('chat archives stay local and can be restored without calling the Codex backend', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { kind: 'chat' });
  assert.deepEqual(await client.rpc('thread/archive', { threadId: thread.id }), { archived: true });
  assert.equal(f.backend.calls.some(call => call.method === 'thread/archive'), false);
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'blocked', clientMessageId: 'archived-chat' }), { code: 'THREAD_ARCHIVED' });
  assert.deepEqual(await client.rpc('thread/unarchive', { threadId: thread.id }), { archived: false });
  await client.rpc('turn/send', { threadId: thread.id, text: 'allowed', clientMessageId: 'restored-chat' });
});

test('web-owned history threads stay web-owned without reacquiring a writer lock on open', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  Object.assign(f.backend.threads.get(thread.id), { source: 'vscode', updatedAt: 1001, historyMode: 'paginated' });
  const synced = await client.rpc('history/sync');
  assert.equal(synced.threads.find(t => t.id === thread.id).source, 'web');
  const resumesBefore = f.backend.calls.filter(call => call.method === 'thread/resume').length;
  f.backend.emit('status', { connected: false }); f.backend.emit('status', { connected: true });
  const opened = await client.rpc('thread/open', { threadId: thread.id });
  assert.equal(opened.meta.source, 'web');
  assert.equal(opened.meta.webHoldsThread, false);
  assert.equal(opened.needsHandoff, true);
  assert.equal(f.backend.calls.filter(call => call.method === 'thread/resume').length, resumesBefore);
});

test('releasing a desktop continuation requires idle state and blocks stale cached resumption', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  await client.rpc('turn/send', { threadId: 'desktop-1', text: 'continue', clientMessageId: 'first' });
  await assert.rejects(client.rpc('thread/release', { threadId: 'desktop-1' }), { code: 'TURN_ACTIVE' });
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: 'desktop-1', turn: { id: 'turn-1', status: 'completed' } } });
  f.backend.threads.get('desktop-1').status = { type: 'idle' };
  await client.rpc('thread/release', { threadId: 'desktop-1' });
  assert.ok(f.backend.calls.some(c => c.method === 'thread/unsubscribe'));
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).needsHandoff, true);
  await assert.rejects(client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true }), /缓存/);
  f.backend.threads.get('desktop-1').status = { type: 'notLoaded' };
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).needsHandoff, false);
});

test('Pocket-created Codex threads expose their writer lock and can release it for desktop use', async t => {
  const f = await fixture(t); const client = await f.connect();
  const created = await client.rpc('thread/create', { workspaceId: 'default' });
  assert.equal(created.meta.source, 'web');
  const opened = await client.rpc('thread/open', { threadId: created.thread.id });
  assert.equal(opened.meta.webHoldsThread, true);
  assert.equal(opened.needsHandoff, false);
  const unsubscribeBefore = f.backend.calls.filter(call => call.method === 'thread/unsubscribe').length;
  await client.rpc('thread/release', { threadId: created.thread.id });
  assert.equal(f.backend.calls.filter(call => call.method === 'thread/unsubscribe').length, unsubscribeBefore + 1);
  const released = await client.rpc('thread/open', { threadId: created.thread.id });
  assert.equal(released.meta.webHoldsThread, false);
  assert.equal(released.needsHandoff, true);
  await assert.rejects(
    client.rpc('turn/send', { threadId: created.thread.id, text: 'blocked after release', clientMessageId: 'released-web-thread' }),
    { code: 'DESKTOP_HANDOFF_REQUIRED' },
  );
});

test('HTTP login cookie remains valid after gateway recreation and uses a 30-day lifetime', async t => {
  const f = await fixture(t);
  const login = await f.login(); const setCookie = login.headers.get('set-cookie');
  assert.match(setCookie, /Max-Age=2592000(?:;|$)/); const cookie = setCookie.split(';')[0];
  await f.gateway.close(); f.gateway.close = async () => {};
  const next = createGateway({ root: f.root, config: f.config, backend: f.backend, password: 'correct-test-password' });
  const port = await next.listen(); t.after(() => next.close());
  const response = await fetch(`http://127.0.0.1:${port}/api/session`, { headers: { Cookie: cookie } });
  assert.deepEqual(await response.json(), { authenticated: true });
});

test('permissions apply to creation, resumed threads and each turn without accepting client policy overrides', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default', permission: 'danger-full-access' });
  const creation = f.backend.calls.find(c => c.method === 'thread/start').params;
  assert.equal(creation.sandbox, 'danger-full-access'); assert.equal(creation.approvalPolicy, 'never');
  await assert.rejects(client.rpc('thread/permissions', { threadId: thread.id, permission: 'anything' }), /权限/);
  await client.rpc('thread/permissions', { threadId: thread.id, permission: 'workspace-write' });
  assert.equal(f.backend.calls.find(c => c.method === 'thread/resume').params.sandbox, 'workspace-write');
  assert.equal((await client.rpc('thread/open', { threadId: thread.id })).meta.permission, 'workspace-write');
  const started = await client.rpc('turn/send', { threadId: thread.id, clientMessageId: 'permission-turn', text: 'test', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } });
  const turn = f.backend.calls.find(c => c.method === 'turn/start').params;
  assert.equal(turn.approvalPolicy, 'on-request'); assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(turn.sandboxPolicy.writableRoots, [f.config.workspaces[0].path]);
  await assert.rejects(client.rpc('thread/permissions', { threadId: thread.id, permission: 'danger-full-access' }), { code: 'TURN_ACTIVE' });
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { ...started.turn, status: 'completed' } } });
  await client.rpc('thread/permissions', { threadId: thread.id, permission: 'danger-full-access' });
  await client.rpc('turn/send', { threadId: thread.id, clientMessageId: 'permission-full', text: 'test' });
  const full = f.backend.calls.filter(c => c.method === 'turn/start').at(-1).params;
  assert.equal(full.approvalPolicy, 'never'); assert.deepEqual(full.sandboxPolicy, { type: 'dangerFullAccess' });
});

test('native goal lifecycle preserves user provenance, optional budgets and never duplicates its automatic turn', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  assert.deepEqual(await client.rpc('goal/get', { threadId: thread.id }), { goal: null });
  await assert.rejects(client.rpc('goal/set', { threadId: thread.id, objective: ' ' }), /目标/);
  await assert.rejects(client.rpc('goal/set', { threadId: thread.id, objective: 'x', tokenBudget: 0 }), /预算/);
  await assert.rejects(client.rpc('goal/set', { threadId: thread.id, objective: 'x', status: 'complete' }), /状态/);
  await client.rpc('goal/set', { threadId: thread.id, objective: 'Build the report', status: 'active', origin: 'automatic' });
  const set = f.backend.calls.find(c => c.method === 'thread/goal/set').params;
  assert.equal(set.origin, 'user'); assert.equal(Object.hasOwn(set, 'tokenBudget'), false);
  assert.equal(f.backend.calls.filter(c => c.method === 'turn/start').length, 0);
  await client.rpc('goal/set', { threadId: thread.id, status: 'paused' });
  assert.equal((await client.rpc('goal/get', { threadId: thread.id })).goal.status, 'paused');
  await client.rpc('goal/set', { threadId: thread.id, status: 'active', tokenBudget: 40000 });
  assert.equal((await (await f.connect()).rpc('goal/get', { threadId: thread.id })).goal.tokenBudget, 40000);
  await client.rpc('goal/clear', { threadId: thread.id });
  assert.equal((await client.rpc('goal/get', { threadId: thread.id })).goal, null);
  await assert.rejects(client.rpc('goal/set', { threadId: 'unowned', objective: 'x' }));
  const chat = await client.rpc('thread/create', { kind: 'chat' });
  await assert.rejects(client.rpc('goal/set', { threadId: chat.thread.id, objective: 'x' }), /Codex/);
});

test('nonblocking questions survive completed turns and reconnect, native resolution removes their public request IDs', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const incoming = client.event('codex/request');
  f.backend.emit('request', { id: 999, method: 'item/tool/requestUserInput', params: { threadId: thread.id, turnId: 'async-turn', isBlocking: false, questions: [{ id: 'choice', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] } });
  const question = await incoming;
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'async-turn', status: 'completed', items: [] } } });
  const reconnected = await f.connect();
  assert.equal((await reconnected.rpc('bootstrap')).pendingRequests[0].id, question.id);
  assert.equal((await reconnected.rpc('thread/open', { threadId: thread.id })).pendingRequests[0].id, question.id);
  const resolved = reconnected.event('request/resolved');
  f.backend.emit('notification', { method: 'serverRequest/resolved', params: { requestId: 999 } });
  assert.deepEqual(await resolved, { id: question.id });
  assert.equal((await reconnected.rpc('bootstrap')).pendingRequests.length, 0);
  await assert.rejects(reconnected.rpc('request/respond', { requestId: question.id, result: { answers: { choice: { answers: ['B'] } } } }), { code: 'REQUEST_EXPIRED' });
});

test('native thread compaction locks the thread, forwards ContextCompaction and never starts a text turn', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const entered = deferred(), release = deferred();
  f.backend.compactHook = async params => { entered.resolve(params); await release.promise; return {}; };
  const compacting = client.rpc('thread/compact', { threadId: thread.id });
  assert.deepEqual(await entered.promise, { threadId: thread.id });
  await assert.rejects(client.rpc('thread/compact', { threadId: thread.id }), { code: 'TURN_ACTIVE' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'wait', clientMessageId: 'while-compacting' }), { code: 'TURN_ACTIVE' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
  release.resolve();
  assert.deepEqual(await compacting, {});
  const emit = async (method, params) => {
    const event = client.event('codex/event');
    f.backend.emit('notification', { method, params });
    return await event;
  };
  assert.equal((await emit('turn/started', { threadId: thread.id, turn: { id: 'compact-turn', status: 'inProgress', items: [] } })).method, 'turn/started');
  const started = await emit('item/started', { threadId: thread.id, turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction', startedAtMs: 10 } });
  assert.equal(started.params.item.type, 'contextCompaction');
  const completed = await emit('item/completed', { threadId: thread.id, turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction', completedAtMs: 20 } });
  assert.equal(completed.params.item.type, 'contextCompaction');
  await emit('turn/completed', { threadId: thread.id, turn: { id: 'compact-turn', status: 'completed', items: [] } });
  const reopened = await client.rpc('thread/open', { threadId: thread.id });
  assert.equal(reopened.meta.title, '新对话');
  assert.equal(reopened.compacting, false);
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
  await client.rpc('turn/send', { threadId: thread.id, text: 'after compact', clientMessageId: 'after-native-compact' });
  const turns = f.backend.calls.filter(call => call.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.input.some(part => JSON.stringify(part).includes('/compact')), false);
  await assert.rejects(client.rpc('thread/compact', { threadId: thread.id, text: 'extra' }), { code: 'COMPACT_ARGS_FORBIDDEN' });
});

test('compact stays locked across ambiguous timeouts and retrying errors until terminal evidence', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  f.backend.compactHook = async () => { throw Object.assign(new Error('Request timeout'), { code: 'RPC_TIMEOUT' }); };
  await assert.rejects(client.rpc('thread/compact', { threadId: thread.id }), { code: 'RPC_TIMEOUT' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'must wait', clientMessageId: 'after-timeout' }), { code: 'TURN_ACTIVE' });
  const started = client.event('codex/event');
  f.backend.emit('notification', { method: 'turn/started', params: { threadId: thread.id, turn: { id: 'timeout-compact', status: 'inProgress', items: [] } } });
  await started;
  const compacted = client.event('codex/event');
  f.backend.emit('notification', { method: 'thread/compacted', params: { threadId: thread.id, turnId: 'timeout-compact' } });
  await compacted;
  await client.rpc('turn/send', { threadId: thread.id, text: 'legacy event released lock', clientMessageId: 'legacy-released' });

  const second = (await client.rpc('thread/create', { workspaceId: 'default' })).thread;
  f.backend.compactHook = null;
  await client.rpc('thread/compact', { threadId: second.id });
  assert.equal((await client.rpc('thread/open', { threadId: second.id })).compacting, true);
  const retry = client.event('codex/event');
  f.backend.emit('notification', { method: 'error', params: { threadId: second.id, turnId: 'retry-compact', willRetry: true, error: { message: 'temporary' } } });
  await retry;
  await assert.rejects(client.rpc('turn/send', { threadId: second.id, text: 'still locked', clientMessageId: 'still-locked' }), { code: 'TURN_ACTIVE' });
  const terminal = client.event('codex/event');
  f.backend.emit('notification', { method: 'error', params: { threadId: second.id, turnId: 'retry-compact', willRetry: false, error: { message: 'terminal' } } });
  await terminal;
  await client.rpc('turn/send', { threadId: second.id, text: 'terminal released lock', clientMessageId: 'terminal-released' });
});

test('slash commands cannot fall through to chat, compact failures stay explicit and active turns block compaction', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  f.backend.compactHook = async () => { throw Object.assign(new Error('Nothing to compact'), { code: 'COMPACT_EMPTY' }); };
  await assert.rejects(client.rpc('thread/compact', { threadId: thread.id }), { code: 'COMPACT_EMPTY' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
  f.backend.compactHook = null;
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '/compact', clientMessageId: 'compact-text' }), { code: 'COMPACT_PROTOCOL_REQUIRED' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '/compact extra', clientMessageId: 'compact-extra' }), { code: 'COMPACT_PROTOCOL_REQUIRED' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '/not-a-command', clientMessageId: 'unknown-text' }), { code: 'COMMAND_NOT_SUPPORTED' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '/goal finish', clientMessageId: 'goal-text' }), { code: 'COMMAND_PROTOCOL_REQUIRED' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start').length, 0);
  const normal = await client.rpc('turn/send', { threadId: thread.id, text: '/tmp/notes.md', clientMessageId: 'path-text' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/start')[0].params.input[0].text, '/tmp/notes.md');
  await assert.rejects(client.rpc('turn/steer', { threadId: thread.id, text: '/compact', expectedTurnId: normal.turn.id, clientMessageId: 'compact-steer' }), { code: 'COMPACT_PROTOCOL_REQUIRED' });
  await assert.rejects(client.rpc('thread/compact', { threadId: thread.id }), { code: 'TURN_ACTIVE' });
  assert.equal(f.backend.calls.filter(call => call.method === 'turn/steer').length, 0);
  const chat = await client.rpc('thread/create', { kind: 'chat' });
  await assert.rejects(client.rpc('thread/compact', { threadId: chat.thread.id }), { code: 'COMPACT_UNAVAILABLE' });
});

test('skills are listed without paths and invoked through server-resolved SkillUserInput', async t => {
  const f = await fixture(t); const client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const skillPath = 'C:\\private-skills\\review\\SKILL.md';
  f.backend.skills = [
    { name: 'review', path: skillPath, enabled: true, scope: 'user', description: 'Long review description', interface: { displayName: '代码审阅' } },
    { name: 'disabled-skill', path: 'C:\\private-skills\\disabled\\SKILL.md', enabled: false, scope: 'user', description: 'Disabled' },
    { name: 'review', path: 'C:\\duplicate\\SKILL.md', enabled: true, scope: 'user', description: 'Duplicate' },
  ];
  f.backend.skillErrors = [{ message: 'PRIVATE_SKILL_ERROR', path: 'C:\\private-skills\\broken' }];
  const catalog = await client.rpc('skills/list', { threadId: thread.id });
  assert.deepEqual(catalog, { skills: [{ id: 'review', name: 'review', displayName: '代码审阅', description: 'Long review description', scope: 'user' }] });
  assert.equal(JSON.stringify(catalog).includes('private-skills'), false);
  const configuredCwd = f.config.workspaces[0].path;
  const alternateCwd = configuredCwd.replace(/\\/g, '/');
  f.backend.skillCwd = process.platform === 'win32' ? alternateCwd.toUpperCase() : alternateCwd;
  assert.deepEqual(await client.rpc('skills/list', { threadId: thread.id }), catalog);
  f.backend.skillCwd = path.join(f.root, 'foreign-workspace');
  await assert.rejects(client.rpc('skills/list', { threadId: thread.id }), { code: 'SKILL_CATALOG_MISMATCH' });
  f.backend.skillCwd = null;
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '', skillId: 'disabled-skill', clientMessageId: 'disabled-skill' }), { code: 'SKILL_UNAVAILABLE' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: 'x', skillId: 'missing-skill', clientMessageId: 'missing-skill' }), { code: 'SKILL_UNAVAILABLE' });
  await assert.rejects(client.rpc('turn/send', { threadId: thread.id, text: '/missing-skill', clientMessageId: 'missing-command' }), { code: 'COMMAND_NOT_SUPPORTED' });
  const reviewTurn = await client.rpc('turn/send', { threadId: thread.id, text: 'review this', skillId: 'review', skillPath: 'C:\\evil\\SKILL.md', clientMessageId: 'review-skill' });
  let turn = f.backend.calls.findLast(call => call.method === 'turn/start');
  assert.deepEqual(turn.params.input, [
    { type: 'text', text: 'review this', text_elements: [] },
    { type: 'skill', name: 'review', path: skillPath },
  ]);
  await client.rpc('turn/steer', { threadId: thread.id, text: 'also check tests', skillId: 'review', expectedTurnId: reviewTurn.turn.id, clientMessageId: 'review-steer' });
  const steer = f.backend.calls.findLast(call => call.method === 'turn/steer');
  assert.deepEqual(steer.params.input, [
    { type: 'text', text: 'also check tests', text_elements: [] },
    { type: 'skill', name: 'review', path: skillPath },
  ]);
  const completed = client.event('codex/event');
  f.backend.emit('notification', { method: 'turn/completed', params: { threadId: thread.id, turn: { ...reviewTurn.turn, status: 'completed', items: [] } } });
  await completed;
  await client.rpc('turn/send', { threadId: thread.id, text: '', skillId: 'review', clientMessageId: 'skill-only' });
  turn = f.backend.calls.findLast(call => call.method === 'turn/start');
  assert.deepEqual(turn.params.input, [{ type: 'skill', name: 'review', path: skillPath }]);
  const chat = await client.rpc('thread/create', { kind: 'chat' });
  await assert.rejects(client.rpc('skills/list', { threadId: chat.thread.id }), { code: 'SKILL_UNAVAILABLE' });
  await assert.rejects(client.rpc('turn/send', { threadId: chat.thread.id, text: 'x', skillId: 'review', clientMessageId: 'chat-skill' }), { code: 'SKILL_UNAVAILABLE' });
});

test('ChatGPT SSE parser reconstructs initial messages, appends and stream completion', async () => {
  const { parseConversationSse } = await import('../lib/chatgpt-bridge.mjs');
  const sse = [
    'event: delta_encoding\ndata: "v1"\n\n',
    'data: ' + JSON.stringify({ type: 'input_message', input_message: { id: 'u-1', author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] } } }) + '\n\n',
    'data: ' + JSON.stringify({ p: '', o: 'add', v: { message: { id: 'a-1', conversation_id: 'conv-123', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Hel'] }, status: 'in_progress' } } }) + '\n\n',
    'data: ' + JSON.stringify({ p: '/message/content/parts/0', o: 'append', v: 'lo ' }) + '\n\n',
    'data: ' + JSON.stringify({ o: 'patch', v: [{ p: '/message/content/parts/0', o: 'append', v: 'world' }, { p: '/message/status', o: 'replace', v: 'finished_successfully' }] }) + '\n\n',
    'data: ' + JSON.stringify({ type: 'message_stream_complete', conversation_id: 'conv-123' }) + '\n\n',
  ].join('');
  const parsed = parseConversationSse(sse);
  assert.equal(parsed.conversationId, 'conv-123');
  assert.equal(parsed.inputMessageId, 'u-1');
  assert.equal(parsed.complete, true);
  assert.deepEqual(parsed.segments.map((s) => s.text), ['Hello world']);
});

test('ChatGPT bridge turns follow current_node branch and skip tool/thought noise', async () => {
  const { buildTurns } = await import('../lib/chatgpt-bridge.mjs');
  const conversation = {
    current_node: 'm4',
    mapping: {
      root: { children: ['m1'], message: { id: 'root', parent: null, author: { role: 'system' }, content: { content_type: 'text', parts: [''] } } },
      m1: { parent: 'root', children: ['m2'], message: { id: 'm1', parent: 'root', author: { role: 'user' }, content: { content_type: 'text', parts: ['第一问'] } } },
      m2: { parent: 'm1', children: ['m3'], message: { id: 'm2', parent: 'm1', author: { role: 'assistant' }, channel: 'analysis', recipient: 'web.run', content: { content_type: 'text', parts: ['thinking'] } } },
      m3: { parent: 'm2', children: ['m4'], message: { id: 'm3', parent: 'm2', author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['**答案一**'] } } },
      m4: { parent: 'm3', children: [], message: { id: 'm4', parent: 'm3', author: { role: 'user' }, content: { content_type: 'multimodal_text', parts: ['第二问', { content_type: 'image_asset_pointer' }] } } },
      alt: { parent: 'm1', children: [], message: { id: 'alt', parent: 'm1', author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['未选中分支'] } } },
    },
  };
  const { turns, currentNode } = buildTurns(conversation);
  assert.equal(currentNode, 'm4');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].items.length, 2);
  assert.equal(turns[0].items[1].text, '**答案一**');
  assert.equal(turns[1].items[0].content[0].text.includes('第二问'), true);
  assert.equal(JSON.stringify(turns).includes('未选中分支'), false);
});

test('ChatGPT bridge ensurePage is single-flight and never aborts a CONNECTING socket under concurrent calls', async () => {
  const { ChatGptBridge } = await import('../lib/chatgpt-bridge.mjs');
  const b = new ChatGptBridge();
  let closedCount = 0;
  let createdCount = 0;
  const fakeCdp = {
    wsUrl: 'ws://127.0.0.1:9222/devtools/page/FAKE',
    ws: { readyState: 0 }, // CONNECTING
    opening: Promise.resolve(),
    close: () => { closedCount++; fakeCdp.ws = { readyState: 3 }; },
    connect: () => Promise.resolve(),
    send: async () => ({}),
  };
  const realList = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/json/list')) {
      createdCount++;
      return { ok: true, json: async () => [{ type: 'page', id: 'FAKE', url: 'https://chatgpt.com/', webSocketDebuggerUrl: fakeCdp.wsUrl }] };
    }
    return realList(url);
  };
  b.cdp = fakeCdp;
  try {
    const results = await Promise.all([b.ensurePage(), b.ensurePage(), b.ensurePage()]);
    assert.equal(results[0], results[1]);
    assert.equal(closedCount, 0);
    assert.equal(createdCount, 1); // single-flight deduplicated the 3 concurrent calls
  } finally {
    globalThis.fetch = realList;
  }
});

test('ChatGPT chat view lists real conversations, streams replies, isolates Codex threads and supports stop/archive/rename', async t => {
  const f = await fixture(t);
  f.cgFake.projects = [
    {
      id: 'g-p-test',
      name: '测试项目',
      description: '项目分组验证',
      emoji: '🧪',
      shortUrl: 'g-p-test-project-route',
      archived: false,
      starred: false,
    },
  ];
  f.cgFake.threads.set('cg-existing-1', {
    meta: { id: 'cg-existing-1', title: '历史 ChatGPT 会话', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: 2000, gizmoId: 'g-p-test' },
    turns: [{ id: 'turn-old', status: 'completed', items: [{ id: 'u-old', type: 'userMessage', content: [{ type: 'text', text: '老问题' }] }, { id: 'a-old', type: 'agentMessage', text: '老回答' }] }],
  });
  const client = await f.connect();
  const listed = await client.rpc('chatgpt/list');
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].id, 'cg-existing-1');
  assert.equal(listed.threads[0].chatSource, 'chatgpt');
  assert.equal(listed.threads[0].gizmoId, 'g-p-test');
  assert.equal(listed.threads[0].projectRoute, 'g-p-test-project-route');
  assert.deepEqual(listed.projects.map((project) => project.name), ['测试项目']);
  assert.ok(listed.models.some((m) => m.model === 'auto'));
  const listCalls = f.cgFake.calls.filter((call) => call[0] === 'listThreads').length;
  await client.rpc('chatgpt/list');
  assert.equal(f.cgFake.calls.filter((call) => call[0] === 'listThreads').length, listCalls);
  await client.rpc('chatgpt/list', { fresh: true });
  assert.equal(f.cgFake.calls.filter((call) => call[0] === 'listThreads').length, listCalls + 1);

  // Opening an existing ChatGPT thread returns its turns and never resumes Codex.
  const codexCallsBefore = f.backend.calls.length;
  const opened = await client.rpc('thread/open', { threadId: 'cg-existing-1', metaSource: 'chatgpt' });
  assert.equal(opened.meta.chatSource, 'chatgpt');
  assert.equal(opened.meta.projectRoute, 'g-p-test-project-route');
  assert.equal(opened.thread.turns.length, 1);
  assert.equal(f.backend.calls.length, codexCallsBefore);

  // Existing thread send: events arrive under the real conversation id; no Codex turn/start happens.
  const deltas = [];
  const done = new Promise((resolve) => {
    const handler = (outer) => {
      const p = outer?.params || outer;
      if (outer?.method !== 'turn/completed' || p?.threadId !== 'cg-existing-1') return;
      deltas.push(p);
      resolve(p);
    };
    client.notifications.on('codex/event', handler);
  });
  const sent = await client.rpc('turn/send', { threadId: 'cg-existing-1', chatSource: 'chatgpt', text: '接着聊', model: 'gpt-6', clientMessageId: 'msg-1' });
  assert.equal(sent.conversationId, 'cg-existing-1');
  await done;
  assert.equal(f.backend.calls.filter((c) => c.method === 'turn/start').length, 0);
  assert.ok(f.cgFake.calls.some((c) => c[0] === 'startTurn' && c[1].threadId === 'cg-existing-1' && c[1].model === 'gpt-6' && c[1].projectRoute === 'g-p-test-project-route'));

  // Project routes are persisted so the next send still uses the canonical project URL even if project metadata is temporarily unavailable.
  f.cgFake.projects = [];
  const listedWithoutProjects = await client.rpc('chatgpt/list');
  assert.equal(listedWithoutProjects.threads.find((thread) => thread.id === 'cg-existing-1').projectRoute, 'g-p-test-project-route');
  f.cgFake.projects = [
    {
      id: 'g-p-test', name: '测试项目', description: '项目分组验证', emoji: '🧪',
      shortUrl: 'g-p-test-project-route', archived: false, starred: false,
    },
  ];
  f.cgFake.projects[0].shortUrl = 'g-p-test-project-route-v2';
  assert.equal(f.cgFake.threads.get('cg-existing-1').meta.gizmoId, 'g-p-test');
  const relisted = await client.rpc('chatgpt/list', { fresh: true });
  assert.equal(relisted.projects[0].shortUrl, 'g-p-test-project-route-v2');
  assert.equal(relisted.threads.find((thread) => thread.id === 'cg-existing-1').projectRoute, 'g-p-test-project-route-v2');
  const reopenedWithNewRoute = await client.rpc('thread/open', { threadId: 'cg-existing-1', metaSource: 'chatgpt' });
  assert.equal(reopenedWithNewRoute.meta.projectRoute, 'g-p-test-project-route-v2');
  const doneAfterRouteUpdate = new Promise((resolve) => {
    const handler = (outer) => {
      const params = outer?.params || outer;
      if (outer?.method === 'turn/completed' && params?.threadId === 'cg-existing-1') resolve(params);
    };
    client.notifications.on('codex/event', handler);
  });
  await client.rpc('turn/send', {
    threadId: 'cg-existing-1', chatSource: 'chatgpt', text: '项目改名后继续',
    model: 'gpt-6', clientMessageId: 'msg-route-v2',
  });
  await doneAfterRouteUpdate;
  assert.ok(f.cgFake.calls.some((call) =>
    call[0] === 'startTurn' && call[1].text === '项目改名后继续' && call[1].projectRoute === 'g-p-test-project-route-v2'));
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Rename and archive round-trip through bridge, never Codex backend.
  const threadChange = client.event('chat/threads/changed');
  await client.rpc('thread/rename', { threadId: 'cg-existing-1', name: '改名后的 ChatGPT 对话' });
  const changed = await threadChange;
  assert.equal(changed.threads, undefined);
  assert.equal(changed.upsert?.length, 1);
  assert.equal(changed.upsert[0].id, 'cg-existing-1');
  assert.equal(changed.upsert[0].title, '改名后的 ChatGPT 对话');
  assert.equal(f.cgFake.threads.get('cg-existing-1').meta.title, '改名后的 ChatGPT 对话');
  await client.rpc('thread/archive', { threadId: 'cg-existing-1' });
  assert.equal(f.cgFake.threads.get('cg-existing-1').meta.archived, true);
  await assert.rejects(client.rpc('turn/send', { threadId: 'cg-existing-1', chatSource: 'chatgpt', text: 'x', clientMessageId: 'msg-archived' }), { code: 'THREAD_ARCHIVED' });
  await client.rpc('thread/unarchive', { threadId: 'cg-existing-1' });
  assert.equal(f.cgFake.threads.get('cg-existing-1').meta.archived, false);

  // Brand-new chat: thread/create returns a draft, first turn/send creates a new real ChatGPT conversation id.
  const draft = await client.rpc('thread/create', { kind: 'chat', chatSource: 'chatgpt', model: 'auto' });
  assert.equal(draft.draft, true);
  assert.equal(draft.meta.kind, 'chat');
  const draftOpen = await client.rpc('thread/open', { threadId: draft.thread.id });
  assert.deepEqual(draftOpen.thread.turns, []);
  const newSent = await client.rpc('turn/send', { threadId: draft.thread.id, chatSource: 'chatgpt', text: '新对话第一句', model: 'auto', clientMessageId: 'msg-new' });
  assert.ok(newSent.conversationId.startsWith('cg-real-'));
  assert.equal(newSent.replacedDraftId, draft.thread.id);
  assert.equal(f.backend.calls.filter((c) => c.method === 'turn/start').length, 0);
});

test('ChatGPT follow-ups sent during an active answer are durable and auto-send after completion', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  f.cgFake.threads.set('cg-queue-1', {
    meta: { id: 'cg-queue-1', title: '排队测试', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 5000 },
    turns: [],
  });
  await client.rpc('thread/open', { threadId: 'cg-queue-1', metaSource: 'chatgpt' });
  const first = await client.rpc('turn/send', {
    threadId: 'cg-queue-1', chatSource: 'chatgpt', text: '第一问', clientMessageId: 'queue-first', model: 'auto',
  });
  assert.equal(first.conversationId, 'cg-queue-1');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const startsBefore = f.cgFake.calls.filter((call) => call[0] === 'startTurn').length;
  f.cgFake.running.set('cg-queue-1', { id: 'turn-active', status: 'inProgress', items: [] });

  const queued = await client.rpc('turn/send', {
    threadId: 'cg-queue-1', chatSource: 'chatgpt', text: '回答中发的追问', clientMessageId: 'queue-1', model: 'auto', queue: true,
  });
  assert.equal(queued.queued, true);
  assert.equal(queued.queuedMessage.text, '回答中发的追问');
  assert.equal(f.cgFake.calls.filter((call) => call[0] === 'startTurn').length, startsBefore, 'queueing must not start a competing browser turn');

  const reopened = await client.rpc('thread/open', { threadId: 'cg-queue-1', metaSource: 'chatgpt' });
  assert.deepEqual(reopened.queuedMessages.map((item) => item.text), ['回答中发的追问']);
  const persisted = JSON.parse(await readFile(path.join(f.root, '.data', 'chatgpt-queue.json'), 'utf8'));
  assert.equal(persisted[0].id, 'queue-1');

  f.cgFake.running.delete('cg-queue-1');
  f.cgFake.emit('turn/completed', { threadId: 'cg-queue-1', turn: { id: 'turn-active', status: 'completed', items: [] } });
  for (let i = 0; i < 50 && f.cgFake.calls.filter((call) => call[0] === 'startTurn').length <= startsBefore; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const startsAfter = f.cgFake.calls.filter((call) => call[0] === 'startTurn');
  assert.equal(startsAfter.length, startsBefore + 1);
  assert.equal(startsAfter.at(-1)[1].text, '回答中发的追问');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const afterDrain = await client.rpc('thread/open', { threadId: 'cg-queue-1', metaSource: 'chatgpt' });
  assert.deepEqual(afterDrain.queuedMessages, []);
});

test('ChatGPT turn/send auto-queues when the remote page is still generating after restart', async t => {
  const f = await fixture(t);
  const client = await f.connect();
  f.cgFake.threads.set('cg-autoqueue', {
    meta: { id: 'cg-autoqueue', title: '自动排队', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 5000 },
    turns: [],
  });
  await client.rpc('thread/open', { threadId: 'cg-autoqueue', metaSource: 'chatgpt' });
  f.cgFake.generating.add('cg-autoqueue');
  const startsBefore = f.cgFake.calls.filter((call) => call[0] === 'startTurn').length;
  const queued = await client.rpc('turn/send', {
    threadId: 'cg-autoqueue', chatSource: 'chatgpt', text: '页面仍在生成时的补充', clientMessageId: 'autoq-1', model: 'auto',
  });
  assert.equal(queued.queued, true);
  assert.equal(queued.queuedMessage.text, '页面仍在生成时的补充');
  assert.equal(f.cgFake.calls.filter((call) => call[0] === 'startTurn').length, startsBefore, 'busy detection must queue instead of starting a second turn');
  const persisted = JSON.parse(await readFile(path.join(f.root, '.data', 'chatgpt-queue.json'), 'utf8'));
  assert.equal(persisted[0].id, 'autoq-1');
  f.cgFake.generating.delete('cg-autoqueue');
  for (let i = 0; i < 100 && f.cgFake.calls.filter((call) => call[0] === 'startTurn').length <= startsBefore; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const starts = f.cgFake.calls.filter((call) => call[0] === 'startTurn');
  assert.equal(starts.length, startsBefore + 1);
  assert.equal(starts.at(-1)[1].text, '页面仍在生成时的补充');
});

test('ChatGPT queue recovers uncertain sends after restart and skips a failed head to send the next message', async t => {
  const f = await fixture(t, {
    preloadChatQueue: [
      {
        id: 'queue-crashed',
        threadId: 'cg-recover-queue',
        displayText: '发送中服务重启',
        params: { threadId: 'cg-recover-queue', clientMessageId: 'queue-crashed', chatSource: 'chatgpt', text: '发送中服务重启', model: 'auto' },
        status: 'sending',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'queue-next',
        threadId: 'cg-recover-queue',
        displayText: '重启后继续发送',
        params: { threadId: 'cg-recover-queue', clientMessageId: 'queue-next', chatSource: 'chatgpt', text: '重启后继续发送', model: 'auto' },
        status: 'queued',
        createdAt: 2,
        updatedAt: 2,
      },
    ],
  });
  f.cgFake.threads.set('cg-recover-queue', {
    meta: { id: 'cg-recover-queue', title: '排队恢复', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 5000 },
    turns: [],
  });
  const client = await f.connect();
  await client.rpc('thread/open', { threadId: 'cg-recover-queue', metaSource: 'chatgpt' });
  for (let i = 0; i < 80 && !f.cgFake.calls.some((call) => call[0] === 'startTurn' && call[1].text === '重启后继续发送'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const starts = f.cgFake.calls.filter((call) => call[0] === 'startTurn');
  assert.deepEqual(starts.map((call) => call[1].text), ['重启后继续发送']);
  const opened = await client.rpc('thread/open', { threadId: 'cg-recover-queue', metaSource: 'chatgpt' });
  assert.deepEqual(opened.queuedMessages.map((item) => [item.text, item.status]), [['发送中服务重启', 'failed']]);
  assert.match(opened.queuedMessages[0].error, /状态无法确认/);
});

test('ChatGPT project route is lazily resolved for old cached threads opened before chatgpt/list', async t => {
  const f = await fixture(t);
  f.cgFake.projects = [{
    id: 'g-p-legacy', name: '旧缓存项目', description: '', emoji: '📁',
    shortUrl: 'g-p-legacy-project-route', archived: false, starred: false,
  }];
  f.cgFake.threads.set('cg-legacy-project', {
    meta: {
      id: 'cg-legacy-project', title: '旧缓存项目会话', kind: 'chat', chatSource: 'chatgpt',
      archived: false, updatedAt: 3000, gizmoId: 'g-p-legacy',
    },
    turns: [],
  });
  const client = await f.connect();
  const opened = await client.rpc('thread/open', { threadId: 'cg-legacy-project', metaSource: 'chatgpt' });
  assert.equal(opened.meta.projectRoute, 'g-p-legacy-project-route');
  await client.rpc('turn/send', {
    threadId: 'cg-legacy-project', chatSource: 'chatgpt', text: '旧缓存继续',
    model: 'auto', clientMessageId: 'msg-legacy-route',
  });
  assert.ok(f.cgFake.calls.some((call) =>
    call[0] === 'startTurn' && call[1].text === '旧缓存继续' && call[1].projectRoute === 'g-p-legacy-project-route'));
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test('ChatGPT history opens only the newest turn and pages older turns in batches of 5 without refetching through thread/open', async t => {
  const f = await fixture(t);
  const turns = Array.from({ length: 45 }, (_, index) => ({
    id: `cg-turn-${index}`,
    status: 'completed',
    items: [
      { id: `cg-u-${index}`, type: 'userMessage', content: [{ type: 'text', text: `问题 ${index}` }] },
      { id: `cg-a-${index}`, type: 'agentMessage', text: `回答 ${index}` },
    ],
  }));
  f.cgFake.threads.set('cg-long', {
    meta: { id: 'cg-long', title: '超长会话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 9000 },
    turns,
  });
  const client = await f.connect();
  const list = await client.rpc('chatgpt/list');
  assert.ok(list.threads.some(thread => thread.id === 'cg-long'));
  const first = await client.rpc('thread/open', { threadId: 'cg-long', metaSource: 'chatgpt' });
  assert.deepEqual(first.thread.turns.map(turn => turn.id), ['cg-turn-44']);
  assert.equal(first.nextCursor, '44');
  let cursor = first.nextCursor;
  while (cursor) {
    const end = Number(cursor);
    const start = Math.max(0, end - 5);
    const page = await client.rpc('thread/more', { threadId: 'cg-long', cursor });
    assert.deepEqual(page.thread.turns.map(turn => turn.id), turns.slice(start, end).map(turn => turn.id));
    cursor = page.nextCursor;
    assert.equal(cursor, start > 0 ? String(start) : null);
  }
  await assert.rejects(client.rpc('thread/more', { threadId: 'cg-long', cursor: 'not-a-number' }), /历史分页参数无效/);
});

test('ChatGPT history pages older turns by character budget instead of a fixed turn count', async t => {
  const f = await fixture(t);
  const longTurn = (index, size) => ({
    id: `cg-turn-${index}`,
    status: 'completed',
    items: [
      { id: `cg-u-${index}`, type: 'userMessage', content: [{ type: 'text', text: '问'.repeat(size) }] },
      { id: `cg-a-${index}`, type: 'agentMessage', text: '答'.repeat(size) },
    ],
  });
  const turns = Array.from({ length: 7 }, (_, index) => longTurn(index, 3000));
  f.cgFake.threads.set('cg-long-chars', {
    meta: { id: 'cg-long-chars', title: '长消息会话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 9000 },
    turns,
  });
  const client = await f.connect();
  const first = await client.rpc('thread/open', { threadId: 'cg-long-chars', metaSource: 'chatgpt' });
  assert.deepEqual(first.thread.turns.map(turn => turn.id), ['cg-turn-6']);
  assert.equal(first.nextCursor, '6');
  const page1 = await client.rpc('thread/more', { threadId: 'cg-long-chars', cursor: '6' });
  assert.deepEqual(page1.thread.turns.map(turn => turn.id), ['cg-turn-4', 'cg-turn-5']);
  assert.equal(page1.nextCursor, '4');
  const page2 = await client.rpc('thread/more', { threadId: 'cg-long-chars', cursor: '4' });
  assert.deepEqual(page2.thread.turns.map(turn => turn.id), ['cg-turn-2', 'cg-turn-3']);
  assert.equal(page2.nextCursor, '2');
  const page3 = await client.rpc('thread/more', { threadId: 'cg-long-chars', cursor: '2' });
  assert.deepEqual(page3.thread.turns.map(turn => turn.id), ['cg-turn-0', 'cg-turn-1']);
  assert.equal(page3.nextCursor, null);

  const huge = [longTurn(0, 100), longTurn(1, 30000), longTurn(2, 100)];
  f.cgFake.threads.set('cg-huge-turn', {
    meta: { id: 'cg-huge-turn', title: '单轮超大', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 9000 },
    turns: huge,
  });
  const hugeOpen = await client.rpc('thread/open', { threadId: 'cg-huge-turn', metaSource: 'chatgpt' });
  assert.deepEqual(hugeOpen.thread.turns.map(turn => turn.id), ['cg-turn-2']);
  const hugePage = await client.rpc('thread/more', { threadId: 'cg-huge-turn', cursor: '2' });
  assert.deepEqual(hugePage.thread.turns.map(turn => turn.id), ['cg-turn-1']);
  assert.equal(hugePage.nextCursor, '1');
});

test('ChatGPT draft handoff only removes the matching draft and never returns null conversationId on failure', async t => {
  class MultiDraftBridge extends FakeChatGptBridge {
    startTurn(params) {
      const events = params.onEvent;
      if (params.text === 'FAIL_NO_ID') {
        const err = Object.assign(new Error('ChatGPT 未返回会话编号'), { code: 'CHATGPT_NO_CONVERSATION_ID' });
        return {
          turnId: 'cg-fail',
          readyPromise: Promise.reject(err),
          promise: Promise.resolve().then(() => {
            events('error', { threadId: params.draftId, turnId: 'cg-fail', willRetry: false, error: { message: err.message } });
          }),
        };
      }
      const realId = 'cg-real-draft-hd-1';
      const turnId = 'cg-hd-turn';
      const meta = { id: realId, title: '草稿A真实标题', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: Date.now() };
      const userItems = [{ id: 'u-hd', type: 'userMessage', content: [{ type: 'text', text: params.displayText }] }];
      this.threads.set(realId, { meta, turns: [] });
      return {
        turnId,
        readyPromise: Promise.resolve({ conversationId: realId, turnId, meta, items: userItems, completedBeforeReturn: false }),
        promise: Promise.resolve().then(async () => {
          events('chat/thread/started', { threadId: realId, draftId: params.draftId, turnId, meta, items: userItems });
          await new Promise((r) => setTimeout(r, 20));
          events('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'a-hd', delta: '第一段 ' });
          events('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'a-hd', delta: '第二段' });
          events('turn/completed', { threadId: realId, turn: { id: turnId, status: 'completed', items: [...userItems, { id: 'a-hd', type: 'agentMessage', text: '第一段 第二段' }] } });
        }),
      };
    }
  }
  const f = await fixture(t, { chatgptBridge: new MultiDraftBridge() });
  const client = await f.connect();
  const dA = await client.rpc('thread/create', { kind: 'chat', chatSource: 'chatgpt', model: 'auto' });
  const dB = await client.rpc('thread/create', { kind: 'chat', chatSource: 'chatgpt', model: 'auto' });
  assert.notEqual(dA.thread.id, dB.thread.id);

  const eventThreadIds = [];
  client.notifications.on('codex/event', (ev) => {
    const p = ev?.params || {};
    if (ev?.method === 'turn/started' || ev?.method === 'item/agentMessage/delta' || ev?.method === 'turn/completed') {
      eventThreadIds.push({ method: ev.method, threadId: p.threadId, draftId: p.draftId || null });
    }
  });

  const resA = await client.rpc('turn/send', { threadId: dA.thread.id, chatSource: 'chatgpt', text: '草稿A第一句', clientMessageId: 'mA' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(resA.conversationId, 'cg-real-draft-hd-1');
  assert.equal(resA.replacedDraftId, dA.thread.id);

  // Unrelated draft B must still exist and open as draft
  const openB = await client.rpc('thread/open', { threadId: dB.thread.id, metaSource: 'chatgpt' });
  assert.equal(openB.meta.draft, true);

  // Every post-start stream event went to real id, never to old draft id or null
  assert.ok(eventThreadIds.some((e) => e.method === 'turn/started' && e.threadId === 'cg-real-draft-hd-1' && e.draftId === dA.thread.id));
  assert.ok(eventThreadIds.some((e) => e.method === 'item/agentMessage/delta' && e.threadId === 'cg-real-draft-hd-1'));
  assert.equal(eventThreadIds.some((e) => !e.threadId), false);

  // Bridge returning null conversationId or rejecting readyPromise surfaces an explicit RPC error
  const dC = await client.rpc('thread/create', { kind: 'chat', chatSource: 'chatgpt', model: 'auto' });
  await assert.rejects(
    client.rpc('turn/send', { threadId: dC.thread.id, chatSource: 'chatgpt', text: 'FAIL_NO_ID', clientMessageId: 'mFail' }),
    /未返回会话编号|NO_CONVERSATION|ChatGPT/,
  );
});

function questionMessage(id = 'call_1') {
  return {
    id, type: 'agentMessage', text: '选择格式\n- 表格\n- 摘要', phase: 'final_answer',
    questions: [{ title: '选择格式', options: ['表格', '摘要'] }, { title: '补充要求', options: null }],
  };
}
function answerGroup(request) {
  return { requestId: request.id, result: { answers: Object.fromEntries(
    request.params.questions.map((q, i) => [q.id, { answers: [i ? '保留中文' : '摘要'] }])) } };
}

test('message questions are not plain text: active answers steer the exact turn once and do not call respond', async t => {
  const f = await fixture(t), client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const turn = { id: 'turn-now', status: 'inProgress', items: [] }, item = questionMessage();
  const send = (method, params) => f.backend.emit('notification', { method, params: { threadId: thread.id, ...params } });
  send('turn/started', { turn });
  send('item/started', { turnId: turn.id, item });
  send('item/completed', { turnId: turn.id, item });
  const { pendingRequests } = await client.rpc('bootstrap');
  assert.equal(pendingRequests.length, 1);
  const [question] = pendingRequests;
  assert.deepEqual(question.params.questions[0].options.map(o => o.label), ['表格', '摘要']);
  assert.equal(question.params.questions[1].id, JSON.stringify(['request_user_input_async', item.id, 1]));
  const params = answerGroup(question);
  await assert.rejects(client.rpc('request/respond', { requestId: question.id, result: { answers: {} } }), /请回答/);
  await client.rpc('request/respond', params);
  await assert.rejects(client.rpc('request/respond', params), { code: 'REQUEST_EXPIRED' });
  assert.equal(f.backend.answers.length, 0);
  const steers = f.backend.calls.filter(c => c.method === 'turn/steer');
  assert.equal(steers.length, 1);
  const p = steers[0].params;
  assert.equal(p.expectedTurnId, turn.id);
  assert.equal(p.threadId, thread.id);
  assert.deepEqual(JSON.parse(p.input[0].text.split('\n')[1]), [
    { questionItemId: JSON.stringify(['request_user_input_async', item.id, 0]), question: '选择格式', answer: '摘要' },
    { questionItemId: JSON.stringify(['request_user_input_async', item.id, 1]), question: '补充要求', answer: '保留中文' },
  ]);
  send('turn/completed', { turn: { ...turn, status: 'completed', items: [item] } });
  assert.deepEqual((await client.rpc('bootstrap')).pendingRequests, []);
  assert.equal(f.backend.calls.filter(c => c.method === 'turn/start').length, 0);
});

test('message questions restore on reopen and answer a completed turn with a single normal follow-up', async t => {
  const f = await fixture(t), client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const turn = { id: 'finished', status: 'completed', items: [questionMessage()] };
  f.backend.threads.get(thread.id).turns = [turn];
  const { pendingRequests } = await client.rpc('thread/open', { threadId: thread.id });
  assert.equal(pendingRequests.length, 1);
  const peer = await f.connect();
  assert.equal((await peer.rpc('thread/open', { threadId: thread.id })).pendingRequests[0].id, pendingRequests[0].id);
  const params = answerGroup(pendingRequests[0]);
  const result = await peer.rpc('request/respond', { ...params, options: { model: 'new-model', effort: 'medium', fast: true, mode: 'plan' } });
  assert.ok(result.turn.id);
  await assert.rejects(client.rpc('request/respond', params), { code: 'REQUEST_EXPIRED' });
  const starts = f.backend.calls.filter(c => c.method === 'turn/start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.model, 'new-model');
  assert.equal(starts[0].params.serviceTierForTurn, 'priority');
  assert.equal(starts[0].params.collaborationMode.mode, 'plan');
  assert.match(starts[0].params.input[0].text, /^<send_user_message_question_reply>\n.*摘要.*\n<\/send_user_message_question_reply>$/);
  assert.deepEqual((await client.rpc('thread/open', { threadId: thread.id })).pendingRequests, []);
});

test('chat answers use backend IDs and an interrupted question never opens a new turn', async t => {
  const f = await fixture(t), client = await f.connect();
  const { thread } = await client.rpc('thread/create', { kind: 'chat' });
  const { turn } = await client.rpc('turn/send', { threadId: thread.id, text: 'hello', clientMessageId: 'chat-question' });
  const id = f.backend.calls.find(c => c.method === 'turn/start').params.threadId;
  const emit = (method, data) => f.backend.emit('notification', { method, params: { threadId: id, ...data } });
  emit('item/completed', { turnId: turn.id, item: questionMessage() });
  const [q] = (await client.rpc('bootstrap')).pendingRequests;
  assert.equal(q.params.threadId, thread.id);
  await client.rpc('request/respond', answerGroup(q));
  assert.equal(f.backend.calls.find(c => c.method === 'turn/steer').params.threadId, id);
  emit('item/completed', { turnId: turn.id, item: questionMessage('call_2') });
  const [q2] = (await client.rpc('bootstrap')).pendingRequests;
  emit('turn/completed', { turn: { ...turn, status: 'interrupted' } });
  await assert.rejects(client.rpc('request/respond', answerGroup(q2)), { code: 'REQUEST_EXPIRED' });
  assert.equal(f.backend.calls.filter(c => c.method === 'turn/start').length, 1);
});

test('an RPC question takes priority over an agent message for the same item', async t => {
  const f = await fixture(t), client = await f.connect();
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const item = questionMessage(), threadId = thread.id, turnId = 'mixed';
  f.backend.emit('notification', { method: 'item/completed', params: { threadId, turnId, item } });
  f.backend.emit('request', { id: 424, method: 'item/tool/requestUserInput', params: {
    threadId, turnId, itemId: item.id, isBlocking: true, questions: [{ id: 'rpc', question: '选择格式', options: [{ label: '表格' }] }],
  } });
  const { pendingRequests } = await client.rpc('bootstrap');
  assert.equal(pendingRequests.length, 1);
  await client.rpc('request/respond', { requestId: pendingRequests[0].id, result: { answers: { rpc: { answers: ['表格'] } } } });
  assert.equal(f.backend.answers.at(-1).id, 424);
  assert.ok(!f.backend.calls.some(c => c.method === 'turn/steer' || c.method === 'turn/start'));
});

test('history refresh replaces a stale Pocket title with the latest Codex thread name', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  f.backend.threads.get('desktop-1').name = 'Renamed desktop task';
  f.backend.threads.get('desktop-1').updatedAt = 1002;
  const synced = await client.rpc('history/sync');
  assert.equal(synced.threads.find(thread => thread.id === 'desktop-1').title, 'Renamed desktop task');
  assert.equal((await client.rpc('thread/open', { threadId: 'desktop-1' })).meta.title, 'Renamed desktop task');
});

test('thread name notifications update Pocket metadata and persisted titles', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect(); await client.rpc('bootstrap');
  const { thread } = await client.rpc('thread/create', { workspaceId: 'default' });
  const changed = client.event('threads/changed');
  f.backend.emit('notification', { method: 'thread/name/updated', params: { threadId: thread.id, threadName: 'Generated title' } });
  assert.equal((await changed).threads.find(item => item.id === thread.id).title, 'Generated title');
  assert.equal((await client.rpc('thread/open', { threadId: thread.id })).meta.title, 'Generated title');
  const saved = JSON.parse(await readFile(path.join(f.root, '.data', 'threads.json'), 'utf8'));
  assert.equal(saved.find(item => item.id === thread.id).title, 'Generated title');
});

test('thread/open and history metadata prefer live Codex thread name over stale threads.json title', async t => {
  const f = await fixture(t, { historyEnabled: true }); const client = await f.connect();
  await client.rpc('history/sync');
  await client.rpc('thread/continue', { threadId: 'desktop-1', mode: 'resume', confirmDesktopIdle: true });
  await client.rpc('thread/rename', { threadId: 'desktop-1', name: 'Old cached title' });
  // Simulate external rename on Desktop without thread/name/updated reaching an older session cache
  f.backend.threads.get('desktop-1').name = 'External new title';
  f.backend.threads.get('desktop-1').updatedAt = 1005;
  const opened = await client.rpc('thread/open', { threadId: 'desktop-1' });
  assert.equal(opened.meta.title, 'External new title');
  f.backend.threads.get('desktop-1').name = 'Renamed via notify';
  f.backend.emit('notification', { method: 'thread/name/updated', params: { threadId: 'desktop-1', threadName: 'Renamed via notify' } });
  const boot = await client.rpc('bootstrap');
  assert.equal(boot.threads.find(x => x.id === 'desktop-1').title, 'Renamed via notify');
});

test('Codex thread sections list, create, rename, move, reorder, protect Pinned and delete through native backend protocol', async t => {
  const f = await fixture(t, { historyEnabled: true });
  f.backend.sections.push(
    { id: 'sec-pinned', name: 'Pinned', appearance: null },
    { id: 'sec-a', name: 'A-记忆系统', appearance: null },
    { id: 'sec-b', name: 'B-API管理', appearance: null },
  );
  f.backend.threads.get('desktop-1').section = f.backend.sections[1];
  const client = await f.connect();
  const boot = await client.rpc('bootstrap');
  assert.equal(boot.sectionsSupported, true);
  assert.deepEqual(boot.sections.map(section => section.id), ['sec-pinned', 'sec-a', 'sec-b']);
  assert.equal(boot.threads.find(thread => thread.id === 'desktop-1').section.id, 'sec-a');

  const created = await client.rpc('sections/create', { name: '  C-本机优化\n ' });
  assert.equal(created.section.name, 'C-本机优化');
  await assert.rejects(client.rpc('sections/create', { name: 'a-记忆系统' }), { code: 'SECTION_EXISTS' });
  await assert.rejects(client.rpc('sections/create', { name: '   ' }), { code: 'INVALID_SECTION_NAME' });

  const renamed = await client.rpc('sections/update', { sectionId: created.section.id, name: 'C-本地工具优化' });
  assert.equal(renamed.section.name, 'C-本地工具优化');

  const moveNotice = client.event('sections/changed');
  const moved = await client.rpc('thread/section/move', { threadId: 'desktop-1', sectionId: created.section.id });
  assert.equal(moved.sectionId, created.section.id);
  await moveNotice;
  const afterMove = await client.rpc('history/sync');
  assert.equal(afterMove.threads.find(thread => thread.id === 'desktop-1').section.name, 'C-本地工具优化');
  assert.equal(f.backend.threads.get('desktop-1').section.id, created.section.id);

  const reordered = await client.rpc('sections/reorder', { sectionIds: [created.section.id, 'sec-b', 'sec-a'] });
  assert.deepEqual(reordered.sections.map(section => section.id), [created.section.id, 'sec-b', 'sec-a', 'sec-pinned']);

  await assert.rejects(client.rpc('sections/delete', { sectionId: 'sec-pinned' }), { code: 'PROTECTED_SECTION' });
  await assert.rejects(client.rpc('sections/update', { sectionId: 'sec-pinned', name: '不能改名' }), { code: 'PROTECTED_SECTION' });
  assert.deepEqual(await client.rpc('sections/delete', { sectionId: created.section.id }), { deleted: true });
  assert.equal(f.backend.threads.get('desktop-1').section, null);
  const afterDelete = await client.rpc('bootstrap');
  assert.equal(afterDelete.threads.find(thread => thread.id === 'desktop-1').section, null);
  assert.ok(!afterDelete.sections.some(section => section.id === created.section.id));

  await assert.rejects(client.rpc('thread/section/move', { threadId: 'desktop-1', sectionId: 'missing-section' }), { code: 'SECTION_NOT_FOUND' });
  await assert.rejects(client.rpc('thread/section/move', { threadId: 'missing-thread', sectionId: null }), { code: 'NOT_FOUND' });

  const unsectioned = await client.rpc('thread/section/move', { threadId: 'desktop-1', sectionId: null });
  assert.equal(unsectioned.sectionId, null);
});

test('external thread/section/changed notifications update Pocket grouping and old backends keep sections hidden', async t => {
  const f = await fixture(t, { historyEnabled: true });
  f.backend.sections.push({ id: 'sec-1', name: '外部同步分区', appearance: null });
  const client = await f.connect();
  await client.rpc('bootstrap');
  const changed = client.event('threads/changed');
  f.backend.threads.get('desktop-1').section = f.backend.sections[0];
  f.backend.emit('notification', { method: 'thread/section/changed', params: { threadId: 'desktop-1', sectionId: 'sec-1' } });
  await changed;
  await new Promise(resolve => setTimeout(resolve, 60));
  const synced = await client.rpc('history/sync');
  assert.equal(synced.threads.find(thread => thread.id === 'desktop-1').section.id, 'sec-1');

  f.backend.sectionUnsupported = true;
  await client.rpc('history/sync');
  const boot = await client.rpc('bootstrap');
  assert.equal(boot.sectionsSupported, false);
  assert.deepEqual(boot.sections, []);
  await assert.rejects(client.rpc('thread/section/move', { threadId: 'desktop-1', sectionId: 'sec-1' }), { code: 'SECTIONS_UNSUPPORTED' });
});
