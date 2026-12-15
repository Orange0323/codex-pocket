import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { AppServer } from '../lib/appserver.mjs';

const fixture = `
import readline from 'node:readline';
let initialized = false;
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => process.exit(0));
lines.on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    if (process.env.FAKE_MODE === 'hang') return;
    if (process.env.FAKE_MODE === 'denied') {
      process.stderr.write('Permission denied token=PRIVATE_CANARY bearer PRIVATE_CANARY');
      process.exit(5);
    }
    send({ id: m.id, result: { client: m.params.clientInfo, experimental: m.params.capabilities.experimentalApi } });
  } else if (m.method === 'initialized') initialized = true;
  else if (m.method === 'echo') send({ id: m.id, result: { initialized, value: m.params } });
  else if (m.method === 'huge') send({ id: m.id, result: { value: 'x'.repeat((m.params.megabytes || 33) * 1024 * 1024) } });
  else if (m.method === 'events') {
    process.stdout.write('bad json\\nnull\\n[]\\n');
    send({ method: 'turn/started', params: { threadId: 't1' } });
    send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: 't1' } });
    send({ id: m.id, result: {} });
  } else if (m.id === 'approval-1') send({ method: 'approved', params: m.result });
  else if (m.error) send({ method: 'request/rejected', params: m.error });
  else if (m.method === 'failure') send({ id: m.id, error: { code: -123, message: 'test failure' } });
  else if (m.method === 'exit') process.exit(7);
  else if (m.method === 'environment') send({ id: m.id, result: {
    proxy: process.env.HTTPS_PROXY,
    noProxy: process.env.NO_PROXY,
    hasGatewayPassword: Object.hasOwn(process.env, 'POCKET_PASSWORD')
  } });
});
`;

async function withServer(t, options = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'codex-pocket-adapter-'));
  const file = path.join(folder, 'fake.mjs');
  await writeFile(file, fixture);
  const server = new AppServer({ codexBin: file, cwd: folder, ...options });
  t.after(async () => {
    await server.close();
    const target = path.resolve(folder);
    assert.equal(path.dirname(target), path.resolve(tmpdir()));
    assert.ok(path.basename(target).startsWith('codex-pocket-adapter-'));
    await rm(target, { recursive: true, force: true });
  });
  return server;
}

test('initializes once before other requests and handles concurrent requests', async t => {
  const server = await withServer(t);
  const a = server.start();
  const b = server.start();
  assert.equal(a, b);
  await a;
  assert.equal(server.connected, true);
  const values = await Promise.all([server.request('echo', { text: '你好' }), server.request('echo', { count: 2 })]);
  assert.deepEqual(values, [{ initialized: true, value: { text: '你好' } }, { initialized: true, value: { count: 2 } }]);
});

test('forwards notifications and server requests; malformed output is ignored', async t => {
  const server = await withServer(t);
  await server.start();
  const notification = once(server, 'notification');
  const request = once(server, 'request');
  await server.request('events');
  assert.deepEqual((await notification)[0], { method: 'turn/started', params: { threadId: 't1' } });
  assert.equal((await request)[0].id, 'approval-1');
  const response = once(server, 'notification');
  server.respond('approval-1', { decision: 'decline' });
  assert.deepEqual((await response)[0], { method: 'approved', params: { decision: 'decline' } });
  const rejected = once(server, 'notification');
  server.respondError('unsupported', 'Unsupported method');
  assert.deepEqual((await rejected)[0], { method: 'request/rejected', params: { code: -32601, message: 'Unsupported method' } });
});

test('timeout does not retry and an explicit RPC error rejects', async t => {
  const server = await withServer(t);
  await server.start();
  await assert.rejects(server.request('never', {}, { timeoutMs: 30 }), { code: 'RPC_TIMEOUT' });
  assert.equal(server.connected, true);
  await assert.rejects(server.request('failure'), { code: -123, message: 'test failure' });
});

test('child exit rejects outstanding requests and allows explicit restart', async t => {
  const server = await withServer(t);
  await server.start();
  const blocked = assert.rejects(server.request('never'), /退出/);
  const exiting = assert.rejects(server.request('exit'), /退出/);
  await Promise.all([blocked, exiting]);
  assert.equal(server.connected, false);
  await server.start();
  assert.equal(server.connected, true);
});

test('initialization timeout closes child; stderr diagnostics do not disclose secrets', async t => {
  const hung = await withServer(t, { env: { FAKE_MODE: 'hang' }, startupTimeoutMs: 50 });
  await assert.rejects(hung.start(), /超时/);
  assert.equal(hung.connected, false);
  assert.equal(hung._child, null);
  const denied = await withServer(t, { env: { FAKE_MODE: 'denied' } });
  await assert.rejects(denied.start(), /访问权限/);
  assert.ok(!denied.lastError.includes('PRIVATE_CANARY'));
});

test('proxy is confined to child and gateway password is removed', async t => {
  const before = process.env.HTTPS_PROXY;
  const server = await withServer(t, { proxyUrl: 'http://127.0.0.1:7897', env: { POCKET_PASSWORD: 'PRIVATE_CANARY' } });
  await server.start();
  assert.deepEqual(await server.request('environment'), { proxy: 'http://127.0.0.1:7897', noProxy: 'localhost,127.0.0.1,::1', hasGatewayPassword: false });
  assert.equal(process.env.HTTPS_PROXY, before);
});

test('shell wrappers are rejected and closing rejects pending requests', async t => {
  const invalid = new AppServer({ codexBin: path.resolve('codex.cmd') });
  await assert.rejects(invalid.start(), /包装脚本/);
  const server = await withServer(t);
  await server.start();
  const pending = assert.rejects(server.request('never'), /关闭/);
  await server.close();
  await pending;
  assert.equal(server.connected, false);
});

test('oversized history response is drained without disconnecting the backend or corrupting the next response', async t => {
  const server = await withServer(t); await server.start();
  await assert.rejects(server.request('huge'), { code: 'RESPONSE_TOO_LARGE' });
  assert.equal(server.connected, true);
  assert.deepEqual(await server.request('echo', { after: 'huge-history' }), { initialized: true, value: { after: 'huge-history' } });
});

test('messages larger than the former 8 MB cap now succeed below 32 MB', async t => {
  const server = await withServer(t); await server.start();
  const result = await server.request('huge', { megabytes: 9 });
  assert.equal(result.value.length, 9 * 1024 * 1024);
  assert.equal(server.connected, true);
});
