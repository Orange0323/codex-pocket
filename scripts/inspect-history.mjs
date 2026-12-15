import { readFile } from 'node:fs/promises';
import { AppServer } from '../lib/appserver.mjs';
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const backend = new AppServer({ codexBin: config.codexBin, cwd: process.cwd(), proxyUrl: config.proxyUrl });
try {
  await backend.start();
  const page = await backend.request('thread/list', { limit: 100, sortKey: 'updated_at', modelProviders: [], sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'] });
  console.log(JSON.stringify({ count: page.data.length, nextCursor: page.nextCursor, recent: page.data.slice(0, 8).map(t => ({ id: t.id, title: t.name || t.preview?.slice(0, 40), status: t.status, historyMode: t.historyMode, source: t.source, cwd: t.cwd })) }));
  for (const t of page.data.slice(0, 3)) {
    try {
      const info = await backend.request('thread/read', { threadId: t.id, includeTurns: false });
      console.log(JSON.stringify({ id: t.id, source: info.thread.source, historyMode: info.thread.historyMode, status: info.thread.status }));
      const result = await backend.request('thread/turns/list', { threadId: t.id, limit: 1, sortDirection: 'desc', itemsView: 'summary' });
      console.log(JSON.stringify({ id: t.id, turns: result.data.map(t => ({ id: t.id, status: t.status, items: t.items?.length, keys: Object.keys(t) })), nextCursor: Boolean(result.nextCursor) }));
    } catch (error) { console.log(JSON.stringify({ id: t.id, error: error.message })); }
  }
} finally { await backend.close(); }
