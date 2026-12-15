// Explicit local end-to-end check; --turn performs one small model request.
import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
const localConfig = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const origin = process.argv.includes('--public') ? localConfig.publicOrigin : `http://127.0.0.1:${process.env.PORT || 8787}`;
if (!origin || (process.argv.includes('--public') && !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(origin))) throw new Error('Configure the exact public test origin first');
const password = process.env.POCKET_PASSWORD || (await readFile(new URL('../.data/access.txt', import.meta.url), 'utf8')).trim();
const login = await fetch(origin + '/api/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
if (!login.ok) throw new Error(`Login failed: ${login.status}`);
const cookie = login.headers.get('set-cookie').split(';')[0];
const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/ws', { headers: { Cookie: cookie, Origin: origin } });
const pending = new Map();
let id = 0;
let finished;
let activeThread;
let deltaCount = 0;
const completed = new Promise(resolve => { finished = resolve; });
socket.on('message', raw => {
  const m = JSON.parse(raw);
  if (Object.hasOwn(m, 'id')) {
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer);
    if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
  }
  if (m.method === 'codex/event' && m.params.params.threadId === activeThread) {
    if (m.params.method === 'item/agentMessage/delta') deltaCount++;
    if (m.params.method === 'turn/completed') finished(m.params.params.turn);
  }
});
function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(new Error(`Timeout: ${method}`)); }, 90_000);
    pending.set(key, { resolve, reject, timer });
    socket.send(JSON.stringify({ id: key, method, params }));
  });
}
await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
try {
  const b = await rpc('bootstrap');
  console.log(JSON.stringify({ backend: b.backend, loggedIn: b.account.loggedIn, modelCount: b.models.length, workspaces: b.workspaces.length }));
  if (!b.backend.connected || !b.account.loggedIn) throw new Error('Backend or account is not ready');
  const clash = await rpc('clash/status');
  console.log(JSON.stringify({ clash: { available: clash.available, mode: clash.mode, group: clash.group, current: clash.current, nodes: clash.nodes.length } }));
  if (process.argv.includes('--history') && b.threads.length) {
    const history = await rpc('thread/open', { threadId: b.threads[0].id });
    console.log(JSON.stringify({ status: history.thread.status, turns: (history.thread.turns || []).map(t => ({ status: t.status, items: (t.items || []).map(i => ({ type: i.type, length: i.text?.length || 0 })) })) }));
  }
  if (process.argv.includes('--turn')) {
    const model = b.models.find(m => m.isDefault)?.model || b.models[0]?.model;
    const created = await rpc('thread/create', { workspaceId: b.workspaces[0].id, ...(model ? { model } : {}) });
    activeThread = created.thread.id;
    const result = await rpc('turn/send', { threadId: activeThread, text: '这是连通性测试。请只回复：连接成功。不要调用任何工具，也不要访问文件或网络。', clientMessageId: crypto.randomUUID(), ...(model ? { model } : {}) });
    const timeout = setTimeout(() => finished({ status: 'timeout' }), 90_000);
    const turn = await completed;
    clearTimeout(timeout);
    if (turn.status === 'timeout') await rpc('turn/stop', { threadId: activeThread, turnId: result.turn.id });
    console.log(JSON.stringify({ turnStatus: turn.status, deltaCount, error: turn.error?.message || null }));
    const history = await rpc('thread/open', { threadId: activeThread });
    console.log(JSON.stringify({ restoredTurns: history.thread.turns?.length || 0, assistantMessages: (history.thread.turns || []).flatMap(t => t.items || []).filter(i => i.type === 'agentMessage').length }));
    if (turn.status !== 'completed') process.exitCode = 1;
  }
} finally {
  socket.close();
  for (const p of pending.values()) clearTimeout(p.timer);
  await fetch(origin + '/api/logout', { method: 'POST', headers: { Origin: origin, Cookie: cookie } });
}
