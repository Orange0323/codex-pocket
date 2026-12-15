// Explicit round-trip test using a small generated file, never private user data.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const origin = process.argv.includes('--public') ? config.publicOrigin : 'http://127.0.0.1:8787';
if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(origin) && origin !== 'http://127.0.0.1:8787') throw new Error('Unexpected smoke-test origin');
const password = (await readFile(new URL('../.data/access.txt', import.meta.url), 'utf8')).trim();
const login = await fetch(origin + '/api/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
if (!login.ok) throw new Error('Login failed');
const cookie = login.headers.get('set-cookie').split(';')[0];
const bytes = Buffer.from('Pocket 上传下载字节校验\n' + new Date().toISOString());
try {
  const response = await fetch(origin + '/api/files/upload?' + new URLSearchParams({ workspaceId: 'default', name: '上传下载校验.txt' }), { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream' }, body: bytes });
  if (response.status !== 201) throw new Error('Upload failed: ' + response.status);
  const file = await response.json();
  const url = origin + '/api/files/download?' + new URLSearchParams({ workspaceId: 'default', path: file.path });
  const download = await fetch(url, { headers: { Cookie: cookie } });
  if (!download.ok) throw new Error('Download failed');
  const downloaded = Buffer.from(await download.arrayBuffer());
  if (!bytes.equals(downloaded)) throw new Error('Downloaded bytes differ');
  if ((await fetch(url)).status !== 401) throw new Error('Unauthenticated download was allowed');
  console.log(JSON.stringify({ public: origin.startsWith('https:'), bytes: downloaded.length, sha256: createHash('sha256').update(downloaded).digest('hex'), identical: true, unauthorizedDownload: 401, attachment: download.headers.get('content-disposition')?.startsWith('attachment;') }));
} finally { await fetch(origin + '/api/logout', { method: 'POST', headers: { Origin: origin, Cookie: cookie } }); }
