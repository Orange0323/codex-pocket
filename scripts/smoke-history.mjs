import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { AppServer } from '../lib/appserver.mjs';
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const stateFile = new URL('../.data/history-smoke.json', import.meta.url);
if (process.argv.includes('--seed')) {
  const backend = new AppServer({ codexBin: config.codexBin, cwd: process.cwd(), proxyUrl: config.proxyUrl });
  try {
    await backend.start();
    const { thread } = await backend.request('thread/start', { cwd: fileURLToPath(new URL('../workspaces/default', import.meta.url)), sandbox: 'read-only', approvalPolicy: 'on-request', serviceName: 'pocket-history-acceptance' });
    const token = 'POCKET-' + randomUUID().slice(0, 8);
    await backend.request('thread/name/set', { threadId: thread.id, name: '跨端续聊验收' });
    const done = completion(backend, thread.id);
    await backend.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `仅用于上下文验收。记住校验词 ${token}，只回复“已记住”，不要调用任何工具。` }], effort: 'low' });
    const turn = await done;
    if (turn.status !== 'completed') throw new Error('Seed turn failed: ' + turn.status);
    await writeFile(stateFile, JSON.stringify({ threadId: thread.id, token }));
    console.log(JSON.stringify({ seeded: true, threadId: thread.id }));
  } finally { await backend.close(); }
} else {
  const origin = process.argv.includes('--public') ? config.publicOrigin : 'http://127.0.0.1:' + (process.env.PORT || config.port || 8787);
  const password = process.env.POCKET_PASSWORD || (await readFile(new URL('../.data/access.txt', import.meta.url), 'utf8')).trim();
  const login = await fetch(origin + '/api/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  if (!login.ok) throw new Error('Login failed');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/ws', { headers: { Origin: origin, Cookie: cookie } });
  const pending = new Map(); let seq = 0;
  const listeners = [];
  socket.on('message', raw => { const m = JSON.parse(raw); if (Object.hasOwn(m, 'id')) { const p = pending.get(m.id); if (p) { pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } } else for (const cb of listeners) cb(m); });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout: ' + method)); }, 90000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); });
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  try {
    if (process.argv.includes('--read-catalog')) {
      const b = await rpc('bootstrap');
      if (!b.backend.connected) throw new Error(b.backend.error || 'Backend offline');
      const sample = b.threads.filter(t => t.source === 'desktop' && !t.archived).slice(0, 2);
      if (!sample.length) throw new Error('No active desktop history found to test');
      for (const { id } of sample) {
        const viewed = await rpc('thread/open', { threadId: id });
        console.log(JSON.stringify({ threadId: id, turns: viewed.thread.turns.length, bytes: Buffer.byteLength(JSON.stringify(viewed)), more: Boolean(viewed.nextCursor), readOnly: viewed.needsHandoff }));
        if (!viewed.thread.turns.length) continue;
        const details = await rpc('thread/details', { threadId: id, turnId: viewed.thread.turns.at(-1).id });
        console.log(JSON.stringify({ detailItems: details.data.length, detailBytes: Buffer.byteLength(JSON.stringify(details)), moreDetails: Boolean(details.nextCursor) }));
        if (viewed.nextCursor) {
          const older = await rpc('thread/more', { threadId: id, cursor: viewed.nextCursor });
          console.log(JSON.stringify({ olderTurns: older.thread.turns.length, olderBytes: Buffer.byteLength(JSON.stringify(older)) }));
        }
      }
      const after = await rpc('bootstrap');
      console.log(JSON.stringify({ historyCount: after.threads.length, backendOnlineAfterLongHistory: after.backend.connected, cookie30Days: /Max-Age=2592000/.test(login.headers.get('set-cookie')) }));
    } else if (process.argv.includes('--release')) {
      const seed = JSON.parse(await readFile(stateFile, 'utf8')); await rpc('bootstrap');
      await rpc('thread/continue', { threadId: seed.threadId, mode: 'resume', confirmDesktopIdle: true });
      await rpc('thread/release', { threadId: seed.threadId });
      console.log(JSON.stringify({ released: (await rpc('thread/open', { threadId: seed.threadId })).needsHandoff }));
    } else if (process.argv.includes('--idle')) {
      const b = await rpc('bootstrap'); let active = 0;
      const owned = JSON.parse(await readFile(new URL('../.data/threads.json', import.meta.url), 'utf8'));
      for (const meta of owned) { const result = await rpc('thread/open', { threadId: meta.id }); active += result.thread.turns?.some(t => t.status === 'inProgress') ? 1 : 0; }
      console.log(JSON.stringify({ activeWebTasks: active, pendingRequests: b.pendingRequests.length }));
      if (active || b.pendingRequests.length) process.exitCode = 2;
    } else {
      const seed = JSON.parse(await readFile(stateFile, 'utf8'));
      const synced = await rpc('history/sync');
      const imported = synced.threads.find(t => t.id === seed.threadId);
      if (!imported) throw new Error('Seed thread missing from history');
      const viewed = await rpc('thread/open', { threadId: seed.threadId });
      const continued = await rpc('thread/continue', { threadId: seed.threadId, mode: 'resume', confirmDesktopIdle: true });
      if (continued.thread.id !== seed.threadId) throw new Error('Thread ID changed');
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Turn timeout')), 90000);
        listeners.push(m => { if (m.method === 'codex/event' && m.params.method === 'turn/completed' && m.params.params.threadId === seed.threadId) { clearTimeout(timer); resolve(m.params.params.turn); } });
      });
      await rpc('turn/send', { threadId: seed.threadId, text: '刚才我让你记住的校验词是什么？只回复那个词，不要调用工具。', clientMessageId: randomUUID(), effort: 'low', mode: 'default' });
      const turn = await done;
      const result = await rpc('thread/open', { threadId: seed.threadId });
      const text = (result.thread.turns || []).at(-1)?.items.filter(i => i.type === 'agentMessage').map(i => i.text).join('\n');
      if (!text?.includes(seed.token)) throw new Error('Previous context was not recovered');
      console.log(JSON.stringify({ historyCount: synced.threads.length, readOnlyBeforeHandoff: viewed.needsHandoff, sameThreadId: true, rememberedContext: true, status: turn.status, turns: result.thread.turns.length }));
    }
  } finally { for (const p of pending.values()) clearTimeout(p.timer); socket.close(); await fetch(origin + '/api/logout', { method: 'POST', headers: { Origin: origin, Cookie: cookie } }); }
}
function completion(backend, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Model timeout')), 90000);
    backend.on('notification', event => { if (event.method === 'turn/completed' && event.params.threadId === id) { clearTimeout(timer); resolve(event.params.turn); } });
    backend.on('request', request => backend.respondError(request.id, 'No tools allowed in this acceptance test'));
  });
}
