import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { AppServer } from './lib/appserver.mjs';
import { ClashClient } from './lib/clash.mjs';
import { WorkspaceStore } from './lib/workspaces.mjs';
import { CodexProjects } from './lib/projects.mjs';
import { CodexHistory } from './lib/history.mjs';
import { createGateway } from './lib/gateway.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const configFile = resolve(root, 'config.json');
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
config.host = config.host || '127.0.0.1';
if (!['127.0.0.1', '::1'].includes(config.host)) throw new Error('仅允许绑定本机回环地址；远程访问请使用反向隧道。');
config.port = Number(process.env.PORT || config.port || 8787);
if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('端口无效');
config.publicOrigin = process.env.POCKET_PUBLIC_ORIGIN || config.publicOrigin || '';
if (config.publicOrigin) {
  const url = new URL(config.publicOrigin);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('publicOrigin 必须为准确的 HTTPS 站点源，如 https://pocket.example.com');
  config.publicOrigin = url.origin;
}
config.proxyUrl = process.env.POCKET_PROXY_URL ?? config.proxyUrl ?? '';
config.sandbox = config.sandbox || 'read-only';
if (!['read-only', 'workspace-write', 'danger-full-access'].includes(config.sandbox)) throw new Error('sandbox 只支持 read-only、workspace-write 或 danger-full-access');
config.workspaces = config.workspaces || [{ id: 'default', name: '默认工作区', path: './workspaces/default' }];
const workspaceIds = new Set();
for (const workspace of config.workspaces) {
  if (!/^[\w-]{1,80}$/.test(workspace.id) || workspaceIds.has(workspace.id) || typeof workspace.path !== 'string') throw new Error('工作区配置无效');
  workspaceIds.add(workspace.id);
  workspace.path = resolve(root, workspace.path);
  mkdirSync(workspace.path, { recursive: true });
}
if (!config.workspaces.length) throw new Error('至少配置一个工作区');
const backend = new AppServer({ codexBin: config.codexBin || '', cwd: config.workspaces[0].path, proxyUrl: config.proxyUrl, preferBridge: config.preferSharedBridge !== false });
const clash = new ClashClient(config.clash || {});
const projects = new CodexProjects(backend);
const workspaceStore = new WorkspaceStore({
  root, config, dataDir: resolve(root, '.data'),
  desktopSource: () => projects.list(),
  registerWorkspace: input => projects.register(input),
});
const history = new CodexHistory({ backend, dataDir: resolve(root, '.data') });
const gateway = createGateway({ root, config, backend, clash, workspaceStore, history });
await gateway.listen();
console.log(`Codex Pocket: http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}`);
console.log('访问密码保存在本机 .data/access.txt（若设置 POCKET_PASSWORD，则使用该值）。');
backend.start().then(() => workspaceStore.snapshot({ sync: true })).catch(error => console.error('Codex 启动失败：', error.message));
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await gateway.close();
  await backend.close();
}
process.on('SIGINT', () => close().finally(() => process.exit()));
process.on('SIGTERM', () => close().finally(() => process.exit()));
