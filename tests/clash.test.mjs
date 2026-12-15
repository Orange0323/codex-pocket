import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClashClient } from '../lib/clash.mjs';

async function fixture(t, options = {}) {
  const pipe = `\\\\.\\pipe\\codex-pocket-test-${process.pid}-${randomUUID()}`;
  let folder;
  const endpoint = process.platform === 'win32' ? pipe : path.join(folder = await mkdtemp(path.join(tmpdir(), 'codex-pocket-clash-')), 'controller.sock');
  const state = { selected: '节点 A', wrongType: false, rejectWrite: false, staleRead: false, malformed: false, oversized: false, hang: false, calls: [], ...options };
  const group = () => ({ name: 'CODEX-Pocket', type: state.wrongType ? 'URLTest' : 'Selector', now: state.selected, all: ['节点 A', '节点 B / 🇭🇰', 'DIRECT', 'GLOBAL', '自动选择', 'missing', '节点 A', ...(state.auto ? ['CODEX-Pocket-Auto'] : [])], testUrl: 'https://PRIVATE_URL_CANARY', secret: 'PRIVATE_SECRET_CANARY' });
  const proxies = () => ({
    'CODEX-Pocket': group(),
    '节点 A': { name: '节点 A', type: 'Shadowsocks', alive: true, history: [{ time: 'old', delay: 200 }, { time: 'now', delay: 42 }], password: 'PRIVATE_PASSWORD_CANARY', server: 'PRIVATE_HOST_CANARY', 'provider-name': 'PRIVATE_PROVIDER_CANARY' },
    '节点 B / 🇭🇰': { type: 'Trojan', alive: false, history: [{ delay: 0 }], extra: { 'https://PRIVATE_URL_CANARY': [] } },
    DIRECT: { type: 'Direct' },
    GLOBAL: { type: 'Selector', all: ['节点 A'] },
    '自动选择': { type: 'URLTest', all: ['节点 A'] },
    'CODEX-Pocket-Auto': { type: 'URLTest', all: state.autoMembers || ['节点 A', '节点 B / 🇭🇰'], now: '节点 A', testUrl: 'https://PRIVATE_URL_CANARY' },
    '不在专用组': { type: 'WireGuard' },
  });
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    state.calls.push({ method: req.method, path: req.url, body });
    if (state.hang) return;
    if (state.oversized) { res.end(JSON.stringify({ data: 'X'.repeat(5000) })); return; }
    if (state.malformed) { res.end('invalid-json PRIVATE_JSON_CANARY'); return; }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/configs') res.end(JSON.stringify({ mode: 'rule', secret: 'PRIVATE_CONFIG_CANARY', externalController: 'PRIVATE_ENDPOINT_CANARY' }));
    else if (req.url === '/proxies') res.end(JSON.stringify({ proxies: proxies(), providers: 'PRIVATE_SUBSCRIPTION_CANARY' }));
    else if (req.url === '/proxies/CODEX-Pocket' && req.method === 'GET') res.end(JSON.stringify(group()));
    else if (req.url === '/proxies/CODEX-Pocket' && req.method === 'PUT') {
      if (state.rejectWrite) { res.writeHead(500); res.end(JSON.stringify({ message: 'PRIVATE_API_ERROR_CANARY' })); return; }
      if (!state.staleRead) state.selected = JSON.parse(body).name;
      res.writeHead(204); res.end();
    } else { res.writeHead(404); res.end('{}'); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    if (folder) {
      const target = path.resolve(folder);
      assert.equal(path.dirname(target), path.resolve(tmpdir()));
      assert.ok(path.basename(target).startsWith('codex-pocket-clash-'));
      await rm(target, { recursive: true, force: true });
    }
  });
  const transport = process.platform === 'win32' ? http.request : (requestOptions, callback) => http.request({ ...requestOptions, socketPath: endpoint }, callback);
  const client = new ClashClient({ pipe, enabled: true, transport, timeoutMs: 500, ...options.clientOptions });
  return { client, state };
}

test('disabled client makes no controller requests and rejects selections', async () => {
  const client = new ClashClient();
  assert.deepEqual(await client.status(), { enabled: false, available: false, mode: null, group: 'CODEX-Pocket', current: null, nodes: [] });
  await assert.rejects(client.select('anything'), { code: 'CLASH_DISABLED' });
});

test('configuration only permits local named pipes and the dedicated group', () => {
  for (const pipe of ['http://127.0.0.1:9090', 'https://evil.example', '\\\\other-host\\pipe\\mihomo', 'C:\\controller', '\\\\.\\pipe\\nested\\mihomo']) {
    assert.throws(() => new ClashClient({ pipe }), { code: 'CLASH_CONFIG' });
  }
  for (const group of ['GLOBAL', 'DIRECT', 'AnotherGroup', '../configs']) assert.throws(() => new ClashClient({ group }), { code: 'CLASH_CONFIG' });
});

test('status exposes only real dedicated members and sanitized fields', async t => {
  const { client } = await fixture(t);
  const status = await client.status();
  assert.deepEqual(status, { enabled: true, available: true, mode: 'rule', group: 'CODEX-Pocket', current: '节点 A', nodes: [{ name: '节点 A', type: 'Shadowsocks', alive: true, delay: 42 }, { name: '节点 B / 🇭🇰', type: 'Trojan', alive: false, delay: 0 }] });
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_|password|secret|provider|socketPath|subscribe/i);
});

test('selection is written only to the dedicated group and read back', async t => {
  const { client, state } = await fixture(t);
  const result = await client.select('节点 B / 🇭🇰');
  assert.equal(result.current, '节点 B / 🇭🇰');
  assert.deepEqual(state.calls.filter(c => c.method === 'PUT'), [{ method: 'PUT', path: '/proxies/CODEX-Pocket', body: JSON.stringify({ name: '节点 B / 🇭🇰' }) }]);
  const writeIndex = state.calls.findIndex(c => c.method === 'PUT');
  assert.ok(state.calls.slice(writeIndex + 1).some(c => c.method === 'GET' && c.path === '/proxies/CODEX-Pocket'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test('unknown nodes, builtins and nested strategy groups never reach PUT', async t => {
  const { client, state } = await fixture(t);
  for (const name of ['not-a-node', '不在专用组', 'DIRECT', 'GLOBAL', '自动选择', 'https://evil.example', 'name\nattack']) {
    await assert.rejects(client.select(name), { code: 'CLASH_NODE_INVALID' });
  }
  assert.equal(state.calls.filter(c => c.method === 'PUT').length, 0);
});

test('only the dedicated automatic group can be selected and exposes its current leaf', async t => {
  const { client, state } = await fixture(t, { auto: true });
  const status = await client.select('CODEX-Pocket-Auto');
  assert.equal(status.current, 'CODEX-Pocket-Auto');
  assert.deepEqual(status.nodes[0], { name: 'CODEX-Pocket-Auto', type: 'URLTest', candidateCount: 2, activeNode: '节点 A' });
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_/);
  assert.equal(state.calls.filter(call => call.method === 'PUT').length, 1);
  state.autoMembers = ['节点 A', '自动选择'];
  await assert.rejects(client.select('CODEX-Pocket-Auto'), { code: 'CLASH_NODE_INVALID' });
  assert.equal(state.calls.filter(call => call.method === 'PUT').length, 1);
});

test('wrong group type and unconfirmed writes fail safely', async t => {
  const wrong = await fixture(t, { wrongType: true });
  assert.equal((await wrong.client.status()).available, false);
  await assert.rejects(wrong.client.select('节点 A'), { code: 'CLASH_GROUP_TYPE' });
  assert.equal(wrong.state.calls.filter(c => c.method === 'PUT').length, 0);
  const stale = await fixture(t, { staleRead: true });
  await assert.rejects(stale.client.select('节点 B / 🇭🇰'), { code: 'CLASH_SELECTION_UNCONFIRMED' });
});

test('controller errors and invalid bodies never leak raw API content', async t => {
  const failed = await fixture(t, { rejectWrite: true });
  await assert.rejects(failed.client.select('节点 B / 🇭🇰'), failure => failure.code === 'CLASH_API_ERROR' && !failure.message.includes('PRIVATE_'));
  const invalid = await fixture(t, { malformed: true });
  const status = await invalid.client.status();
  assert.equal(status.available, false);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_/);
});

test('response size and absolute request deadlines are bounded', async t => {
  const large = await fixture(t, { oversized: true, clientOptions: { maxResponseBytes: 1024 } });
  const largeStatus = await large.client.status();
  assert.equal(largeStatus.available, false);
  assert.match(largeStatus.error, /超过限制/);
  const slow = await fixture(t, { hang: true, clientOptions: { timeoutMs: 40 } });
  const start = Date.now();
  await assert.rejects(slow.client.select('节点 A'), { code: 'CLASH_TIMEOUT' });
  assert.ok(Date.now() - start < 1000);
});

test('overlapping selections are rejected instead of racing a read-after-write', async t => {
  const { client } = await fixture(t);
  const first = client.select('节点 B / 🇭🇰');
  await assert.rejects(client.select('节点 A'), { code: 'CLASH_BUSY' });
  assert.equal((await first).current, '节点 B / 🇭🇰');
});
