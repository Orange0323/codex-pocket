import { readFile } from 'node:fs/promises';
import { AppServer } from '../lib/appserver.mjs';
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const backend = new AppServer({ codexBin: config.codexBin, cwd: process.cwd(), proxyUrl: config.proxyUrl });
try {
  await backend.start();
  const result = await backend.request('project/list', { limit: 100, sortKey: 'position', sortDirection: 'asc' });
  console.log(JSON.stringify({ projects: result.data.map(p => ({ id: p.id, name: p.name, roots: p.roots.map(r => r.path) })), nextCursor: result.nextCursor }));
} finally { await backend.close(); }
