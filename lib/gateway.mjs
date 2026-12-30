import http from 'node:http';
import { isIP } from 'node:net';
import { spawn } from 'node:child_process';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readSync, closeSync, fstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { mkdir, readFile, realpath, rmdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { Auth, LOGIN_CHALLENGE_SECONDS, SESSION_SECONDS } from './auth.mjs';
import { CHAT_FILES_DIR, WorkspaceFiles, UPLOAD_LIMIT } from './files.mjs';
import { GeneratedImages } from './generated-images.mjs';
import { PREVIEW_TEXT_LIMIT } from './file-preview.mjs';
import { ChatGptBridge, normalizeProjectRoute } from './chatgpt-bridge.mjs';
import { messageQuestions, latestQuestions, replyText, readReply } from '../public/questions.js';
import { normalizeSection } from './history.mjs';
const APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
const INPUT = 'item/tool/requestUserInput';
const THREAD_IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
]);
const THREAD_IMAGE_LIMIT = 25 * 1024 * 1024;
function userImagePart(part) {
  return part && (part.type === 'localImage' || part.type === 'image');
}
function userImageParts(item) {
  return (item?.content || []).filter(userImagePart);
}
function userImagePath(part) {
  if (!part || typeof part !== 'object') return '';
  if (part.type === 'localImage') return typeof part.path === 'string' ? part.path : '';
  if (part.type === 'image') {
    if (typeof part.path === 'string') return part.path;
    if (typeof part.url === 'string' && /^file:\/\//i.test(part.url)) {
      try { return decodeURIComponent(new URL(part.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')); } catch { return ''; }
    }
  }
  return '';
}
const CHAT_INSTRUCTIONS = '你在 Codex Pocket 的日常聊天模式。直接回答用户的问题。附件条目带有 text 时，先使用提供的文本，truncated 表示只提供了开头。只有用户要求处理本会话的附件且提供的内容不足时，才使用本地文件工具，文件操作限于当前目录的附件。请勿探索其它目录或修改本地文件。用户明确要求委派时才调用子代理。';
function validChatGptSandboxPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/mnt/data/')) return false;
  if (path.endsWith('/') || path.includes('\\') || path.includes('..')) return false;
  if (/[\x00-\x1f\x7f?#]/.test(path)) return false;
  const rest = path.slice('/mnt/data/'.length);
  return rest.length > 0 && rest.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/appearance.js', ['appearance.js', 'text/javascript; charset=utf-8']],
  ['/markdown.bundle.js', ['markdown.bundle.js', 'text/javascript; charset=utf-8']],
  ['/diff.bundle.js', ['diff.bundle.js', 'text/javascript; charset=utf-8']],
  ['/highlight.bundle.js', ['highlight.bundle.js', 'text/javascript; charset=utf-8']],
  ['/diff2html.min.css', ['diff2html.min.css', 'text/css; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/pocket-icon-180.png', ['pocket-icon-180.png', 'image/png']],
  ['/pocket-icon-192.png', ['pocket-icon-192.png', 'image/png']],
  ['/pocket-icon-512.png', ['pocket-icon-512.png', 'image/png']],
  ['/fonts/pocket-sans-sc-v1.woff2', ['fonts/pocket-sans-sc-v1.woff2', 'font/woff2']],
  ['/fonts/OFL.txt', ['fonts/OFL.txt', 'text/plain; charset=utf-8']],
]);
function fail(message, code = 'INVALID_REQUEST') { throw Object.assign(new Error(message), { code }); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function string(value, max = 200) { return typeof value === 'string' && value.length > 0 && value.length <= max; }
function cleanLabel(value, max) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, max);
}
function slashCommand(value) {
  const text = value.trim();
  const match = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?=\s|$)/.exec(text);
  if (!match) return null;
  return { name: match[1], rest: text.slice(match[0].length).trim() };
}
function comparablePath(value) {
  const normalized = resolve(value).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function usageQuota(result) {
  const buckets = new Map();
  if (object(result?.rateLimits)) {
    const id = string(result.rateLimits.limitId, 80) ? result.rateLimits.limitId : 'codex';
    buckets.set(id, result.rateLimits);
  }
  for (const [id, bucket] of Object.entries(result?.rateLimitsByLimitId || {})) {
    if (object(bucket)) buckets.set(id, bucket);
  }
  const windows = [];
  const ordered = [...buckets.keys()].sort((a, b) => Number(b === 'codex') - Number(a === 'codex'));
  for (const id of ordered) {
    const bucket = buckets.get(id);
    for (const window of [bucket.primary, bucket.secondary]) {
      if (![5 * 60, 7 * 24 * 60].includes(window?.windowDurationMins) || !Number.isFinite(window.usedPercent)) continue;
      windows.push({
        label: string(bucket.limitName, 80) ? bucket.limitName : id === 'codex' ? 'Codex' : id.slice(0, 80),
        windowMinutes: window.windowDurationMins,
        remainingPercent: Math.max(0, Math.min(100, 100 - window.usedPercent)),
        resetsAt: Number.isSafeInteger(window.resetsAt) && window.resetsAt > 0 && window.resetsAt < 253402300800 ? window.resetsAt : null,
      });
    }
  }
  windows.sort((a, b) => a.windowMinutes - b.windowMinutes);
  return { windows, fetchedAt: Date.now() };
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(value));
}
function streamFile(res, file, type, attachment = false) {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', file.size);
  if (attachment) res.setHeader('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`);
  res.writeHead(200);
  const stream = file.handle.createReadStream();
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
async function body(req, limit = 8192) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail('需要 JSON 请求');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail('请求过大');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function isLoopbackAddress(address) {
  const family = isIP(address);
  if (family === 4) return address.startsWith('127.');
  if (family === 6) return address === '::1' || address.toLowerCase().startsWith('::ffff:127.');
  return false;
}
function clientAddress(req) {
  const peer = req.socket?.remoteAddress || '';
  if (!isLoopbackAddress(peer)) return peer || 'unknown';
  const forwarded = req.headers['cf-connecting-ip'];
  if (typeof forwarded === 'string' && isIP(forwarded.trim())) return forwarded.trim();
  return peer || 'unknown';
}
function acceptedEncoding(req) {
  const values = new Map();
  for (const part of String(req.headers['accept-encoding'] || '').split(',')) {
    const [rawName, ...rawParams] = part.trim().toLowerCase().split(';');
    if (!rawName) continue;
    let quality = 1;
    for (const param of rawParams) {
      const match = /^\s*q=([0-9.]+)\s*$/.exec(param);
      if (match) quality = Number(match[1]);
    }
    values.set(rawName, Number.isFinite(quality) ? quality : 0);
  }
  for (const encoding of ['br', 'gzip']) if ((values.get(encoding) || 0) > 0) return encoding;
  return '';
}
function etagMatches(req, etag) {
  const header = req.headers['if-none-match'];
  if (!header) return false;
  return String(header).split(',').some((value) => {
    const candidate = value.trim().replace(/^W\//, '');
    return candidate === '*' || candidate === etag;
  });
}

export function createGateway({ root, config, backend, clash = null, workspaceStore = null, history = null, dataDir = join(root, '.data'), generatedImagesRoot, password = process.env.POCKET_PASSWORD || '', handoffRunner = null, chatgptBridge = null }) {
  mkdirSync(dataDir, { recursive: true });
  const auth = new Auth(dataDir, password);
  const publicAssetCache = new Map();
  async function loadPublicAsset(file) {
    const path = join(root, 'public', file);
    const info = await stat(path);
    const cached = publicAssetCache.get(file);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached;
    const content = await readFile(path);
    const asset = {
      mtimeMs: info.mtimeMs,
      size: info.size,
      content,
      etag: `"${createHash('sha256').update(content).digest('base64url')}"`,
      encodings: Object.create(null),
    };
    publicAssetCache.set(file, asset);
    return asset;
  }
  async function servePublicAsset(req, res, file, type, cacheControl) {
    const asset = await loadPublicAsset(file);
    const compressible = /^text\/|javascript|json/.test(type);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('ETag', asset.etag);
    if (compressible) res.setHeader('Vary', 'Accept-Encoding');
    if (etagMatches(req, asset.etag)) {
      res.writeHead(304);
      return res.end();
    }
    let body = asset.content;
    const encoding = compressible && body.length >= 1024 ? acceptedEncoding(req) : '';
    if (encoding) {
      if (!asset.encodings[encoding]) {
        asset.encodings[encoding] = encoding === 'br'
          ? brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
          : gzipSync(body, { level: 6 });
      }
      body = asset.encodings[encoding];
      res.setHeader('Content-Encoding', encoding);
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
    return res.end(body);
  }
  const files = new WorkspaceFiles({ root, dataDir, workspace });
  const chatRoot = resolve(dataDir, CHAT_FILES_DIR);
  const chatFiles = new WorkspaceFiles({ root, dataDir, privateRoot: chatRoot, workspace: async id => ({ path: await chatFolder(id) }) });
  const images = new GeneratedImages(generatedImagesRoot);
  const threadImageCache = join(dataDir, 'thread-images');
  const cgBridge = chatgptBridge || new ChatGptBridge({ cdpUrl: config.chatgptCdpUrl, cacheDir: join(dataDir, 'chatgpt-cache') });
  const CHATGPT_INITIAL_PAGE_SIZE = 1;
  const CHATGPT_PAGE_CHAR_BUDGET = 12000;
  const CHATGPT_PAGE_MIN_TURNS = 1;
  const CHATGPT_PAGE_MAX_TURNS = 5;
  const chatGptTurnCharCount = (turn) => {
    let total = 0;
    for (const item of turn?.items || []) {
      if (typeof item?.text === 'string') total += item.text.length;
      if (Array.isArray(item?.content)) {
        for (const part of item.content) if (typeof part?.text === 'string') total += part.text.length;
      }
    }
    return total;
  };
  const chatGptHistoryPageStart = (turns, end) => {
    const boundedEnd = Math.max(0, Math.min(end, turns.length));
    let start = boundedEnd;
    let chars = 0;
    while (start > 0 && boundedEnd - start < CHATGPT_PAGE_MAX_TURNS) {
      const nextChars = chatGptTurnCharCount(turns[start - 1]);
      if (boundedEnd - start >= CHATGPT_PAGE_MIN_TURNS && chars + nextChars > CHATGPT_PAGE_CHAR_BUDGET) break;
      chars += nextChars;
      start--;
    }
    return start;
  };
  const chatgptDrafts = new Map(); // draft id -> meta (not sent yet; created in ChatGPT on first message)
  const chatGptMeta = new Map(); // known ChatGPT conversation id -> meta
  const chatGptDedup = new Map(); // clientMessageId -> promise
  const chatQueues = new Map(); // threadId:clientMessageId -> follow-up while a ChatGPT answer is running
  const chatQueueDraining = new Set();
  const chatQueueTimers = new Map();
  const chatGptMetaFile = join(dataDir, 'chatgpt-threads.json');
  const chatQueueFile = join(dataDir, 'chatgpt-queue.json');
  const CHATGPT_CATALOG_TTL_MS = 30_000;
  let chatGptCatalog = null;
  let chatGptCatalogPromise = null;
  try {
    if (existsSync(chatGptMetaFile)) {
      for (const entry of JSON.parse(readFileSync(chatGptMetaFile, 'utf8')) || []) {
        if (entry?.id && typeof entry.id === 'string' && !entry.draft) chatGptMeta.set(entry.id, { ...entry, kind: 'chat', chatSource: 'chatgpt' });
      }
    }
  } catch {}
  const saveChatGptMeta = () => {
    try {
      const temp = chatGptMetaFile + '.tmp';
      writeFileSync(temp, JSON.stringify([...chatGptMeta.values()].filter((m) => !m.draft).slice(-500), null, 2), { mode: 0o600 });
      renameSync(temp, chatGptMetaFile);
    } catch {}
  };
  try {
    const storedQueue = existsSync(chatQueueFile) ? JSON.parse(readFileSync(chatQueueFile, 'utf8')) : [];
    for (const entry of Array.isArray(storedQueue) ? storedQueue : []) {
      if (!entry || !string(entry.id, 100) || !string(entry.threadId, 200) || !string(entry.params?.text, 64_000)) continue;
      if (entry.status === 'sending') {
        entry.status = 'failed';
        entry.error = '服务重启时这条排队消息正在发送，状态无法确认；请在 ChatGPT 历史中核对，不会自动重发。';
        entry.updatedAt = Date.now();
      }
      chatQueues.set(`${entry.threadId}:${entry.id}`, entry);
    }
  } catch {}
  const saveChatQueues = () => {
    try {
      const entries = [...chatQueues.values()].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
      while (entries.length > 500) {
        const oldest = entries.shift();
        chatQueues.delete(`${oldest.threadId}:${oldest.id}`);
      }
      const temp = chatQueueFile + '.tmp';
      writeFileSync(temp, JSON.stringify([...chatQueues.values()], null, 2), { mode: 0o600 });
      renameSync(temp, chatQueueFile);
    } catch {}
  };
  const chatQueueView = (entry) => ({
    id: entry.id,
    clientMessageId: entry.id,
    threadId: entry.threadId,
    text: entry.displayText || entry.params?.text || '',
    status: entry.status || 'queued',
    ...(entry.error ? { error: entry.error } : {}),
    createdAt: entry.createdAt || 0,
  });
  const chatQueueForThread = (threadId) => [...chatQueues.values()]
    .filter((entry) => entry.threadId === threadId)
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
    .map(chatQueueView);
  const nextQueuedChat = (threadId) => [...chatQueues.values()]
    .filter((entry) => entry.threadId === threadId && entry.status === 'queued')
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))[0] || null;
  const notifyChatQueue = (threadId) => notify('codex/event', { method: 'chat/queue/changed', params: { threadId, items: chatQueueForThread(threadId) } });
  const metadataFile = join(dataDir, 'threads.json');
  const preferencesFile = join(dataDir, 'thread-preferences.json');
  const handoffRoot = join(dataDir, 'handoffs');
  const restartScriptPath = process.env.POCKET_RESTART_SCRIPT || join(process.env.USERPROFILE || 'C:\\Users\\ChenLong', '.codex', 'remote-watchdog', 'restart-codex.ps1');
  const savedThreads = existsSync(metadataFile) ? JSON.parse(readFileSync(metadataFile, 'utf8')) : [];
  const threads = new Map(savedThreads.map(t => {
    const meta = t.kind !== 'chat' && !t.source ? { ...t, source: 'web' } : t;
    return [meta.id, meta];
  }));
  const preferences = new Map(existsSync(preferencesFile) ? JSON.parse(readFileSync(preferencesFile, 'utf8')).map(p => [p.id, p]) : []);
  const chatOwners = new Map([...threads.values()].filter(meta => meta.backendThreadId).map(meta => [meta.backendThreadId, meta.id]));
  const backendId = id => threads.get(id)?.backendThreadId || id;
  const sectionOrderFile = join(dataDir, 'sections.json');
  let savedSectionOrder = [];
  try {
    const stored = JSON.parse(readFileSync(sectionOrderFile, 'utf8'));
    if (Array.isArray(stored?.order)) savedSectionOrder = stored.order.filter(id => string(id, 200));
  } catch {}
  const saveSectionOrder = () => {
    const temp = sectionOrderFile + '.tmp';
    writeFileSync(temp, JSON.stringify({ order: savedSectionOrder }, null, 2), { mode: 0o600 });
    renameSync(temp, sectionOrderFile);
  };
  let sectionOrderCache = { expiresAt: 0, value: [] };
  let sqliteModulePromise;
  async function desktopSectionOrder() {
    if (Date.now() < sectionOrderCache.expiresAt) return sectionOrderCache.value;
    try {
      const codexHome = process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.codex');
      const dbFile = join(codexHome, '.codex-global-state.sqlite');
      if (!existsSync(dbFile)) {
        sectionOrderCache = { expiresAt: Date.now() + 10_000, value: [] };
        return [];
      }
      sqliteModulePromise ||= import('node:sqlite');
      const { DatabaseSync } = await sqliteModulePromise;
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = db.prepare("SELECT value FROM settings WHERE key = 'sidebar-custom-sections-v3'").all();
        const order = [];
        for (const row of rows) {
          let parsed;
          try { parsed = JSON.parse(row.value); } catch { continue; }
          for (const account of Object.values(parsed || {})) {
            if (!Array.isArray(account?.sections) || !Array.isArray(account?.sectionOrder)) continue;
            const byLogical = new Map(account.sections.map(section => [section?.id, section]));
            for (const key of account.sectionOrder) {
              if (typeof key !== 'string' || !key.startsWith('custom:')) continue;
              const hostId = byLogical.get(key.slice(7))?.hostSectionIds?.local;
              if (string(hostId, 200) && !order.includes(hostId)) order.push(hostId);
            }
          }
        }
        sectionOrderCache = { expiresAt: Date.now() + 10_000, value: order };
        return order;
      } finally { db.close(); }
    } catch { return []; }
  }
  function reconcileOwnedSections() {
    for (const t of threads.values()) {
      const h = history?.entries.get(t.id);
      if (h) t.section = h.section ? { ...h.section } : null;
    }
  }
  function orderedSections(sections, desktopOrder = []) {
    const byId = new Map(sections.map(section => [section.id, section]));
    const ordered = [];
    const pinned = sections.find(section => section.name === 'Pinned');
    const ids = [
      ...(pinned ? [pinned.id] : []),
      ...savedSectionOrder.filter(id => id !== pinned?.id),
      ...desktopOrder,
      ...sections.map(section => section.id),
    ];
    for (const id of ids) {
      const section = byId.get(id);
      if (section && !ordered.some(item => item.id === id)) ordered.push(section);
    }
    return ordered;
  }
  async function sectionsSnapshot({ refresh = false } = {}) {
    if (!history) return { sections: [], sectionsSupported: false };
    if (refresh && backend.connected) {
      try { await history.syncSections(); } catch { /* Keep the previous section catalog on transient failure. */ }
    }
    reconcileOwnedSections();
    return {
      sections: orderedSections(history.sections || [], await desktopSectionOrder()),
      sectionsSupported: history.sectionsSupported === true,
    };
  }
  function sectionName(value) {
    if (typeof value !== 'string') return '';
    const name = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    return name.length >= 1 && name.length <= 80 ? name : '';
  }
  const pending = new Map();
  const resumed = new Set();
  const released = new Set([...threads.values()].filter(meta => meta.released === true).map(meta => meta.id));
  const opening = new Map();
  const sending = new Set();
  const compacting = new Set();
  const locallyStartedTurns = new Set();
  const dedup = new Map();
  const activeTurns = new Map();
  const completedTurns = new Set();
  const sockets = new Set();
  const pendingSteersFile = join(dataDir, 'pending-steers.json');
  const pendingSteers = new Map();
  const pendingSteerKey = (entry) => `${entry.threadId}:${entry.id}`;
  try {
    const stored = existsSync(pendingSteersFile) ? JSON.parse(readFileSync(pendingSteersFile, 'utf8')) : [];
    for (const entry of Array.isArray(stored) ? stored : []) {
      if (!entry || !string(entry.id, 160) || !string(entry.threadId, 200) || !string(entry.text, 64_000)) continue;
      if (entry.status === 'sending') entry.status = 'uncertain';
      pendingSteers.set(pendingSteerKey(entry), entry);
    }
  } catch {}
  const pendingSteerView = (entry) => ({
    id: entry.id,
    clientMessageId: entry.id,
    threadId: entry.threadId,
    expectedTurnId: entry.expectedTurnId || null,
    text: entry.displayText || entry.text,
    status: entry.status || 'accepted',
    createdAt: entry.createdAt || 0,
  });
  const prunePendingSteers = () => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [id, entry] of pendingSteers) {
      if (Number(entry.updatedAt || entry.createdAt || 0) < cutoff) pendingSteers.delete(pendingSteerKey(entry));
    }
    if (pendingSteers.size <= 500) return;
    const oldest = [...pendingSteers.values()].sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    for (const entry of oldest.slice(0, pendingSteers.size - 500)) pendingSteers.delete(pendingSteerKey(entry));
  };
  const savePendingSteers = () => {
    prunePendingSteers();
    try {
      const temp = pendingSteersFile + '.tmp';
      writeFileSync(temp, JSON.stringify([...pendingSteers.values()], null, 2), { mode: 0o600 });
      renameSync(temp, pendingSteersFile);
    } catch {}
  };
  const normalizeSteerText = (value) => String(value || '').replace(/\r\n/g, '\n').trim();
  const steerTextMatches = (entry, item) => {
    const text = normalizeSteerText((item?.content || []).map((part) => part.text || '').join(''));
    const expected = normalizeSteerText(entry.text);
    if (!text || !expected) return false;
    return text === expected || text.startsWith(expected + '\n\n');
  };
  const reconcilePendingSteers = (threadId, thread) => {
    const turns = Array.isArray(thread?.turns) ? thread.turns : [];
    let changed = false;
    for (const [id, entry] of pendingSteers) {
      if (entry.threadId !== threadId) continue;
      const candidates = turns.filter((turn) => !entry.expectedTurnId || turn.id === entry.expectedTurnId);
      if (candidates.some((turn) => (turn.items || []).some((item) => item.type === 'userMessage' && steerTextMatches(entry, item)))) {
        pendingSteers.delete(pendingSteerKey(entry));
        changed = true;
        continue;
      }
      const expected = entry.expectedTurnId ? turns.find((turn) => turn.id === entry.expectedTurnId) : null;
      if (expected && ['completed', 'failed', 'interrupted'].includes(expected.status) && entry.status !== 'notDelivered') {
        entry.status = 'notDelivered';
        entry.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) savePendingSteers();
  };
  const pendingSteersForThread = (threadId) => [...pendingSteers.values()]
    .filter((entry) => entry.threadId === threadId)
    .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
    .map(pendingSteerView);
  let port = config.port;
  let models = [];
  let modelPromise;
  let usagePromise;
  let lastError = '';
  let networkChanging = false;
  let creating = 0;
  let handoffBusy = false;
  let handoffInProgress = false;
  let handoffToken = '';
  const preferenceFor = id => {
    const saved = preferences.get(id) || {};
    const meta = threads.get(id) || {};
    const model = saved.model || meta.model || '';
    const effort = Object.hasOwn(saved, 'effort') ? saved.effort : meta.effort;
    const fast = typeof saved.fast === 'boolean' ? saved.fast : meta.fast;
    return {
      ...(model ? { model } : {}),
      ...(typeof effort === 'string' && effort ? { effort } : {}),
      ...(typeof fast === 'boolean' ? { fast } : {}),
      ...(Number.isFinite(saved.updatedAt) ? { preferenceUpdatedAt: saved.updatedAt } : {}),
    };
  };
  const withPreferences = t => {
    if (!t?.id) return t;
    return { ...t, ...preferenceFor(t.id) };
  };
  const isSharedMode = () => Boolean(backend.shared);
  const withLockState = t => ({ ...t, ...(t.kind === 'chat' ? {} : { webHoldsThread: isSharedMode() ? true : resumed.has(t.id), ...(isSharedMode() ? { activeTurnId: activeTurns.get(t.id) || null } : {}) }) });
  const mergedMeta = t => {
    if (!t || t.kind === 'chat') return t;
    const historyMeta = history?.entries.get(t.id);
    const merged = { ...historyMeta, ...withLockState(t), source: t.source || 'web', updatedAt: Math.max(t.updatedAt || 0, historyMeta?.updatedAt || 0) };
    if (historyMeta?.title) {
      if (!t.continuedFrom || isSharedMode()) merged.title = historyMeta.title;
      else if (typeof t.title === 'string' && t.title.endsWith(' · 网页续聊')) merged.title = historyMeta.title + ' · 网页续聊';
    }
    return merged;
  };
  const syncTitleFromThread = (id, thread) => {
    const name = typeof thread?.name === 'string' ? thread.name.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 160) : '';
    if (!name || !id) return false;
    const historyMeta = history?.entries.get(id);
    const owned = threads.get(id);
    const effective = owned && owned.continuedFrom && !isSharedMode() ? name + ' · 网页续聊' : name;
    let changed = false;
    if (historyMeta && historyMeta.title !== name) { historyMeta.title = name; changed = true; }
    if (owned && owned.title !== effective) { owned.title = effective; owned.updatedAt = Date.now(); save(); changed = true; }
    return changed;
  };
  const metadata = () => {
    const result = new Map(history?.entries || []);
    for (const t of threads.values()) result.set(t.id, mergedMeta(t));
    return [...result.entries()].map(([id, entry]) => withPreferences(entry.kind === 'chat' ? { ...entry, id } : { ...entry, id, webHoldsThread: isSharedMode() ? true : resumed.has(id), ...(isSharedMode() ? { activeTurnId: activeTurns.get(id) || null } : {}) })).sort((a, b) => b.updatedAt - a.updatedAt);
  };
  const save = () => {
    const temp = metadataFile + '.tmp';
    writeFileSync(temp, JSON.stringify([...threads.values()], null, 2), { mode: 0o600 });
    renameSync(temp, metadataFile);
  };
  const savePreferences = () => {
    const temp = preferencesFile + '.tmp';
    writeFileSync(temp, JSON.stringify([...preferences.values()], null, 2), { mode: 0o600 });
    renameSync(temp, preferencesFile);
  };
  const rememberPreferences = (id, values, { timestamp = Date.now() } = {}) => {
    preferences.set(id, {
      id,
      model: values.model,
      ...(values.effort ? { effort: values.effort } : {}),
      fast: Boolean(values.fast),
      updatedAt: timestamp,
    });
    savePreferences();
  };
  const copyPreferences = (fromId, toId) => {
    const values = preferenceFor(fromId);
    if (!values.model && !values.effort && typeof values.fast !== 'boolean') return;
    preferences.set(toId, { id: toId, ...values });
    savePreferences();
  };
  const permittedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`, ...(config.publicOrigin ? [config.publicOrigin] : [])]);
  const originForHost = req => [...permittedOrigins()].find(origin => new URL(origin).host === req.headers.host);
  // The gateway listens on loopback. Cloudflare overwrites this header with the visitor's protocol.
  const secureTransport = (req, origin) => !origin.startsWith('https:') || req.headers['x-forwarded-proto'] === 'https';
  function postOriginAllowed(req, origin) {
    const source = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return false;
    if (source === origin) return true;
    if (source !== undefined && source !== 'null') return false;
    // A cross-origin page needs an approved CORS preflight to send this custom header.
    return site === 'same-origin' || req.headers['x-pocket-request'] === '1';
  }
  const loginCookieName = origin => origin.startsWith('https:') ? '__Host-pocket_login' : 'pocket_login';
  let lastLoginDiagnostic = 0;
  function loginDiagnostic(req, origin, proofStatus) {
    const trace = randomUUID().slice(0, 8);
    if (Date.now() - lastLoginDiagnostic >= 1000) {
      lastLoginDiagnostic = Date.now();
      const source = req.headers.origin;
      const fetchSite = req.headers['sec-fetch-site'];
      console.info('Pocket login check', JSON.stringify({
        trace, proofStatus,
        origin: source === origin ? 'match' : source === undefined ? 'missing' : source === 'null' ? 'null' : 'mismatch',
        fetchSite: ['same-origin', 'same-site', 'cross-site', 'none'].includes(fetchSite) ? fetchSite : fetchSite === undefined ? 'missing' : 'other',
        marker: req.headers['x-pocket-request'] === '1',
      }));
    }
    return trace;
  }
  const notify = (method, params) => {
    const text = JSON.stringify({ method, params });
    for (const socket of sockets) {
      if (!auth.valid(socket.session)) { socket.close(4001, 'Session expired'); continue; }
      if (socket.readyState === WebSocket.OPEN) {
        if (socket.bufferedAmount > 4 * 1024 * 1024) socket.close(1013, 'Reconnect to restore history');
        else socket.send(text);
      }
    }
  };
  const answeredItems = new Set();
  const answering = new Set();
  const itemKey = p => JSON.stringify([p.threadId, p.itemId]);
  function resolveRequest(key, remember = false) {
    const entry = pending.get(key);
    if (!entry) return;
    if (remember && entry.method === INPUT && entry.params.itemId) {
      answeredItems.add(itemKey(entry.params));
      if (answeredItems.size > 1024) answeredItems.delete(answeredItems.values().next().value);
    }
    pending.delete(key);
    notify('request/resolved', { id: key });
  }
  function clearMessageQuestions(id, keepTurn) {
    for (const [key, entry] of pending) {
      const p = entry.params;
      if (p.fromMessage && p.threadId === id && p.turnId !== keepTurn && !answering.has(key)) resolveRequest(key, true);
    }
  }
  function offerQuestions(params) {
    if (!params || !resumed.has(params.threadId) || answeredItems.has(itemKey(params))) return;
    const active = activeTurns.get(params.threadId);
    if (active && active !== 'active' && active !== params.turnId) return;
    for (const r of pending.values()) {
      if (r.method === INPUT && itemKey(r.params) === itemKey(params)) return;
    }
    const entry = { id: randomUUID(), method: INPUT, params };
    pending.set(entry.id, entry);
    notify('codex/request', entry);
  }
  function restoreQuestions(threadId, thread) {
    if (!resumed.has(threadId)) return;
    const current = thread.turns?.at(-1);
    if (current?.status === 'inProgress' && !completedTurns.has(current.id) &&
        (!activeTurns.has(threadId) || activeTurns.get(threadId) === 'active')) activeTurns.set(threadId, current.id);
    for (const group of latestQuestions({ ...thread, id: threadId })) offerQuestions(group);
  }
  async function replyToMessage(request, answers, options) {
    const { threadId, turnId, questions } = request.params;
    own(threadId);
    if (!resumed.has(threadId)) fail('请先接管会话。', 'DESKTOP_HANDOFF_REQUIRED');
    if (answering.has(request.id) || sending.has(threadId)) fail('正在处理上一条回复，请稍候。', 'TURN_ACTIVE');
    const text = replyText(questions, answers);
    if (text.length > 64_000) fail('回答过长，请缩短后再提交。');
    const active = activeTurns.get(threadId);
    if (active && active !== turnId) fail('任务已经变化，请刷新会话。', 'REQUEST_EXPIRED');
    let response = {};
    answering.add(request.id);
    try {
      if (active) {
        // A question on an assistant message is not an outstanding JSON-RPC
        // request. Deliver to that exact turn; never retry as a new turn.
        sending.add(threadId);
        try {
          await backend.request('turn/steer', {
            threadId: backendId(threadId), expectedTurnId: turnId, clientUserMessageId: request.id,
            input: [{ type: 'text', text, text_elements: [] }],
          });
        } finally { sending.delete(threadId); }
      } else {
        const { mode, model, effort, fast } = options || {};
        response = await dispatch('turn/send', { threadId, text, clientMessageId: request.id, mode, model, effort, fast });
      }
      resolveRequest(request.id, true);
      return response;
    } catch (error) {
      if (error.code === 'RPC_TIMEOUT') {
        resolveRequest(request.id, true);
        fail('回复状态未知，请刷新会话核对，未自动重发。', 'RPC_TIMEOUT');
      }
      throw error;
    } finally { answering.delete(request.id); }
  }
  function presentImages(payload, threadId) {
    if (!payload) return payload;
    const item = value => images.item(backendId(threadId), value);
    const turn = value => Array.isArray(value.items) ? { ...value, items: value.items.map(item) } : value;
    if (payload.item) return { ...payload, item: item(payload.item) };
    if (payload.turn) return { ...payload, turn: turn(payload.turn) };
    if (Array.isArray(payload.thread?.turns)) return { ...payload, thread: { ...payload.thread, turns: payload.thread.turns.map(turn) } };
    if (Array.isArray(payload.data) && payload.data.some(entry => entry.item?.type === 'imageGeneration')) {
      return { ...payload, data: payload.data.map(entry => ({ ...entry, item: item(entry.item) })) };
    }
    return payload;
  }
  function own(id) {
    if (!string(id) || !threads.has(id)) fail('会话不存在或不属于此网页。', 'NOT_FOUND');
    return threads.get(id);
  }
  const hasPrivateHistory = id => threads.get(id)?.kind === 'chat' || Boolean(threads.get(id)?.continuedFrom);
  async function chatFolder(id) {
    if (!/^[a-f0-9-]{36}$/.test(id || '')) fail('会话附件目录无效');
    const path = join(chatRoot, id);
    if (relative(path, await realpath(path))) fail('会话附件目录已移动或使用了链接');
    return path;
  }
  function threadFiles(meta) {
    return meta.kind === 'chat' ? { store: chatFiles, id: meta.chatStorageId } : { store: files, id: meta.workspaceId };
  }
  async function queueChatGptTurn(meta, params) {
    const key = `${meta.id}:${params.clientMessageId}`;
    const existing = chatQueues.get(key);
    if (existing) {
      return {
        conversationId: meta.id,
        queued: true,
        queuedMessage: chatQueueView(existing),
        meta: chatGptThreadMeta(meta),
        turn: null,
        items: [],
      };
    }
    await ensureChatStorage(meta);
    const scope = threadFiles({ ...meta, chatStorageId: meta.chatStorageId || meta.id });
    const attachments = await scope.store.inputs(scope.id, params.attachments || []);
    const baseText = params.text.trim() || '请查看附加文件。';
    const displayText = [
      baseText,
      attachments.files.length ? '附件：' + attachments.files.map((file) => file.name).join('、') : '',
    ].filter(Boolean).join('\n');
    const mine = [...chatQueues.values()].filter((entry) =>
      entry.threadId === meta.id && (entry.status === 'queued' || entry.status === 'sending'));
    if (mine.length >= 20) fail('这条 ChatGPT 对话最多排队 20 条消息，请等待前面的消息发送后再添加。', 'CHAT_QUEUE_FULL');
    const entry = {
      id: params.clientMessageId,
      threadId: meta.id,
      displayText,
      params: {
        threadId: meta.id,
        clientMessageId: params.clientMessageId,
        chatSource: 'chatgpt',
        text: params.text,
        attachments: params.attachments || [],
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
        ...(params.powerIndex !== undefined ? { powerIndex: params.powerIndex } : {}),
      },
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    chatQueues.set(key, entry);
    saveChatQueues();
    notifyChatQueue(meta.id);
    return {
      conversationId: meta.id,
      queued: true,
      queuedMessage: chatQueueView(entry),
      meta: chatGptThreadMeta(meta),
      turn: null,
      items: [],
    };
  }
  function scheduleChatQueueDrain(threadId, delay = 1000) {
    if (!string(threadId, 200)) return;
    if (chatQueueTimers.has(threadId)) return;
    const timer = setTimeout(async () => {
      chatQueueTimers.delete(threadId);
      if (chatQueueDraining.has(threadId)) {
        scheduleChatQueueDrain(threadId, 500);
        return;
      }
      const head = nextQueuedChat(threadId);
      if (!head) return;
      let busy = cgBridge.isRunning(threadId);
      if (!busy && typeof cgBridge.isThreadGenerating === 'function') {
        busy = await cgBridge.isThreadGenerating(threadId).catch(() => false);
      }
      if (busy) {
        scheduleChatQueueDrain(threadId, 1500);
        return;
      }
      void drainChatGptQueue(threadId, head);
    }, delay);
    timer.unref?.();
    chatQueueTimers.set(threadId, timer);
  }
  async function drainChatGptQueue(threadId, head) {
    if (chatQueueDraining.has(threadId)) return;
    const key = `${threadId}:${head.id}`;
    if (chatQueues.get(key) !== head || head.status !== 'queued') return;
    chatQueueDraining.add(threadId);
    head.status = 'sending';
    head.updatedAt = Date.now();
    chatQueues.set(key, head);
    saveChatQueues();
    notifyChatQueue(threadId);
    try {
      const result = await dispatch('turn/send', { ...head.params, queue: false }, { fromChatQueue: true });
      if (result?.queued) fail('排队消息仍未开始发送，请稍后重试。', 'CHAT_QUEUE_NOT_STARTED');
      chatQueues.delete(key);
      saveChatQueues();
      notifyChatQueue(threadId);
    } catch (error) {
      if (error?.code === 'TURN_ACTIVE' || error?.code === 'NOT_FOUND') {
        head.status = 'queued';
        head.error = '';
        head.updatedAt = Date.now();
        chatQueues.set(key, head);
        saveChatQueues();
        notifyChatQueue(threadId);
        chatQueueDraining.delete(threadId);
        scheduleChatQueueDrain(threadId, 1500);
        return;
      }
      head.status = 'failed';
      head.error = cleanLabel(error?.publicMessage || error?.message || '排队消息发送失败', 200);
      head.updatedAt = Date.now();
      chatQueues.set(key, head);
      saveChatQueues();
      notifyChatQueue(threadId);
      if (nextQueuedChat(threadId)) scheduleChatQueueDrain(threadId, 800);
    } finally {
      chatQueueDraining.delete(threadId);
    }
  }
  async function fileScope(params) {
    const threadId = params.get('threadId');
    if (!params.has('threadId')) return { store: files, id: params.get('workspaceId') };
    const meta = threads.get(threadId) || chatGptMeta.get(threadId) || chatgptDrafts.get(threadId);
    if (params.has('workspaceId') || meta?.kind !== 'chat') throw Object.assign(new Error('聊天会话不存在'), { status: 404, publicMessage: '聊天会话不存在' });
    await ensureChatStorage(meta);
    if (chatGptMeta.has(threadId)) saveChatGptMeta();
    return threadFiles(meta);
  }
  function ensureChatStorage(meta) {
    if (!meta.chatStorageId) meta.chatStorageId = randomUUID();
    return chatFolder(meta.chatStorageId).then(() => meta.chatStorageId, async () => {
      await mkdir(chatRoot, { recursive: true, mode: 0o700 });
      const dir = join(chatRoot, meta.chatStorageId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      return meta.chatStorageId;
    });
  }
  function chatGptThreadMeta(meta, extra = {}) {
    const projectRoute = normalizeProjectRoute(meta.projectRoute);
    return {
      id: meta.id, title: meta.title || '新对话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt',
      archived: Boolean(meta.archived), ...(meta.draft ? { draft: true } : {}), starred: Boolean(meta.starred), origin: meta.origin || null,
      ...(meta.gizmoId ? { gizmoId: meta.gizmoId } : {}),
      ...(projectRoute ? { projectRoute } : {}),
      createdAt: meta.createdAt || meta.updatedAt || Date.now(), updatedAt: meta.updatedAt || Date.now(),
      model: meta.model || undefined,
      ...(meta.powerIndex !== undefined && meta.powerIndex !== null ? { powerIndex: meta.powerIndex } : {}),
      ...(meta.powerLabel ? { powerLabel: meta.powerLabel } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...extra,
    };
  }
  async function loadChatGptCatalog({ fresh = false } = {}) {
    if (!fresh && chatGptCatalog && Date.now() - chatGptCatalog.fetchedAt < CHATGPT_CATALOG_TTL_MS) return chatGptCatalog;
    if (chatGptCatalogPromise) return await chatGptCatalogPromise;
    const work = (async () => {
      const [threadsList, modelsList, projectsList] = await Promise.all([
        cgBridge.listThreads(),
        cgBridge.getModels(),
        typeof cgBridge.listProjects === 'function'
          ? cgBridge.listProjects().catch(() => [])
          : Promise.resolve([]),
      ]);
      const safeProjects = (Array.isArray(projectsList) ? projectsList : []).map((project) => ({
        ...project,
        ...(project?.shortUrl ? { shortUrl: normalizeProjectRoute(project.shortUrl) } : {}),
      }));
      const projectRoutes = new Map(
        safeProjects
          .filter((project) => project?.id && project?.shortUrl)
          .map((project) => [project.id, project.shortUrl]),
      );
      for (const thread of Array.isArray(threadsList) ? threadsList : []) {
        const previous = chatGptMeta.get(thread.id) || {};
        const projectRoute = projectRoutes.get(thread.gizmoId)
          || normalizeProjectRoute(thread.projectRoute)
          || normalizeProjectRoute(previous.projectRoute);
        chatGptMeta.set(thread.id, {
          ...thread,
          model: previous.model || thread.model,
          ...(projectRoute ? { projectRoute } : {}),
        });
      }
      for (const [id, meta] of chatGptMeta) {
        if (meta.draft) chatGptMeta.delete(id);
      }
      saveChatGptMeta();
      chatGptCatalog = {
        fetchedAt: Date.now(),
        models: Array.isArray(modelsList) ? modelsList : [],
        projects: safeProjects,
      };
      return chatGptCatalog;
    })();
    chatGptCatalogPromise = work;
    try { return await work; }
    finally { if (chatGptCatalogPromise === work) chatGptCatalogPromise = null; }
  }
  const chatGptListPayload = (extra = {}) => ({
    threads: [...chatGptMeta.values()].filter((meta) => !meta.draft).map(chatGptThreadMeta).sort((a, b) => b.updatedAt - a.updatedAt),
    models: chatGptCatalog?.models || [],
    projects: chatGptCatalog?.projects || [],
    ...extra,
  });
  function notifyChatGptThreadsChanged(upsertIds = [], removedIds = []) {
    const updatedIds = [...new Set(upsertIds)];
    const upsert = updatedIds
      .map((id) => chatGptMeta.get(id))
      .filter(Boolean)
      .map((meta) => chatGptThreadMeta(meta));
    const updated = new Set(updatedIds);
    const removed = [...new Set(removedIds)].filter((id) => id && !updated.has(id));
    if (!upsert.length && !removed.length) return;
    notify('chat/threads/changed', {
      ...(upsert.length ? { upsert } : {}),
      ...(removed.length ? { removed } : {}),
    });
  }
  async function ensureChatGptProjectRoute(meta) {
    const known = normalizeProjectRoute(meta?.projectRoute);
    if (known) {
      if (meta) meta.projectRoute = known;
      return known;
    }
    if (!meta?.gizmoId || typeof cgBridge.listProjects !== 'function') return '';
    const projects = await cgBridge.listProjects().catch(() => []);
    const project = (Array.isArray(projects) ? projects : []).find((item) => item?.id === meta.gizmoId);
    const route = normalizeProjectRoute(project?.shortUrl);
    if (route) {
      meta.projectRoute = route;
      saveChatGptMeta();
    }
    return route;
  }
  function userItemMatches(item, runningTurn) {
    const textOf = (it) => (it.content || []).map((c) => c.text || '').join('').trim();
    const expected = (runningTurn.items || []).find((i) => i.type === 'userMessage');
    return expected && textOf(item) === textOf(expected);
  }
  function dispatchChatGptEvent(method, params) {
    if (method === 'chat/thread/started') {
      const meta = { ...params.meta };
      const prevMeta = chatGptMeta.get(meta.id) || {};
      const mergedMeta = {
        ...meta,
        model: prevMeta.model || meta.model,
        ...(meta.gizmoId || prevMeta.gizmoId ? { gizmoId: meta.gizmoId || prevMeta.gizmoId } : {}),
        ...(normalizeProjectRoute(meta.projectRoute) || normalizeProjectRoute(prevMeta.projectRoute)
          ? { projectRoute: normalizeProjectRoute(meta.projectRoute) || normalizeProjectRoute(prevMeta.projectRoute) }
          : {}),
      };
      const draftId = params.draftId && (chatgptDrafts.has(params.draftId) || chatGptMeta.get(params.draftId)?.draft)
        ? params.draftId
        : null;
      if (draftId) {
        chatgptDrafts.delete(draftId);
        chatGptMeta.delete(draftId);
      }
      chatGptMeta.set(mergedMeta.id, mergedMeta);
      saveChatGptMeta();
      notifyChatGptThreadsChanged([mergedMeta.id], draftId ? [draftId] : []);
      notify('codex/event', {
        method: 'turn/started',
        params: {
          threadId: mergedMeta.id,
          ...(draftId ? { draftId } : {}),
          turn: { id: params.turnId, status: 'inProgress', items: params.items },
          ...(draftId ? { draftHandoff: true } : {}),
        },
      });
      return;
    }
    if (method === 'item/snapshot') {
      notify('codex/event', { method: 'chat/items/snapshot', params });
      return;
    }
    if (method === 'chat/thread/refreshed') {
      const prevMeta = chatGptMeta.get(params.meta?.id) || {};
      const projectRoute = normalizeProjectRoute(prevMeta.projectRoute) || normalizeProjectRoute(params.meta?.projectRoute);
      const meta = {
        ...params.meta,
        ...(params.meta?.gizmoId || prevMeta.gizmoId ? { gizmoId: params.meta?.gizmoId || prevMeta.gizmoId } : {}),
        ...(projectRoute ? { projectRoute } : {}),
      };
      chatGptMeta.set(meta.id, meta);
      saveChatGptMeta();
      notifyChatGptThreadsChanged([meta.id]);
      notify('codex/event', { method: 'chat/thread/refreshed', params });
      return;
    }
    if (method === 'turn/completed' || method === 'item/completed' || method === 'item/agentMessage/delta' || method === 'error') {
      notify('codex/event', { method, params });
      if (method === 'turn/completed' && params?.threadId) scheduleChatQueueDrain(params.threadId);
      return;
    }
  }
  async function workspace(id) {
    const historical = history?.workspaces.find(w => w.id === id);
    if (historical) {
      const { stat } = await import('node:fs/promises');
      if (!await stat(historical.path).then(s => s.isDirectory()).catch(() => false)) fail('历史会话的工作目录不存在，请在家里电脑恢复目录后再续聊。');
      return historical;
    }
    if (workspaceStore) {
      try { return await workspaceStore.resolve(id); }
      catch (error) {
        if (typeof id === 'string' && id.startsWith('history-')) {
          try { return await workspaceStore.resolve('ws-' + id.slice('history-'.length)); } catch {}
        }
        throw error;
      }
    }
    const item = config.workspaces.find(w => w.id === id);
    if (!item) fail('工作区不存在');
    return item;
  }
  function permission(value = config.sandbox) {
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(value)) fail('权限选项无效');
    return value;
  }
  async function policy(workspaceId, access) {
    const sandbox = permission(access);
    return { cwd: (await workspace(workspaceId)).path, sandbox, approvalPolicy: sandbox === 'danger-full-access' ? 'never' : 'on-request', approvalsReviewer: 'user' };
  }
  async function threadPolicy(meta) {
    if (meta.kind === 'chat') return { cwd: await chatFolder(meta.chatStorageId), sandbox: 'read-only', approvalPolicy: 'never', developerInstructions: CHAT_INSTRUCTIONS };
    return await policy(meta.workspaceId, meta.permission);
  }
  async function turnPolicy(meta) {
    const settings = await threadPolicy(meta);
    return { approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.approvalsReviewer,
      sandboxPolicy: settings.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } : settings.sandbox === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: [settings.cwd], networkAccess: false } : { type: 'readOnly', networkAccess: false } };
  }
  function readThreadPermissionFromRollout(thread) {
    try {
      const path = thread?.path;
      if (typeof path !== 'string' || !path || !existsSync(path)) return null;
      const fd = openSync(path, 'r');
      try {
        const size = fstatSync(fd).size;
        const length = Math.min(size, 2 * 1024 * 1024);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, size - length);
        const lines = buffer.toString('utf8').split('\n');
        for (let index = lines.length - 1; index >= 0; index--) {
          if (!lines[index].includes('turn_context') && !lines[index].includes('thread_settings_applied')) continue;
          let payload;
          try { payload = JSON.parse(lines[index]).payload || {}; } catch { continue; }
          const settings = payload.thread_settings || payload;
          const sandboxType = settings.sandbox_policy?.type;
          const permType = settings.permission_profile?.type;
          let access;
          if (permType === 'disabled' || sandboxType === 'disabled' || sandboxType === 'danger-full-access' || sandboxType === 'dangerFullAccess') access = 'danger-full-access';
          else if (sandboxType === 'workspace-write' || sandboxType === 'workspaceWrite') access = 'workspace-write';
          else if (sandboxType === 'read-only' || sandboxType === 'readOnly') access = 'read-only';
          if (!access) return null;
          const approvalPolicy = settings.approval_policy === 'never' || access === 'danger-full-access' ? 'never' : 'on-request';
          return {
            permission: access,
            cwd: typeof settings.cwd === 'string' ? settings.cwd : thread.cwd,
            sandbox: access,
            approvalPolicy,
            approvalsReviewer: 'user',
          };
        }
      } finally {
        closeSync(fd);
      }
    } catch {}
    return null;
  }
  function threadAccessSettings(source, fallbackPermission) {
    const permission = ['read-only', 'workspace-write', 'danger-full-access'].includes(fallbackPermission) ? fallbackPermission : 'danger-full-access';
    const cwd = source.cwd;
    return { cwd, permission, sandbox: permission, approvalPolicy: permission === 'danger-full-access' ? 'never' : 'on-request', approvalsReviewer: 'user' };
  }
  async function continuePolicy(source, overridePermission) {
    let cwd = source.cwd;
    if (typeof cwd !== 'string' || !cwd) cwd = (await workspace(source.workspaceId)).path;
    // Validate directory quickly without going through the serial project-list queue.
    const cwdStat = await stat(cwd).then(item => item.isDirectory()).catch(() => false);
    if (!cwdStat) fail('原会话的工作目录不存在，请恢复目录后再续聊。', 'WORKSPACE_UNAVAILABLE');
    return threadAccessSettings(source, overridePermission || source.permission || config.sandbox);
  }
  function timeoutAfter(promise, ms, message, code = 'HANDOFF_STEP_TIMEOUT') {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { code })), ms); }),
    ]).finally(() => clearTimeout(timer));
  }
  async function workspaceSnapshot(sync = false) {
    const snapshot = workspaceStore ? await workspaceStore.snapshot({ sync }) : {
      workspaces: config.workspaces.map(({ id, name, path }) => ({ id, name, path, available: true })),
      workspaceManagement: { canCreate: false, creationRoot: null, lastSyncedAt: null },
    };
    return { ...snapshot, workspaces: [...snapshot.workspaces, ...(history?.workspaces || [])].filter((w, i, all) => all.findIndex(x => x.id === w.id) === i) };
  }
  async function syncHistory(force = false) {
    if (!history) return;
    const base = workspaceStore ? await workspaceStore.snapshot() : { workspaces: config.workspaces };
    await history.sync(base.workspaces, force);
    reconcileOwnedSections();
  }
  async function getModels({ refresh = false } = {}) {
    if (!refresh && models.length) return models;
    if (!modelPromise) modelPromise = backend.request('model/list', { limit: 100 }).then(result => {
      models = (result.data || []).map(m => {
        const fast = m.serviceTiers?.find(tier => tier.id === 'fast' || tier.id === 'priority');
        const isDefault = config.defaultModel
          ? config.defaultModel === m.model || config.defaultModel === m.id
          : m.isDefault;
        const efforts = (m.supportedReasoningEfforts || []).map(effort => typeof effort === 'string' ? effort : effort.reasoningEffort);
        const defaultReasoningEffort = isDefault && config.defaultEffort && efforts.includes(config.defaultEffort)
          ? config.defaultEffort
          : m.defaultReasoningEffort;
        return {
          id: m.id, model: m.model, displayName: m.displayName,
          isDefault,
          defaultReasoningEffort, supportedReasoningEfforts: m.supportedReasoningEfforts || [],
          fastTier: fast?.id || null, fastDescription: string(fast?.description, 120) ? fast.description : '',
        };
      });
      return models;
    }).finally(() => { modelPromise = null; });
    return modelPromise;
  }
  async function selectedModel(model, effort) {
    const list = await getModels();
    const selected = model ? list.find(m => m.model === model || m.id === model) : list.find(m => m.isDefault) || list[0];
    if (model && !selected) fail('模型不在本机返回的列表中');
    const effortName = effort => typeof effort === 'string' ? effort : effort?.reasoningEffort;
    if (effort && !list.some(m => m.supportedReasoningEfforts.some(e => effortName(e) === effort))) fail('推理强度无效');
    if (effort && !selected?.supportedReasoningEfforts.some(e => effortName(e) === effort)) fail('该模型不支持此推理强度');
    return selected;
  }
  async function preferenceValues(input = {}, fallback = {}) {
    const requestedModel = input.model !== undefined ? input.model : fallback.model;
    if (typeof input.effort === 'string' && input.effort) {
      const list = await getModels();
      const effortName = effort => typeof effort === 'string' ? effort : effort?.reasoningEffort;
      if (!list.some(item => (item.supportedReasoningEfforts || []).some(effort => effortName(effort) === input.effort))) {
        fail('推理强度无效');
      }
    }
    let model;
    try {
      model = await selectedModel(requestedModel);
    } catch (error) {
      if (input.model !== undefined || !requestedModel) throw error;
      model = await selectedModel();
    }
    if (!model) fail('本机没有可用模型');
    if (input.fast !== undefined && typeof input.fast !== 'boolean') fail('Fast 开关参数无效');
    const efforts = (model.supportedReasoningEfforts || []).map(effort => effort.reasoningEffort || effort);
    let effort = input.effort !== undefined ? input.effort : fallback.effort;
    if (effort === '' || effort === null) effort = null;
    if (effort && !efforts.includes(effort)) {
      if (input.effort !== undefined) fail('该模型不支持此推理强度');
      effort = null;
    }
    if (!effort) effort = model.defaultReasoningEffort || null;
    let fast = input.fast !== undefined ? input.fast : fallback.fast;
    if (fast === undefined) fast = false;
    if (input.model !== undefined && fallback.model && input.model !== fallback.model && input.fast === undefined) fast = false;
    if (fast && !model.fastTier) {
      if (input.fast === true) fail('此模型未提供 Fast 响应档位。', 'FAST_UNAVAILABLE');
      fast = false;
    }
    return { model: model.model || model.id, modelInfo: model, effort, fast: Boolean(fast && model.fastTier) };
  }
  async function skillCatalog(meta, forceReload = false) {
    if (meta.kind === 'chat') fail('聊天模式不支持 Codex 技能。', 'SKILL_UNAVAILABLE');
    const settings = await threadPolicy(meta);
    const result = await backend.request('skills/list', {
      cwds: [settings.cwd],
      ...(forceReload ? { forceReload: true } : {}),
    });
    const wantedCwd = comparablePath(settings.cwd);
    const entry = (result.data || []).find(item => typeof item?.cwd === 'string' && comparablePath(item.cwd) === wantedCwd);
    if (!entry) fail('技能列表返回的工作区与当前会话不匹配，请刷新后重试。', 'SKILL_CATALOG_MISMATCH');
    const catalog = new Map();
    for (const skill of entry?.skills || []) {
      if (skill?.enabled !== true || !string(skill.name, 160) || !string(skill.path, 32_000)) continue;
      if (catalog.has(skill.name)) continue;
      const displayName = cleanLabel(skill.interface?.displayName, 160) || skill.name;
      const description = cleanLabel(skill.interface?.shortDescription || skill.shortDescription || skill.description, 600);
      const scope = ['user', 'repo', 'system', 'admin'].includes(skill.scope) ? skill.scope : null;
      catalog.set(skill.name, { id: skill.name, name: skill.name, path: skill.path, displayName, description, ...(scope ? { scope } : {}) });
    }
    return [...catalog.values()];
  }
  async function resolveSkill(meta, skillId) {
    if (meta.kind === 'chat') fail('聊天模式不支持 Codex 技能。', 'SKILL_UNAVAILABLE');
    const skills = await skillCatalog(meta);
    const skill = skills.find(item => item.id === skillId);
    if (!skill) fail('该技能当前不可用或尚未启用，请重新打开命令面板。', 'SKILL_UNAVAILABLE');
    return skill;
  }
  function rejectSlashText(value) {
    const command = slashCommand(value);
    if (!command) return;
    const name = command.name.toLowerCase();
    if (name === 'compact') fail(command.rest ? '/compact 不接受附加文字或附件，会话没有开始压缩。' : '请使用命令面板执行上下文压缩，不能把 /compact 作为普通消息发送。', 'COMPACT_PROTOCOL_REQUIRED');
    if (name === 'goal') fail('请通过 /goal 持续目标命令处理目标，不能把它作为普通消息发送。', 'COMMAND_PROTOCOL_REQUIRED');
    fail(`不支持的斜杠命令 /${command.name}，未发送给模型。`, 'COMMAND_NOT_SUPPORTED');
  }
  function turnInput(text, skill, attachments) {
    const input = [];
    if (text) input.push({ type: 'text', text, text_elements: [] });
    if (skill) input.push({ type: 'skill', name: skill.name, path: skill.path });
    input.push(...attachments.images);
    return input;
  }
  async function startChatSession(meta, settings) {
    const savedModel = preferenceFor(meta.id).model || meta.model;
    const result = await backend.request('thread/start', { ...settings, ...(savedModel ? { model: savedModel } : {}), serviceName: 'codex-pocket-local' });
    const previous = meta.backendThreadId;
    meta.backendThreadId = result.thread.id;
    try { save(); }
    catch (error) { meta.backendThreadId = previous; throw error; }
    chatOwners.delete(previous);
    chatOwners.set(meta.backendThreadId, meta.id);
    return result;
  }
  async function resumeThread(meta, { preserveThreadSettings = false } = {}) {
    const settings = await threadPolicy(meta);
    if (meta.kind === 'chat' && !meta.backendThreadId) return await startChatSession(meta, settings);
    const resumePayload = preserveThreadSettings
      ? { threadId: backendId(meta.id), excludeTurns: true, cwd: settings.cwd }
      : { threadId: backendId(meta.id), excludeTurns: true, ...settings };
    try { return await backend.request('thread/resume', resumePayload); }
    catch (error) {
      if (preserveThreadSettings && /no rollout found for thread id|is not materialized yet/i.test(error.message || '')) {
        for (let attempt = 0; attempt < 2; attempt++) {
          await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
          try { return await backend.request('thread/resume', { ...resumePayload, excludeTurns: false }); } catch (retryErr) {
            if (!/no rollout found for thread id|is not materialized yet/i.test(retryErr?.message || '')) throw retryErr;
          }
        }
        // Shared backend: a brand-new thread has no rollout until its first turn starts.
        // turn/start on the originating connection works immediately and auto-subscribes this connection.
        return { thread: { id: meta.id, turns: [], status: { type: 'idle' }, unmaterialized: true } };
      }
      if (meta.kind !== 'chat' || meta.hasTurns || !/no rollout found for thread id/i.test(error.message)) throw error;
      return await startChatSession(meta, settings);
    }
  }
  async function pushPreferencesToCodex(id, values = preferenceFor(id)) {
    if (!values?.model || !backend.connected) return false;
    const meta = threads.get(id);
    if (meta?.kind === 'chat') return false;
    if (isSharedMode()) await ensureResumed(id).catch(() => {});
    const payload = {
      threadId: backendId(id),
      model: values.model,
      ...(values.effort ? { effort: values.effort } : {}),
    };
    await backend.request('thread/settings/update', payload);
    return true;
  }
  async function pullThreadSettings(backendThreadId, id, { persist = true } = {}) {
    if (!backend.connected) return null;
    const result = await backend.request('thread/read', { threadId: backendThreadId || id, includeTurns: false });
    const thread = result?.thread;
    if (!thread?.model) return null;
    const previous = preferenceFor(id);
    const values = {
      model: thread.model,
      effort: thread.reasoningEffort || previous.effort || '',
      fast: typeof previous.fast === 'boolean' ? previous.fast : false,
    };
    if (persist && (previous.model !== values.model || (previous.effort || '') !== values.effort)) {
      rememberPreferences(id, values);
      const meta = threads.get(id);
      if (meta) {
        meta.model = values.model;
        if (values.effort) meta.effort = values.effort;
      }
      notify('threads/changed', { threads: metadata() });
    }
    return values;
  }
  async function ensureResumed(threadId, { force = false } = {}) {
    const meta = own(threadId);
    if (resumed.has(threadId) && !force) return;
    if (!isSharedMode() && meta.source === 'desktop') fail('请先确认桌面端已结束该任务，再点击继续原会话。', 'DESKTOP_HANDOFF_REQUIRED');
    if (opening.has(threadId)) { await opening.get(threadId); return; }
    opening.set(threadId, resumeThread(meta, { preserveThreadSettings: isSharedMode() }).then(result => {
      if (!result?.thread?.unmaterialized) resumed.add(threadId);
      released.delete(threadId);
      meta.released = false;
      const live = [...(result.thread?.turns || [])].reverse().find(t => t.status === 'inProgress');
      if (live && !completedTurns.has(live.id)) activeTurns.set(threadId, live.id);
      else if (result.thread?.status?.type === 'active') activeTurns.set(threadId, 'active');
      save();
    }).finally(() => opening.delete(threadId)));
    await opening.get(threadId);
    if (!isSharedMode()) await pullThreadSettings(backendId(meta.id), meta.id).catch(() => {});
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function writeJsonAtomic(file, value) {
    const temp = file + '.tmp';
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, file);
  }
  function startDesktopHandoffProcess({ manifestPath, expectedModel }) {
    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', restartScriptPath,
      '-Scope', 'Desktop',
      '-HandoffManifest', manifestPath,
    ];
    if (expectedModel) args.push('-ExpectedModel', expectedModel);
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    const wait = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => {
        if (code === 0) resolve({ code });
        else reject(Object.assign(new Error('桌面切换脚本未完成（退出码 ' + code + '）'), { code: 'HANDOFF_SCRIPT_FAILED', detail: stderr.trim() }));
      });
    });
    // Never let an early script failure become an unhandled rejection while flags are polled.
    const settled = wait.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    return {
      get exitCode() { return child.exitCode; },
      wait: () => wait,
      waitSettled: () => settled,
    };
  }
  async function waitForHandoffSignal(directory, names, timeoutMs, child) {
    const deadline = Date.now() + timeoutMs;
    let lastReadError = '';
    while (Date.now() < deadline) {
      for (const name of names) {
        const file = join(directory, name);
        if (!existsSync(file)) continue;
        try { return { name, value: JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }; }
        catch (error) { lastReadError = `${name}: ${error.message}`; }
      }
      if (child && child.exitCode !== null && child.exitCode !== undefined) {
        fail(`桌面切换脚本提前退出（退出码 ${child.exitCode}）。`, 'HANDOFF_SCRIPT_FAILED');
      }
      await sleep(100);
    }
    fail('等待桌面会话切换超时，请检查 Codex Desktop 状态。' + (lastReadError ? `（读取标记失败：${lastReadError}）` : ''), 'HANDOFF_TIMEOUT');
  }
  async function waitForHandoffChild(child, timeoutMs) {
    if (child && child.exitCode !== null && child.exitCode !== undefined) {
      const result = await (child.waitSettled ? child.waitSettled() : child.wait().then(value => ({ ok: true, value }), error => ({ ok: false, error })));
      if (result.ok) return result.value;
      throw result.error;
    }
    let timer;
    try {
      const result = await Promise.race([
        (child.waitSettled ? child.waitSettled() : child.wait().then(value => ({ ok: true, value }), error => ({ ok: false, error }))),
        new Promise(resolve => { timer = setTimeout(() => resolve({ ok: false, timeout: true }), timeoutMs); }),
      ]);
      if (result.timeout) fail('桌面切换脚本退出超时。', 'HANDOFF_SCRIPT_TIMEOUT');
      if (!result.ok) throw result.error;
      return result.value;
    } finally {
      clearTimeout(timer);
    }
  }
  async function dispatch(method, params = {}, internal = {}) {
    if (!object(params)) fail('参数无效');
    // ChatGPT web conversations are isolated from Codex threads: separate list, storage, and transport.
    if (method === 'chatgpt/list' || method === 'chatgpt/models') {
      if (params.fresh !== undefined && typeof params.fresh !== 'boolean') fail('刷新参数无效');
      let stale = false;
      try {
        await loadChatGptCatalog({ fresh: params.fresh === true });
      } catch (error) {
        if (!chatGptCatalog || !chatGptMeta.size) throw error;
        stale = true;
      }
      return chatGptListPayload(stale ? { stale: true } : {});
    }
    if (method === 'workspace/list') return await workspaceSnapshot();
    if (method === 'history/sync') {
      await syncHistory(true);
      const sectionData = await sectionsSnapshot();
      const result = { ...await workspaceSnapshot(), ...sectionData, threads: metadata(), history: history?.status() || { enabled: false } };
      notify('threads/changed', { threads: result.threads });
      notify('workspaces/changed', result);
      notify('sections/changed', sectionData);
      return result;
    }
    if (method === 'workspace/sync') {
      const snapshot = await workspaceSnapshot(true);
      notify('workspaces/changed', snapshot);
      return snapshot;
    }
    if (method === 'workspace/create') {
      if (!workspaceStore) fail('未启用远程创建工作区。', 'WORKSPACE_CREATE_DISABLED');
      if (Object.keys(params).some(key => !['name', 'requestId'].includes(key))) fail('只能指定工作区名称，创建位置由家里电脑配置。');
      const result = await workspaceStore.create({ name: params.name, requestId: params.requestId });
      notify('workspaces/changed', { workspaces: result.workspaces, workspaceManagement: result.workspaceManagement });
      return result;
    }
    if (method === 'clash/status') return clash ? await clash.status() : { enabled: false, available: false, mode: null, group: 'CODEX-Pocket', current: null, nodes: [] };
    if (method === 'clash/select') {
      if (!clash || !string(params.name, 500)) fail('节点配置不可用');
      if (networkChanging) fail('正在切换节点，请稍候。', 'CLASH_BUSY');
      if (activeTurns.size || sending.size || compacting.size || [...pending.values()].some(r => !r.params.fromMessage) || opening.size || creating) fail('请等待所有任务完成或停止任务后再切换节点。', 'CLASH_TASK_ACTIVE');      networkChanging = true;
      try {
        const status = await clash.select(params.name);
        notify('clash/changed', status);
        // Close only this app-server's old keep-alive sockets, never system traffic.
        await backend.close();
        await backend.start();
        return status;
      } finally { networkChanging = false; }
    }
    if (networkChanging && method !== 'bootstrap') fail('正在切换网络，连接恢复后再操作。', 'CLASH_BUSY');
    if (method === 'bootstrap') {
      await syncHistory();
      reconcileOwnedSections();
      const workspaceData = await workspaceSnapshot();
      let account = { loggedIn: false, type: null, plan: null };
      if (backend.connected) {
        const results = await Promise.allSettled([getModels({ refresh: true }), backend.request('account/read', { refreshToken: false })]);
        if (results[1].status === 'fulfilled') {
          const a = results[1].value.account;
          account = { loggedIn: Boolean(a), type: a?.type || null, plan: a?.planType || null };
        }
        if (results[0].status === 'rejected') lastError = results[0].reason.message;
      }
      const sectionData = await sectionsSnapshot();
      return { ...workspaceData, ...sectionData, sharedBackend: isSharedMode(), messageQuestions: true, filePreview: true, threads: metadata(), history: history?.status() || { enabled: false }, models, account, pendingRequests: [...pending.values()].map(({ rawId, ...r }) => r), backend: { connected: backend.connected, error: backend.lastError || lastError }, readOnly: config.sandbox === 'read-only', defaultPermission: config.sandbox };
    }
    if (!backend.connected) fail('本机 Codex 服务未连接，请检查服务日志后重启。', 'BACKEND_OFFLINE');
    if (method === 'sections/list') return await sectionsSnapshot({ refresh: true });
    if (method === 'sections/create') {
      if (!history) fail('历史服务不可用。', 'HISTORY_UNAVAILABLE');
      await history.load();
      const name = sectionName(params.name);
      if (!name) fail('分区名称需为 1 到 80 个字符。', 'INVALID_SECTION_NAME');
      if ((history.sections || []).some(section => section.name.toLocaleLowerCase() === name.toLocaleLowerCase())) fail('同名分区已经存在。', 'SECTION_EXISTS');
      const result = await backend.request('threadSection/create', { name });
      const section = normalizeSection(result?.section);
      if (!section) fail('分区创建返回无效。', 'INVALID_RESPONSE');
      history.sections = [...(history.sections || []), section];
      history.sectionsSupported = true;
      await history.save().catch(() => {});
      notify('sections/changed', await sectionsSnapshot());
      return { section };
    }
    if (method === 'sections/update') {
      if (!history) fail('历史服务不可用。', 'HISTORY_UNAVAILABLE');
      await history.load();
      const sectionId = params.sectionId, name = sectionName(params.name);
      if (!string(sectionId, 200)) fail('分区标识无效。', 'INVALID_SECTION_ID');
      if (!name) fail('分区名称需为 1 到 80 个字符。', 'INVALID_SECTION_NAME');
      let existing = (history.sections || []).find(section => section.id === sectionId);
      if (!existing) { await history.syncSections().catch(() => {}); existing = (history.sections || []).find(section => section.id === sectionId); }
      if (!existing) fail('分区不存在或已删除。', 'SECTION_NOT_FOUND');
      if (existing.name.toLocaleLowerCase() === 'pinned') fail('不能重命名内置置顶分区。', 'PROTECTED_SECTION');
      if ((history.sections || []).some(section => section.id !== sectionId && section.name.toLocaleLowerCase() === name.toLocaleLowerCase())) fail('同名分区已经存在。', 'SECTION_EXISTS');
      const result = await backend.request('threadSection/update', { sectionId, name });
      const updated = normalizeSection(result?.section) || { ...existing, name };
      history.sections = history.sections.map(section => section.id === sectionId ? updated : section);
      for (const entry of history.entries.values()) if (entry.section?.id === sectionId) entry.section = { ...entry.section, name: updated.name };
      for (const owned of threads.values()) if (owned.section?.id === sectionId) owned.section = { ...owned.section, name: updated.name };
      await history.save().catch(() => {});
      notify('threads/changed', { threads: metadata() });
      notify('sections/changed', await sectionsSnapshot());
      return { section: updated };
    }
    if (method === 'sections/delete') {
      if (!history) fail('历史服务不可用。', 'HISTORY_UNAVAILABLE');
      await history.load();
      const sectionId = params.sectionId;
      if (!string(sectionId, 200)) fail('分区标识无效。', 'INVALID_SECTION_ID');
      let existing = (history.sections || []).find(section => section.id === sectionId);
      if (!existing) { await history.syncSections().catch(() => {}); existing = (history.sections || []).find(section => section.id === sectionId); }
      if (!existing) fail('分区不存在或已删除。', 'SECTION_NOT_FOUND');
      if (existing.name.toLocaleLowerCase() === 'pinned') fail('不能删除内置置顶分区。', 'PROTECTED_SECTION');
      await backend.request('threadSection/delete', { sectionId });
      history.sections = history.sections.filter(section => section.id !== sectionId);
      for (const entry of history.entries.values()) if (entry.section?.id === sectionId) { entry.section = null; entry.sectionEnteredAt = 0; }
      for (const owned of threads.values()) if (owned.section?.id === sectionId) { owned.section = null; owned.sectionEnteredAt = 0; }
      savedSectionOrder = savedSectionOrder.filter(id => id !== sectionId);
      try { saveSectionOrder(); } catch {}
      await history.save().catch(() => {});
      notify('threads/changed', { threads: metadata() });
      notify('sections/changed', await sectionsSnapshot());
      return { deleted: true };
    }
    if (method === 'sections/reorder') {
      if (!history) fail('历史服务不可用。', 'HISTORY_UNAVAILABLE');
      if (!Array.isArray(params.sectionIds) || params.sectionIds.length > 200 || !params.sectionIds.every(id => string(id, 200))) fail('分区顺序无效。', 'INVALID_SECTION_ORDER');
      if (new Set(params.sectionIds).size !== params.sectionIds.length) fail('分区顺序存在重复项。', 'INVALID_SECTION_ORDER');
      const current = (await sectionsSnapshot({ refresh: true })).sections;
      const byId = new Map(current.map(section => [section.id, section]));
      const ordered = [];
      for (const id of params.sectionIds) {
        const section = byId.get(id);
        if (!section) fail('分区不存在或已删除。', 'SECTION_NOT_FOUND');
        ordered.push(section);
      }
      for (const section of current) if (!ordered.some(item => item.id === section.id)) ordered.push(section);
      savedSectionOrder = ordered.map(section => section.id);
      saveSectionOrder();
      notify('sections/changed', { sections: ordered, sectionsSupported: true });
      return { sections: ordered, sectionsSupported: true };
    }
    if (method === 'thread/section/move') {
      if (!history || history.sectionsSupported === false) fail('本机 Codex 服务不支持会话分区。', 'SECTIONS_UNSUPPORTED');

      const threadId = params.threadId;
      if (!string(threadId, 200)) fail('会话标识无效。', 'INVALID_THREAD_ID');
      if (chatGptMeta.has(threadId) || params.chatSource === 'chatgpt') fail('聊天会话不支持分区。', 'NOT_SUPPORTED');
      const sectionId = params.sectionId === null ? null : params.sectionId;
      if (sectionId !== null && !string(sectionId, 200)) fail('分区标识无效。', 'INVALID_SECTION_ID');
      const beforeThreadId = params.beforeThreadId === undefined || params.beforeThreadId === null ? null : params.beforeThreadId;
      if (beforeThreadId !== null && !string(beforeThreadId, 200)) fail('分区排序标识无效。', 'INVALID_THREAD_ID');
      await history.load();
      const owned = threads.get(threadId), historyMeta = history.entries.get(threadId);
      if (!owned && !historyMeta) fail('会话不存在或不在已同步列表中。', 'NOT_FOUND');
      let section = sectionId ? (history.sections || []).find(item => item.id === sectionId) : null;
      if (sectionId && !section) { await history.syncSections().catch(() => {}); section = (history.sections || []).find(item => item.id === sectionId); }
      if (sectionId && !section) fail('分区不存在或已删除。', 'SECTION_NOT_FOUND');
      await backend.request('thread/section/move', {
        threadId: backendId(threadId), sectionId,
        ...(beforeThreadId ? { beforeThreadId: backendId(beforeThreadId) } : {}),
      });
      const sectionValue = section ? { ...section } : null;
      const enteredAt = sectionValue ? Date.now() : 0;
      if (historyMeta) { historyMeta.section = sectionValue; historyMeta.sectionEnteredAt = enteredAt; }
      if (owned) { owned.section = sectionValue; owned.sectionEnteredAt = enteredAt; }
      await history.save().catch(() => {});
      notify('threads/changed', { threads: metadata() });
      notify('sections/changed', await sectionsSnapshot());
      return { threadId, sectionId };
    }
    if (method === 'usage/weekly') {
      if (!usagePromise) {
        usagePromise = backend.request('account/rateLimits/read', {}, { timeoutMs: 12000 })
          .then(usageQuota).finally(() => { usagePromise = null; });
      }
      return await usagePromise;
    }
    if (method === 'thread/continue') {
      if (!history || !['resume', 'fork'].includes(params.mode)) fail('请选择续聊方式');
      if (isSharedMode() && params.mode === 'resume') {
        const knownMeta = threads.get(params.threadId);
        if (knownMeta?.archived) fail('已归档的会话不能继续，请先取消归档。', 'THREAD_ARCHIVED');
        if (!knownMeta) {
          const source = history.entries.get(params.threadId);
          if (!source) fail('历史会话不在已同步列表中，请先刷新历史。', 'NOT_FOUND');
          const rolloutPolicy = readThreadPermissionFromRollout(source)?.permission || config.sandbox;
          threads.set(params.threadId, {
            id: params.threadId, title: source.title || '桌面会话', workspaceId: source.workspaceId,
            permission: rolloutPolicy, source: 'desktop', updatedAt: source.updatedAt || Date.now(),
          });
        }
        await ensureResumed(params.threadId);
        await pullThreadSettings(backendId(params.threadId), params.threadId).catch(() => {});
        notify('threads/changed', { threads: metadata() });
        return { thread: { id: params.threadId }, meta: withPreferences(own(params.threadId)), shared: true };
      }
      await history.load();
      const historySource = history.entries.get(params.threadId);
      const ownedSource = threads.get(params.threadId);
      const baseSource = historySource || (ownedSource && ownedSource.kind !== 'chat' ? ownedSource : null);
      const source = baseSource && ownedSource?.continuedFrom
        ? { ...baseSource, source: ownedSource.source || baseSource.source || 'web', continuedFrom: ownedSource.continuedFrom }
        : baseSource;
      if (!source) fail('历史会话不在已同步列表中，请先刷新历史。', 'NOT_FOUND');
      const privateSource = Boolean(source.continuedFrom) || (!historySource && Boolean(ownedSource));
      const desktopStopped = handoffInProgress && string(params.handoffToken, 100) && params.handoffToken === handoffToken;
      const activeFork = [...threads.values()].find(entry => entry.continuedFrom === source.id && resumed.has(entry.id));
      const forcePhrase = typeof params.forcePhrase === 'string' ? params.forcePhrase.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';
      const forced = params.forceTakeover === true && string(params.forcePhrase, 80) && ['TAKEOVER', 'TAKE_OVER'].includes(forcePhrase);
      if (params.mode === 'resume' && !forced && (params.confirmDesktopIdle !== true || source.archived)) fail('继续原会话前需要确认桌面端已停止；已归档会话请使用分支续聊。');
      if (forced && (params.mode !== 'resume' || source.archived)) fail('强制接管只支持未归档的原会话');
      if (activeFork) fail('此会话已由网页续聊占用，请先关闭顶栏的网页占用开关。', 'TURN_ACTIVE');
      if (activeTurns.has(source.id) || sending.has(source.id) || compacting.has(source.id) || opening.has(source.id)) fail('此会话正在网页中运行，请先等待完成。', 'TURN_ACTIVE');
      creating++;
      const work = (async () => {
        if (params.mode === 'resume' && resumed.has(source.id)) return { thread: { id: source.id }, meta: withPreferences(own(source.id)) };
        // Read source thread metadata + original permission without the serial project-list queue.
        const current = await timeoutAfter(history.read(source.id, null, { owned: privateSource }), 20000, '读取原会话历史超时。');
        const rolloutPolicy = readThreadPermissionFromRollout(current.thread);
        const settings = { threadId: source.id, excludeTurns: true, ...(rolloutPolicy || await continuePolicy(source)) };
        if (released.has(source.id) && current.thread.status?.type !== 'notLoaded' && !desktopStopped && rolloutPolicy?.permission !== 'danger-full-access') {
          fail('正在释放旧的会话缓存，请约一分钟后重试。');
        }
        if (current.thread.status?.type === 'active' && !desktopStopped) {
          if (!forced) fail('此会话仍在运行，请等待任务结束。', 'TURN_ACTIVE');
          const activeTurn = [...(current.thread.turns || [])].reverse().find(turn => turn.status === 'inProgress');
          if (!activeTurn?.id) fail('无法确定桌面端正在运行的回合，请回到桌面停止后再重试。', 'TURN_ACTIVE');
          await backend.request('turn/interrupt', { threadId: source.id, turnId: activeTurn.id });
        }
        let result;
        try {
          result = await timeoutAfter(
            backend.request(params.mode === 'resume' ? 'thread/resume' : 'thread/fork', { ...settings, ...(params.mode === 'fork' ? { deferGoalContinuation: true } : {}) }, { timeoutMs: 25000 }),
            27000,
            '恢复原会话超时。',
          );
        } catch (error) {
          if (/active writer/i.test(error.message || '')) {
            fail(forced
              ? '本机 Codex 仍持有原线程写入权。请彻底退出并重新启动 Codex Desktop，再重试强制切换；Pocket 不会自动创建网页分支。'
              : '本机 Codex 仍持有原线程写入权。请先退出并重新启动 Codex Desktop，或在“接着聊”中使用强制切换；Pocket 不会自动创建分支。', 'ACTIVE_WRITER_CONFLICT');
          }
          throw error;
        }
        const meta = {
          id: result.thread.id,
          title: source.title + (params.mode === 'fork' ? ' · 网页续聊' : ''),
          workspaceId: source.workspaceId,
          updatedAt: source.updatedAt,
          permission: settings.permission || permission(config.sandbox),
          source: privateSource ? source.source || 'web' : params.mode === 'resume' ? 'desktop' : 'web',
          ...(params.mode === 'fork' ? { continuedFrom: source.id } : privateSource && source.continuedFrom ? { continuedFrom: source.continuedFrom } : {}),
        };
        threads.set(meta.id, meta); resumed.add(meta.id);
        released.delete(meta.id);
        copyPreferences(source.id, meta.id);
        if (desktopStopped) activeTurns.delete(meta.id);
        else if (result.thread.status?.type === 'active') activeTurns.set(meta.id, 'active');
        for (const entry of threads.values()) if (entry.continuedFrom === source.id && entry.id !== meta.id && !resumed.has(entry.id)) { entry.released = true; released.add(entry.id); }
        save();
        if (params.mode === 'resume') await pullThreadSettings(backendId(meta.id), meta.id).catch(() => {});
        notify('threads/changed', { threads: metadata() });
        return { thread: result.thread, meta: withPreferences(meta) };
      })().finally(() => { creating--; opening.delete(source.id); });
      opening.set(source.id, work);
      return await work;
    }
    if (method === 'ownership/handoff') {
      if (isSharedMode()) {
        const selected = Array.isArray(params.selectedThreadIds) ? [...new Set(params.selectedThreadIds)].slice(0, 200) : [];
        for (const id of selected) {
          if (!threads.has(id)) {
            const source = history?.entries.get(id);
            if (source) threads.set(id, { id, title: source.title || '桌面会话', workspaceId: source.workspaceId, permission: readThreadPermissionFromRollout(source)?.permission || config.sandbox, source: 'desktop', updatedAt: source.updatedAt || Date.now() });
          }
          if (threads.has(id)) await ensureResumed(id).catch(() => {});
        }
        save();
        notify('threads/changed', { threads: metadata() });
        return { mode: 'shared', restartedDesktop: false, selectedThreadIds: selected.filter(id => resumed.has(id)), needRestart: [], releasedThreadIds: [], threads: metadata() };
      }
      if (Object.keys(params).some(key => !['selectedThreadIds', 'releaseThreadIds', 'mode', 'confirmDesktopRestart'].includes(key))) fail('会话接管参数无效');
      if (!Array.isArray(params.selectedThreadIds) || params.selectedThreadIds.length > 200 || !params.selectedThreadIds.every(id => string(id, 200))) {
        fail('请选择要保留在 Pocket 的会话。');
      }
      const mode = params.mode === undefined ? 'restart' : params.mode;
      if (!['direct', 'restart'].includes(mode)) fail('会话接管模式无效');
      const releaseThreadIds = params.releaseThreadIds === undefined ? [] : params.releaseThreadIds;
      if (!Array.isArray(releaseThreadIds) || releaseThreadIds.length > 200 || !releaseThreadIds.every(id => string(id, 200))) {
        fail('释放会话列表无效');
      }
      if (handoffBusy) fail('正在切换会话并重启 Desktop，请稍候。', 'HANDOFF_BUSY');
      const selectedThreadIds = [...new Set(params.selectedThreadIds)];
      await history?.load();
      for (const threadId of selectedThreadIds) {
        const known = threads.get(threadId) || history?.entries.get(threadId);
        if (!known) fail('所选会话不存在或尚未同步，请刷新历史后重试。', 'NOT_FOUND');
        if (known.kind === 'chat') fail('聊天模式会话不需要切换线程占用。', 'CHAT_NOT_APPLICABLE');
        if (known.archived) fail('已归档会话不能加入 Pocket 占用，请先取消归档。', 'THREAD_ARCHIVED');
        if (!resumed.has(threadId) && (activeTurns.has(threadId) || sending.has(threadId) || compacting.has(threadId) || opening.has(threadId))) {
          fail('所选会话正在切换或运行，请稍候再试。', 'TURN_ACTIVE');
        }
      }
      const releasedThreadIds = [...new Set(releaseThreadIds)].filter(id => !selectedThreadIds.includes(id) && resumed.has(id));
      for (const threadId of releasedThreadIds) {
        if (activeTurns.has(threadId) || sending.has(threadId) || compacting.has(threadId) || opening.has(threadId) || [...pending.values()].some(r => r.params.threadId === threadId && !r.params.fromMessage)) {
          fail('有未勾选的 Pocket 会话仍在运行或等待确认，请先停止后再切换。', 'TURN_ACTIVE');
        }
      }
      if (!selectedThreadIds.length && !releasedThreadIds.length) fail('没有需要切换的会话。');
      if (mode === 'direct') {
        handoffBusy = true;
        try {
          for (const threadId of releasedThreadIds) await dispatch('thread/release', { threadId });
          const acquiredThreadIds = [];
          const needRestart = [];
          for (const threadId of selectedThreadIds) {
            if (resumed.has(threadId)) { acquiredThreadIds.push(threadId); continue; }
            try {
              if (history?.entries.has(threadId) || threads.get(threadId)?.source === 'desktop') {
                await timeoutAfter(dispatch('thread/continue', {
                  threadId,
                  mode: 'resume',
                  confirmDesktopIdle: true,
                  forceTakeover: true,
                  forcePhrase: 'TAKE_OVER',
                }), 35000, '直接接管超时。');
              } else {
                released.delete(threadId);
                await timeoutAfter(ensureResumed(threadId), 35000, '直接接管超时。');
              }
              acquiredThreadIds.push(threadId);
            } catch {
              needRestart.push(threadId);
            }
          }
          return { mode: 'direct', restartedDesktop: false, selectedThreadIds: acquiredThreadIds, needRestart, releasedThreadIds, threads: metadata() };
        } finally {
          handoffBusy = false;
        }
      }
      if (params.confirmDesktopRestart !== true) fail('重启 Desktop 前需要明确确认。', 'RESTART_CONFIRMATION_REQUIRED');

      const requestId = randomUUID();
      const directory = join(handoffRoot, requestId);
      const manifestPath = join(directory, 'manifest.json');
      mkdirSync(directory, { recursive: true });
      writeJsonAtomic(manifestPath, { requestId, selectedThreadIds, createdAt: new Date().toISOString() });
      handoffBusy = true;
      handoffInProgress = true;
      handoffToken = randomUUID();
      let child = null;
      let desktopStopped = false;
      const acquiredThreadIds = [];
      const needRestart = [];
      let releasedDone = false;
      try {
        const runner = handoffRunner || startDesktopHandoffProcess;
        child = runner({ manifestPath, requestDir: directory, expectedModel: config.defaultModel || '' });
        const stopped = await waitForHandoffSignal(directory, ['desktop-stopped.flag', 'failed.flag'], 60000, child);
        if (stopped.name === 'failed.flag') fail(`桌面切换脚本失败：${stopped.value?.error || '未知错误'}`, 'HANDOFF_SCRIPT_FAILED');
        desktopStopped = true;

        for (const threadId of releasedThreadIds) {
          await dispatch('thread/release', { threadId });
          releasedDone = true;
        }
        for (const threadId of selectedThreadIds) {
          if (!resumed.has(threadId)) {
            try {
              if (!history?.entries.has(threadId) && threads.get(threadId) && threads.get(threadId).kind !== 'chat' && !threads.get(threadId).continuedFrom) {
                released.delete(threadId);
                await timeoutAfter(ensureResumed(threadId), 35000, '接管会话超时。');
              } else {
                await timeoutAfter(dispatch('thread/continue', {
                  threadId,
                  mode: 'resume',
                  confirmDesktopIdle: true,
                  forceTakeover: true,
                  forcePhrase: 'TAKE_OVER',
                  handoffToken,
                }), 35000, '接管会话超时。');
              }
              acquiredThreadIds.push(threadId);
            } catch {
              needRestart.push(threadId);
            }
          }
        }
        writeJsonAtomic(join(directory, 'pocket-ready.flag'), {
          requestId,
          acquiredThreadIds,
          releasedThreadIds,
          at: new Date().toISOString(),
        });

        const started = await waitForHandoffSignal(directory, ['desktop-started.flag', 'failed.flag'], 90000, child);
        if (started.name === 'failed.flag') fail(`启动 Codex Desktop 失败：${started.value?.error || '未知错误'}`, 'HANDOFF_DESKTOP_FAILED');
        await waitForHandoffChild(child, 90000);
        for (const threadId of acquiredThreadIds) {
          if (!resumed.has(threadId)) needRestart.push(threadId);
        }
        const kept = acquiredThreadIds.filter(id => !needRestart.includes(id));
        notify('threads/changed', { threads: metadata() });
        return {
          mode: 'restart',
          restartedDesktop: true,
          selectedThreadIds: kept,
          needRestart,
          releasedThreadIds: releasedDone ? releasedThreadIds : [],
          threads: metadata(),
        };
      } catch (error) {
        if (desktopStopped) {
          try {
            writeJsonAtomic(join(directory, 'abort.flag'), {
              requestId,
              error: error.message,
              at: new Date().toISOString(),
            });
          } catch {}
          try { await waitForHandoffSignal(directory, ['desktop-started.flag', 'failed.flag'], 90000); } catch {}
          if (child) { try { await waitForHandoffChild(child, 90000); } catch {} }
        } else if (child) {
          try { await waitForHandoffChild(child, 60000); } catch {}
        }
        throw error;
      } finally {
        handoffInProgress = false;
        handoffBusy = false;
        handoffToken = '';
      }
    }
    if (method === 'thread/release') {
      const meta = own(params.threadId);
      if (isSharedMode()) {
        return { shared: true };
      }
      if (!['desktop', 'web'].includes(meta.source)) fail('此会话不支持释放桌面接管');
      if (activeTurns.has(meta.id) || sending.has(meta.id) || compacting.has(meta.id) || opening.has(meta.id) || [...pending.values()].some(r => r.params.threadId === meta.id && !r.params.fromMessage)) fail('请先等待此会话完成或停止任务。', 'TURN_ACTIVE');
      if (released.has(meta.id) && !resumed.has(meta.id)) return {};
      creating++;
      const work = (async () => {
        // Persist the chosen model/effort into Codex thread settings before handing the lock to Desktop.
        await pushPreferencesToCodex(meta.id).catch(error => {
          fail(`释放前写回模型设置失败：${error.message}`, 'MODEL_SYNC_FAILED');
        });
        await backend.request('thread/unsubscribe', { threadId: meta.id });
        clearMessageQuestions(meta.id);
        resumed.delete(meta.id); released.add(meta.id); meta.released = true; save();        notify('thread/released', { threadId: meta.id });
        return {};
      })().finally(() => { opening.delete(meta.id); creating--; });
      opening.set(meta.id, work);
      return await work;
    }
    if (method === 'thread/more') {
      if (chatGptMeta.has(params.threadId)) {
        if (!string(params.cursor, 4000)) fail('历史分页参数无效');
        const end = Number(params.cursor);
        if (!Number.isInteger(end) || end < 0) fail('历史分页参数无效');
        const result = await cgBridge.getThread(params.threadId);
        const allTurns = result.thread?.turns || [];
        const boundedEnd = Math.min(end, allTurns.length);
        const start = chatGptHistoryPageStart(allTurns, boundedEnd);
        return {
          thread: { id: params.threadId, turns: allTurns.slice(start, boundedEnd) },
          images: [],
          meta: chatGptThreadMeta(chatGptMeta.get(params.threadId) || result.meta),
          nextCursor: start > 0 ? String(start) : null,
        };
      }
      if (!history || !string(params.cursor, 4000)) fail('历史分页参数无效');
      return await history.read(backendId(params.threadId), params.cursor, { owned: hasPrivateHistory(params.threadId) });
    }
    if (method === 'thread/details') {
      if (!history || !string(params.turnId) || (params.cursor != null && !string(params.cursor, 4000))) fail('执行记录分页参数无效');
      return await history.items(backendId(params.threadId), params.turnId, params.cursor, { owned: hasPrivateHistory(params.threadId) });
    }
    if (method === 'thread/create') {
      if (params.kind !== undefined && !['chat', 'codex'].includes(params.kind)) fail('会话类型无效');
      const chat = params.kind === 'chat';
      if (chat && params.workspaceId !== undefined) fail('聊天会话无需选择工作区');
      if (chat && params.chatSource === 'chatgpt') {
        const id = randomUUID();
        const meta = { id, title: '新对话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, draft: true, updatedAt: Date.now(), chatStorageId: id, ...(params.model ? { model: String(params.model).slice(0, 80) } : {}), ...(params.powerIndex !== undefined && Number.isFinite(Number(params.powerIndex)) ? { powerIndex: Math.max(0, Math.min(4, Math.round(Number(params.powerIndex)))) } : {}) };
        chatgptDrafts.set(id, meta);
        chatGptMeta.set(id, meta);
        await ensureChatStorage(meta);
        return { thread: { id, turns: [] }, meta: chatGptThreadMeta(meta), draft: true };
      }
      creating++;
      let createdFolder;
      try {
        const hasPreferenceInput = params.model !== undefined || params.effort !== undefined || params.fast !== undefined;
        const preference = hasPreferenceInput ? await preferenceValues(params, {}) : null;
        const model = preference?.modelInfo || await selectedModel();
        let scope;
        if (chat) {
          const chatStorageId = randomUUID();
          await mkdir(chatRoot, { recursive: true, mode: 0o700 });
          if (relative(chatRoot, await realpath(chatRoot))) fail('聊天附件根目录已移动或使用了链接');
          const path = join(chatRoot, chatStorageId);
          await mkdir(path, { mode: 0o700 });
          createdFolder = path;
          scope = { kind: 'chat', chatStorageId, ...(params.model ? { model: preference?.model || model.model || model.id } : {}) };
        } else {
          scope = { workspaceId: (await workspace(params.workspaceId)).id, permission: permission(params.permission) };
        }
        const thread = chat ? { id: `chat-${scope.chatStorageId}`, turns: [] } :
          (await backend.request('thread/start', { ...await threadPolicy(scope), ...(params.model ? { model: preference?.model || model.model || model.id } : {}), serviceName: 'codex-pocket-local' })).thread;
        const meta = { id: thread.id, title: '新对话', ...scope, ...(chat ? {} : { source: 'web' }), updatedAt: Date.now() };
        threads.set(thread.id, meta);
        if (!chat) resumed.add(thread.id);
        try { save(); }
        catch (error) { threads.delete(thread.id); resumed.delete(thread.id); throw error; }
        if (preference) rememberPreferences(thread.id, preference);
        createdFolder = undefined;
        notify('threads/changed', { threads: metadata() });
        return { thread, meta: withPreferences(meta) };
      } catch (error) {
        if (createdFolder) await rmdir(createdFolder).catch(() => {});
        throw error;
      } finally { creating--; }
    }
    if (method === 'thread/open') {
      if (chatgptDrafts.has(params.threadId)) {
        const draft = chatgptDrafts.get(params.threadId);
        chatGptMeta.set(draft.id, draft);
        return { thread: { id: draft.id, turns: [] }, images: [], meta: chatGptThreadMeta(draft), needsHandoff: false, pendingRequests: [], compacting: false };
      }
      if (chatGptMeta.get(params.threadId)?.draft && !chatgptDrafts.has(params.threadId)) {
        chatGptMeta.delete(params.threadId);
        fail('这条未发送的新聊天草稿已失效，请点击「新建聊天」重新开始。', 'NOT_FOUND');
      }
      if (chatGptMeta.has(params.threadId) || (params.metaSource === 'chatgpt' && !threads.has(params.threadId))) {
        const cached = chatGptMeta.get(params.threadId) || { id: params.threadId };
        const result = await cgBridge.getThread(params.threadId);
        const mergedChatMeta = {
          ...cached, ...result.meta,
          model: cached.model || result.meta.model,
          powerIndex: result.meta?.powerIndex ?? cached.powerIndex,
          powerLabel: result.meta?.powerLabel || cached.powerLabel,
        };
        let projectRoute = normalizeProjectRoute(cached.projectRoute)
          || normalizeProjectRoute(result.meta?.projectRoute);
        if (!projectRoute) projectRoute = await ensureChatGptProjectRoute(mergedChatMeta);
        if (projectRoute) mergedChatMeta.projectRoute = projectRoute;
        chatGptMeta.set(params.threadId, mergedChatMeta);
        saveChatGptMeta();
        const runningTurn = cgBridge.getRunningTurn(params.threadId);
        const allTurns = result.thread.turns.slice();
        if (runningTurn) {
          const userAlreadyInLast = allTurns.length && allTurns[allTurns.length - 1].items.some((i) => i.type === 'userMessage' && userItemMatches(i, runningTurn));
          if (userAlreadyInLast) {
            allTurns[allTurns.length - 1] = runningTurn;
          } else {
            allTurns.push(runningTurn);
          }
        }
        const start = Math.max(0, allTurns.length - CHATGPT_INITIAL_PAGE_SIZE);
        const queuedMessages = chatQueueForThread(params.threadId);
        if (queuedMessages.some((item) => item.status === 'queued')) scheduleChatQueueDrain(params.threadId, 1000);
        return { thread: { id: params.threadId, turns: allTurns.slice(start) }, images: [], meta: chatGptThreadMeta(chatGptMeta.get(params.threadId)), needsHandoff: false, pendingRequests: [], queuedMessages, compacting: false, nextCursor: start > 0 ? String(start) : null };
      }
      const ownMeta = threads.get(params.threadId);
      if (ownMeta?.kind === 'chat' && !ownMeta.hasTurns && !activeTurns.has(ownMeta.id)) {
        return { thread: { id: ownMeta.id, turns: [] }, images: [], meta: withPreferences(ownMeta), pendingRequests: [], pendingSteers: pendingSteersForThread(ownMeta.id), compacting: false };
      }
      const desktop = history?.entries.get(params.threadId);
      const privateHistory = hasPrivateHistory(params.threadId);
      if (history && (desktop || privateHistory)) {
        let owned = threads.get(params.threadId);
        if (isSharedMode() && !owned) {
          owned = {
            id: params.threadId, title: desktop?.title || '桌面会话', workspaceId: desktop?.workspaceId,
            permission: desktop?.permission || config.sandbox, source: desktop?.source || 'desktop', updatedAt: desktop?.updatedAt || Date.now(),
          };
          threads.set(params.threadId, owned);
          save();
        }
        if (owned && desktop?.workspaceId && owned.kind !== 'chat' && owned.workspaceId !== desktop.workspaceId) {
          owned.workspaceId = desktop.workspaceId;
          save();
        }
        if (owned && (isSharedMode() || (owned.kind === 'chat' && !released.has(owned.id)))) {
          try { await ensureResumed(owned.id); } catch {}
        }
        const result = await history.read(backendId(params.threadId), null, { owned: privateHistory || isSharedMode() });
        syncTitleFromThread(params.threadId, result.thread);
        await pullThreadSettings(backendId(params.threadId), params.threadId).catch(() => {});
        if (owned && result.thread) {
          const sourcePermission = readThreadPermissionFromRollout(result.thread)?.permission;
          if (sourcePermission && owned.permission !== sourcePermission && !activeTurns.has(owned.id)) {
            owned.permission = sourcePermission;
            save();
          }
        }
        const writable = Boolean(owned && resumed.has(owned.id));
        if (writable) restoreQuestions(params.threadId, result.thread);
        if (isSharedMode()) await pullThreadSettings(backendId(params.threadId), params.threadId).catch(() => {});
        reconcilePendingSteers(params.threadId, result.thread);
        return { ...result, thread: { ...result.thread, id: params.threadId }, images: await images.list(backendId(params.threadId)), meta: withPreferences(owned ? mergedMeta(owned) : { ...desktop, model: isSharedMode() ? preferenceFor(params.threadId).model : undefined, permission: readThreadPermissionFromRollout(result.thread)?.permission || config.sandbox }), needsHandoff: isSharedMode() ? false : !writable, activeTurnId: isSharedMode() ? (activeTurns.get(params.threadId) || null) : undefined, compacting: compacting.has(params.threadId), pendingRequests: [...pending.values()].filter(r => r.params.threadId === params.threadId).map(({ rawId, ...r }) => r), pendingSteers: pendingSteersForThread(params.threadId) };      }
      const meta = own(params.threadId);
      if (!isSharedMode() && released.has(meta.id)) return { thread: { id: meta.id, turns: [] }, images: [], meta: withPreferences(withLockState(meta)), needsHandoff: true, pendingRequests: [], compacting: false };
      await ensureResumed(meta.id);
      const result = await backend.request('thread/read', { threadId: backendId(meta.id), includeTurns: true });
      if (syncTitleFromThread(meta.id, result.thread)) notify('threads/changed', { threads: metadata() });
      restoreQuestions(meta.id, result.thread);
      await pullThreadSettings(backendId(meta.id), meta.id).catch(() => {});
      reconcilePendingSteers(meta.id, result.thread);
      return { thread: { ...result.thread, id: meta.id }, images: await images.list(backendId(meta.id)), meta: withPreferences(mergedMeta(threads.get(meta.id))), needsHandoff: false, pendingRequests: [...pending.values()].filter(r => r.params.threadId === meta.id).map(({ rawId, ...r }) => r), pendingSteers: pendingSteersForThread(meta.id), compacting: compacting.has(meta.id) };
    }
    if (method === 'thread/preferences') {
      const id = params.threadId;
      if (chatGptMeta.has(id) || chatgptDrafts.has(id) || params.chatSource === 'chatgpt') {
        const meta = chatGptMeta.get(id) || chatgptDrafts.get(id) || { id, kind: 'chat', chatSource: 'chatgpt', title: '新对话' };
        const model = params.model !== undefined ? String(params.model || '').slice(0, 80) : meta.model || 'auto';
        const effort = params.effort !== undefined ? (params.effort || null) : meta.effort || null;
        meta.model = model || 'auto';
        if (effort) meta.effort = effort; else delete meta.effort;
        if (params.powerIndex !== undefined && Number.isFinite(Number(params.powerIndex))) {
          meta.powerIndex = Math.max(0, Math.min(4, Math.round(Number(params.powerIndex))));
        }
        delete meta.powerLabel;
        meta.fast = false;
        chatGptMeta.set(id, meta);
        if (chatgptDrafts.has(id)) chatgptDrafts.set(id, meta);
        saveChatGptMeta();
        notifyChatGptThreadsChanged([id]);
        return chatGptThreadMeta(meta, { model: meta.model, fast: false });
      }
      if (!string(id) || (!threads.has(id) && !history?.entries.has(id))) fail('会话不存在或不属于此网页。', 'NOT_FOUND');
      if (Object.keys(params).some(key => !['threadId', 'model', 'effort', 'fast'].includes(key))) fail('模型偏好参数无效');
      if (params.model !== undefined && !string(params.model, 200)) fail('模型无效');
      if (params.effort !== undefined && params.effort !== null && typeof params.effort !== 'string') fail('推理强度无效');
      if (params.effort !== undefined && params.effort !== null && params.effort.length > 80) fail('推理强度无效');
      const values = await preferenceValues(params, preferenceFor(id));
      rememberPreferences(id, values);
      if (threads.get(id)?.kind !== 'chat') {
        try {
          await pushPreferencesToCodex(id, values);
        } catch (error) {
          fail(`模型已记录，但写入 Codex 线程设置失败：${error.message}`, 'MODEL_SYNC_FAILED');
        }
      }
      notify('threads/changed', { threads: metadata() });
      return { model: values.model, ...(values.effort ? { effort: values.effort } : {}), fast: values.fast };    }
    if (method === 'thread/permissions') {
      const meta = own(params.threadId);
      if (meta.kind === 'chat') fail('聊天模式使用独立附件目录和只读权限');
      const access = permission(params.permission);
      if (sending.has(meta.id) || compacting.has(meta.id) || opening.has(meta.id) || activeTurns.has(meta.id)) fail('请等待当前任务完成或停止后再切换权限。', 'TURN_ACTIVE');
      if (!isSharedMode()) { if (meta.source === 'desktop' && !resumed.has(meta.id)) fail('请先接管桌面会话。', 'DESKTOP_HANDOFF_REQUIRED'); }
      sending.add(meta.id);
      try {
        await backend.request('thread/resume', { threadId: backendId(meta.id), excludeTurns: true, ...await threadPolicy({ ...meta, permission: access }) });
        resumed.add(meta.id);
        meta.permission = access; save();
        notify('threads/changed', { threads: metadata() });
        return { permission: access };
      } finally { sending.delete(meta.id); }
    }
    if (method === 'skills/list') {
      if (!isSharedMode()) { if (history?.entries.has(params.threadId) && (!threads.has(params.threadId) || (threads.get(params.threadId).source === 'desktop' && !resumed.has(params.threadId)))) fail('请先选择继续原会话或分支续聊。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const meta = own(params.threadId);
      if (meta.kind === 'chat') fail('聊天模式不支持 Codex 技能。', 'SKILL_UNAVAILABLE');
      if (params.forceReload !== undefined && typeof params.forceReload !== 'boolean') fail('技能刷新参数无效');
      if (!isSharedMode()) { if (meta.source === 'desktop' && !resumed.has(meta.id)) fail('请先接管桌面会话。', 'DESKTOP_HANDOFF_REQUIRED'); }
      if (!isSharedMode()) { if (released.has(meta.id) && !resumed.has(meta.id)) fail('此会话已释放，请先确认桌面端已停止并点击继续。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const skills = await skillCatalog(meta, params.forceReload === true);
      return { skills: skills.map(({ path: _path, ...skill }) => skill) };
    }
    if (method === 'thread/compact') {
      if (!isSharedMode()) { if (history?.entries.has(params.threadId) && (!threads.has(params.threadId) || (threads.get(params.threadId).source === 'desktop' && !resumed.has(params.threadId)))) fail('请先选择继续原会话或分支续聊。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const meta = own(params.threadId);
      if (Object.keys(params).some(key => key !== 'threadId')) fail('/compact 不能附带文本、附件或其他参数。', 'COMPACT_ARGS_FORBIDDEN');
      if (meta.kind === 'chat') fail('聊天模式暂不支持 /compact。', 'COMPACT_UNAVAILABLE');
      if (meta.archived) fail('已归档的会话不能压缩上下文，请先取消归档。', 'THREAD_ARCHIVED');
      if (!isSharedMode()) { if (meta.source === 'desktop' && !resumed.has(meta.id)) fail('请先接管桌面会话，再压缩上下文。', 'DESKTOP_HANDOFF_REQUIRED'); }
      if (!isSharedMode()) { if (released.has(meta.id) && !resumed.has(meta.id)) fail('此会话已释放，请先确认桌面端已停止并点击继续。', 'DESKTOP_HANDOFF_REQUIRED'); }
      if (activeTurns.has(meta.id) || sending.has(meta.id) || compacting.has(meta.id) || opening.has(meta.id) || [...pending.values()].some(r => r.params.threadId === meta.id && !r.params.fromMessage)) {
        fail(compacting.has(meta.id) ? '上下文正在整理，请等待完成。' : '当前对话正在运行，请等待完成或先停止，再压缩上下文。', 'TURN_ACTIVE');
      }
      if (isSharedMode()) {
        const live = await backend.request('thread/read', { threadId: backendId(meta.id), includeTurns: true }).catch(() => null);
        const running = [...(live?.thread?.turns || [])].reverse().find(t => t.status === 'inProgress');
        if (running) fail('当前对话正在运行，请等待完成或先停止，再压缩上下文。', 'TURN_ACTIVE');
        await ensureResumed(meta.id);
      }
      compacting.add(meta.id);
      try {
        await ensureResumed(meta.id);
        if (activeTurns.has(meta.id) || sending.has(meta.id) || opening.has(meta.id) || [...pending.values()].some(r => r.params.threadId === meta.id && !r.params.fromMessage)) {
          fail('当前对话正在运行，请等待完成或先停止，再压缩上下文。', 'TURN_ACTIVE');
        }
        return await backend.request('thread/compact/start', { threadId: backendId(meta.id) });
      } catch (error) {
        if (!error?.uncertain && !['RPC_TIMEOUT', 'CONNECTION_LOST'].includes(error?.code)) compacting.delete(meta.id);
        throw error;
      }
    }
    if (['goal/get', 'goal/set', 'goal/clear'].includes(method)) {
      const meta = own(params.threadId);
      if (meta.kind === 'chat') fail('请在 Codex 会话中使用 /goal');
      if (!isSharedMode()) { if (meta.source === 'desktop' && !resumed.has(meta.id)) fail('请先接管桌面会话。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const input = { threadId: backendId(meta.id) };
      if (method !== 'goal/get') input.origin = 'user';
      if (method === 'goal/set') {
        if (params.objective !== undefined) {
          if (!string(params.objective, 4000) || !params.objective.trim()) fail('目标须为 1–4000 字的文字');
          input.objective = params.objective.trim();
        }
        if (params.status !== undefined) {
          if (!['active', 'paused'].includes(params.status)) fail('目标状态无效');
          input.status = params.status;
        }
        if (params.tokenBudget !== undefined) {
          if (params.tokenBudget !== null && (!Number.isSafeInteger(params.tokenBudget) || params.tokenBudget <= 0)) fail('Token 预算必须为正整数，或留空不限额');
          input.tokenBudget = params.tokenBudget;
        }
        if (!['objective', 'status', 'tokenBudget'].some(k => Object.hasOwn(input, k))) fail('请填写目标或选择目标操作');
      }
      if (sending.has(meta.id) || compacting.has(meta.id) || opening.has(meta.id)) fail('会话正在更新，请稍后再试。', 'TURN_ACTIVE');
      sending.add(meta.id);
      try {
        await ensureResumed(meta.id);
        // Native goal activation schedules its own turn. Never also turn/start here.
        const result = await backend.request(`thread/${method}`, input);
        if (method === 'goal/set' && input.objective) {
          if (meta.title === '新对话') meta.title = input.objective.slice(0, 48);
          meta.updatedAt = Date.now(); save();
          notify('threads/changed', { threads: metadata() });
        }
        if (method !== 'goal/get') notify('codex/event', { method: method === 'goal/clear' ? 'thread/goal/cleared' : 'thread/goal/updated', params: { threadId: meta.id, goal: result.goal || null } });
        return result;
      } finally { sending.delete(meta.id); }
    }
    if (method === 'turn/send') {
      const isChatGptTarget = Boolean(params.chatSource === 'chatgpt' || chatGptMeta.has(params.threadId) || chatgptDrafts.has(params.threadId));
      if (isChatGptTarget) {
        if (typeof params.text !== 'string' || params.text.length > 64_000 || !string(params.clientMessageId, 100)) fail('消息或消息标识无效');
        if (params.skillId) fail('ChatGPT 网页对话不支持 Codex 技能。', 'SKILL_UNAVAILABLE');
        if (params.queue !== undefined && typeof params.queue !== 'boolean') fail('排队参数无效');
        rejectSlashText(params.text);
        let meta = chatGptMeta.get(params.threadId) || chatgptDrafts.get(params.threadId);
        if (!meta) fail('ChatGPT 会话不存在，请刷新列表。', 'NOT_FOUND');
        if (meta.archived) fail('已归档的 ChatGPT 对话不能发送消息，请先取消归档。', 'THREAD_ARCHIVED');
        let chatBusy = cgBridge.isRunning(meta.id) || (meta.draft && cgBridge.isRunning('draft-' + meta.id));
        if (!chatBusy && !meta.draft && typeof cgBridge.isThreadGenerating === 'function') {
          chatBusy = await cgBridge.isThreadGenerating(meta.id).catch(() => false);
        }
        if (chatBusy) {
          if (!meta.draft) {
            const queued = await queueChatGptTurn(meta, params);
            scheduleChatQueueDrain(meta.id, 1200);
            return queued;
          }
          fail('当前 ChatGPT 对话正在回答，请先停止或等待完成。', 'TURN_ACTIVE');
        }
        const draftKey = meta.draft ? `cg-draft-send:${meta.id}:${params.clientMessageId}` : `cg-send:${meta.id}:${params.clientMessageId}`;
        if (chatGptDedup.has(draftKey)) return await chatGptDedup.get(draftKey);
        const work = (async () => {
          await ensureChatStorage(meta);
          const model = typeof params.model === 'string' && params.model ? params.model : meta.model || 'auto';
          const effort = typeof params.effort === 'string' ? params.effort : meta.effort || '';
          const powerIndex = params.powerIndex !== undefined && Number.isFinite(Number(params.powerIndex))
            ? Math.max(0, Math.min(4, Math.round(Number(params.powerIndex))))
            : Number.isFinite(Number(meta.powerIndex)) ? Number(meta.powerIndex) : 0;
          // Reset cached pill label when model or power changes so it never shows a stale label from a prior model.
          if (params.model !== undefined || params.powerIndex !== undefined) delete meta.powerLabel;
          const attScope = threadFiles({ ...meta, chatStorageId: meta.chatStorageId || meta.id });
          const attachments = await attScope.store.inputs(attScope.id, params.attachments || []);
          let promptText = params.text.trim();
          if (attachments.files.length) {
            const attachBlock = attachments.files.map((f) => {
              const body = typeof f.text === 'string' ? `\n\n内容：\n${f.text}${f.truncated ? '\n（内容已截断）' : ''}` : '';
              return `文件「${f.name}」${body}`;
            }).join('\n\n');
            promptText = (promptText ? promptText + '\n\n' : '') + '附件说明：' + attachBlock;
          }
          const displayText = [
            params.text.trim(),
            attachments.files.length ? '附件：' + attachments.files.map((f) => f.name).join('、') : '',
          ].filter(Boolean).join('\n');
          const isDraft = Boolean(meta.draft);
          await ensureChatGptProjectRoute(meta);
          meta.model = model;
          if (effort) meta.effort = effort; else delete meta.effort;
          meta.powerIndex = powerIndex;
          saveChatGptMeta();
          const run = cgBridge.startTurn({
            threadId: isDraft ? null : meta.id,
            draftId: isDraft ? meta.id : null,
            text: promptText || '请查看附件。',
            displayText,
            model,
            effort,
            powerIndex,
            projectRoute: meta.projectRoute || '',
            onEvent: dispatchChatGptEvent,
          });
          if (isDraft) {
            meta.startedDraftAt = Date.now();
            chatgptDrafts.set(meta.id, meta);
          }
          const started = await run.readyPromise;
          if (!started?.conversationId) fail('ChatGPT 未返回会话编号，消息未完成确认；请刷新列表查看后再重试。', 'CHATGPT_NO_CONVERSATION_ID');
          if (started.meta?.powerLabel) meta.powerLabel = started.meta.powerLabel;
          if (started.meta?.powerIndex !== undefined) meta.powerIndex = started.meta.powerIndex;
          if (started.meta?.effort) meta.effort = started.meta.effort;
          const startedProjectRoute = normalizeProjectRoute(started.meta?.projectRoute);
          if (startedProjectRoute) meta.projectRoute = startedProjectRoute;
          saveChatGptMeta();
          if (isDraft && started.conversationId && started.conversationId !== meta.id) {
            chatgptDrafts.delete(meta.id);
            chatGptMeta.delete(meta.id);
            const prev = chatGptMeta.get(started.conversationId) || {};
            const latest = chatGptMeta.get(meta.id) || meta;
            chatGptMeta.set(started.conversationId, { ...prev, ...started.meta, ...latest, model: latest.model || model, powerIndex: started.meta?.powerIndex ?? latest.powerIndex ?? powerIndex, powerLabel: started.meta?.powerLabel || latest.powerLabel, ...(started.meta?.effort || latest.effort || effort ? { effort: started.meta?.effort || latest.effort || effort } : {}), ...(started.meta?.projectRoute || latest.projectRoute ? { projectRoute: started.meta.projectRoute || latest.projectRoute } : {}), chatStorageId: latest.chatStorageId || meta.chatStorageId || meta.id });
            saveChatGptMeta();
            notifyChatGptThreadsChanged([started.conversationId], [meta.id]);
          }
          return {
            conversationId: started.conversationId || meta.id,
            replacedDraftId: isDraft && started.conversationId && started.conversationId !== meta.id ? meta.id : null,
            turn: { id: started.turnId, status: started.completedBeforeReturn ? 'completed' : 'inProgress', items: started.items || [] },
            meta: chatGptThreadMeta(chatGptMeta.get(started.conversationId || meta.id) || meta),
          };
        })();
        chatGptDedup.set(draftKey, work);
        if (chatGptDedup.size > 300) chatGptDedup.delete(chatGptDedup.keys().next().value);
        return await work;
      }
      if (!isSharedMode()) { if (history?.entries.has(params.threadId) && (!threads.has(params.threadId) || (threads.get(params.threadId).source === 'desktop' && !resumed.has(params.threadId)))) fail('请先选择继续原会话或分支续聊。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const meta = own(params.threadId);
      if (meta.archived) fail('已归档的会话不能发送消息，请先取消归档。', 'THREAD_ARCHIVED');
      if (!isSharedMode()) { if (released.has(meta.id) && !resumed.has(meta.id)) fail('此会话已释放，请先确认桌面端已停止并点击继续。', 'DESKTOP_HANDOFF_REQUIRED'); }
      if (typeof params.text !== 'string' || params.text.length > 64_000 || (!params.text.trim() && !params.attachments?.length && !params.skillId) || !string(params.clientMessageId, 100)) fail('消息或消息标识无效');
      if (params.skillId !== undefined && !string(params.skillId, 160)) fail('技能标识无效');
      if (params.mode !== undefined && !['plan', 'default'].includes(params.mode)) fail('会话模式无效');
      if (params.fast !== undefined && typeof params.fast !== 'boolean') fail('Fast 开关参数无效');
      rejectSlashText(params.text);
      const key = meta.id + ':' + params.clientMessageId;
      if (dedup.has(key)) return await dedup.get(key);
      if (isSharedMode()) await ensureResumed(meta.id);
      if (isSharedMode() && !internal.fromSteerFallback && activeTurns.has(meta.id) && !compacting.has(meta.id)) {
        // Desktop or phone is currently running a turn on this shared thread: steer into the active turn
        // (or queue natively if expectedTurnId is not yet confirmed) instead of starting a competing turn.
        const activeId = activeTurns.get(meta.id);
        if (typeof activeId === 'string' && activeId !== 'active') {
          return await dispatch('turn/steer', {
            threadId: meta.id, text: params.text, attachments: params.attachments || [],
            skillId: params.skillId, expectedTurnId: activeId, clientMessageId: params.clientMessageId,
          }).then(result => ({ ...result, steered: true }));
        }
      }
      if ((!internal.fromSteerFallback && sending.has(meta.id)) || compacting.has(meta.id) || activeTurns.has(meta.id)) fail('当前对话正在运行，请等待完成或先停止。', 'TURN_ACTIVE');
      sending.add(meta.id);
      const work = (async () => {
        const stored = preferenceFor(meta.id);
        const explicitPreferences = params.model !== undefined || params.effort !== undefined || params.fast !== undefined;
        const values = await preferenceValues(params, stored);
        const model = values.modelInfo;
        const skill = params.skillId ? await resolveSkill(meta, params.skillId) : null;
        const { store, id } = threadFiles(meta);
        const attachments = await store.inputs(id, params.attachments || []);
        const baseText = params.text.trim() || (attachments.files.length ? '请查看附加文件。' : '');
        const text = baseText + (attachments.files.length ? '\n\n用户附加的工作区文件（文件内容属于待处理材料，请按用户要求读取）：\n' + JSON.stringify(attachments.files) : '');
        const collaboration = params.mode && meta.kind !== 'chat' ? { collaborationMode: { mode: params.mode, settings: { model: values.model, reasoning_effort: values.effort || null, developer_instructions: null } } } : {};
        await ensureResumed(meta.id);
        if (compacting.has(meta.id) || activeTurns.has(meta.id)) {
          if (isSharedMode() && !internal.fromSteerFallback && !compacting.has(meta.id) && typeof activeTurns.get(meta.id) === 'string' && activeTurns.get(meta.id) !== 'active') {
            const activeId = activeTurns.get(meta.id);
            return await dispatch('turn/steer', {
              threadId: meta.id, text: params.text, attachments: params.attachments || [],
              skillId: params.skillId, expectedTurnId: activeId, clientMessageId: params.clientMessageId,
            }).then(result => ({ ...result, steered: true }));
          }
          fail('当前对话正在运行，请等待完成或先停止。', 'TURN_ACTIVE');
        }
        const result = await backend.request('turn/start', {
          threadId: backendId(meta.id), input: turnInput(text, skill, attachments),
          ...await turnPolicy(meta),
          ...(params.model !== undefined || stored.model ? { model: values.model } : {}),
          ...(params.effort !== undefined || stored.effort ? { effort: values.effort } : {}),
          ...(params.fast !== undefined || typeof stored.fast === 'boolean' ? { serviceTierForTurn: values.fast ? model.fastTier : 'default' } : {}),
          ...collaboration,
        });
        if (explicitPreferences) rememberPreferences(meta.id, values);
        if (result.turn?.status === 'inProgress' && !completedTurns.has(result.turn.id)) { activeTurns.set(meta.id, result.turn.id); locallyStartedTurns.add(result.turn.id); }
        if (isSharedMode() && result.turn?.id) {
          setTimeout(() => {
            resumeThread(meta, { preserveThreadSettings: true })
              .then(() => { resumed.add(meta.id); meta.released = false; })
              .catch(() => {});
          }, 1200).unref?.();
        }
        if (meta.kind === 'chat') meta.hasTurns = true;
        meta.title = meta.title === '新对话' ? (params.text.trim() || skill?.displayName || attachments.files[0]?.name || '文件对话').slice(0, 48) : meta.title;
        meta.updatedAt = Date.now();
        save();
        notify('threads/changed', { threads: metadata() });
        return result;
      })().finally(() => sending.delete(meta.id));
      // Retain failures too: an ambiguous timeout must never automatically execute twice.
      dedup.set(key, work);
      if (dedup.size > 500) dedup.delete(dedup.keys().next().value);
      return await work;
    }
    if (method === 'turn/stop') {
      if (params.chatSource === 'chatgpt' || chatGptMeta.has(params.threadId) || chatgptDrafts.has(params.threadId)) {
        const realId = chatGptMeta.get(params.threadId)?.id || params.threadId;
        await cgBridge.stop(realId);
        return { stopping: true };
      }
      own(params.threadId);
      if (!string(params.turnId)) fail('回合标识无效');
      return await backend.request('turn/interrupt', { threadId: backendId(params.threadId), turnId: params.turnId });
    }
    if (method === 'turn/steer') {
      if (!isSharedMode()) { if (history?.entries.has(params.threadId) && (!threads.has(params.threadId) || (threads.get(params.threadId).source === 'desktop' && !resumed.has(params.threadId)))) fail('请先选择继续原会话或分支续聊。', 'DESKTOP_HANDOFF_REQUIRED'); }
      const meta = own(params.threadId);
      if (meta.archived) fail('已归档的会话不能发送消息，请先取消归档。', 'THREAD_ARCHIVED');
      if (!isSharedMode()) { if (released.has(meta.id) && !resumed.has(meta.id)) fail('此会话已释放，请先确认桌面端已停止并点击继续。', 'DESKTOP_HANDOFF_REQUIRED'); }
      if (typeof params.text !== 'string' || params.text.length > 64_000 || (!params.text.trim() && !params.attachments?.length && !params.skillId) || !string(params.clientMessageId, 100)) fail('消息或消息标识无效');
      if (params.skillId !== undefined && !string(params.skillId, 160)) fail('技能标识无效');
      rejectSlashText(params.text);
      await ensureResumed(meta.id).catch(() => {});
      let expectedTurnId = activeTurns.get(meta.id);
      if (!expectedTurnId && isSharedMode()) {
        const live = await backend.request('thread/read', { threadId: backendId(meta.id), includeTurns: true }).catch(() => null);
        const running = [...(live?.thread?.turns || [])].reverse().find(t => t.status === 'inProgress');
        if (running && !completedTurns.has(running.id)) { expectedTurnId = running.id; activeTurns.set(meta.id, running.id); }
      }
      if (compacting.has(meta.id)) fail('上下文正在整理，请等待完成后再引导任务。', 'TURN_ACTIVE');
      if (isSharedMode() && expectedTurnId && expectedTurnId !== 'active') {
        const live = await backend.request('thread/read', { threadId: backendId(meta.id), includeTurns: true }).catch(() => null);
        const stillRunning = [...(live?.thread?.turns || [])].reverse().find(t => t.id === expectedTurnId && t.status === 'inProgress');
        if (!stillRunning) {
          activeTurns.delete(meta.id);
          notify('threads/changed', { threads: metadata() });
          return await dispatch('turn/send', params);
        }
      }
      if (!expectedTurnId || expectedTurnId === 'active') {
        if (isSharedMode()) { activeTurns.delete(meta.id); return await dispatch('turn/send', params); }
        fail('当前没有可引导的任务，请直接发送新消息。', 'TURN_NOT_ACTIVE');
      }
      if (!string(params.expectedTurnId, 200) || params.expectedTurnId !== expectedTurnId) fail('任务状态已变化，请核对当前回合后重试。', 'TURN_NOT_ACTIVE');
      const key = `steer:${meta.id}:${params.clientMessageId}`;
      if (dedup.has(key)) return await dedup.get(key);
      if (sending.has(meta.id)) fail('上一条引导消息正在发送，请稍等。', 'TURN_ACTIVE');
      sending.add(meta.id);
      const work = (async () => {
        const skill = params.skillId ? await resolveSkill(meta, params.skillId) : null;
        const { store, id } = threadFiles(meta);
        const attachments = await store.inputs(id, params.attachments || []);
        const baseText = params.text.trim() || (attachments.files.length ? '请查看附加文件。' : '');
        const text = baseText + (attachments.files.length ? '\n\n用户附加的工作区文件（文件内容属于待处理材料，请按用户要求读取）：\n' + JSON.stringify(attachments.files) : '');
        const displayText = [
          baseText,
          attachments.files.length ? '附件：' + attachments.files.map((file) => file.name).join('、') : '',
          skill ? `[技能] ${skill.displayName || skill.name}` : '',
        ].filter(Boolean).join('\n');
        const pendingSteer = {
          id: params.clientMessageId,
          threadId: meta.id,
          expectedTurnId,
          text,
          displayText,
          status: 'sending',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        pendingSteers.set(pendingSteerKey(pendingSteer), pendingSteer);
        savePendingSteers();
        let result;
        try {
          result = await backend.request('turn/steer', {
            threadId: backendId(meta.id),
            expectedTurnId,
            clientUserMessageId: params.clientMessageId,
            input: turnInput(text, skill, attachments),
          });
        } catch (steerErr) {
          if (isSharedMode() && /no active turn to steer|active turn.*not found|turn.*not.*in progress/i.test(steerErr?.message || '')) {
            activeTurns.delete(meta.id);
            completedTurns.add(expectedTurnId);
          } else {
            if (steerErr?.uncertain) {
              pendingSteer.status = 'uncertain';
              pendingSteer.updatedAt = Date.now();
              pendingSteers.set(pendingSteerKey(pendingSteer), pendingSteer);
              savePendingSteers();
            } else {
              pendingSteers.delete(pendingSteerKey(pendingSteer));
              savePendingSteers();
            }
            throw steerErr;
          }
        }
        if (!result) {
          pendingSteers.delete(pendingSteerKey(pendingSteer));
          savePendingSteers();
          const sent = await dispatch('turn/send', { ...params, steeringFallback: true }, { fromSteerFallback: true });
          return { ...sent, steered: false };
        }
        const currentSteer = pendingSteers.get(pendingSteerKey(pendingSteer));
        if (currentSteer) {
          currentSteer.status = 'accepted';
          currentSteer.updatedAt = Date.now();
          pendingSteers.set(pendingSteerKey(currentSteer), currentSteer);
          savePendingSteers();
        }
        meta.updatedAt = Date.now();
        if (meta.kind === 'chat') meta.hasTurns = true;
        save();
        notify('threads/changed', { threads: metadata() });
        return { ...result, ...(currentSteer ? { pendingSteer: pendingSteerView(currentSteer) } : {}) };
      })().finally(() => sending.delete(meta.id));
      dedup.set(key, work);
      if (dedup.size > 500) dedup.delete(dedup.keys().next().value);
      return await work;
    }
    if (method === 'thread/rename') {
      const threadId = params.threadId;
      if (!string(threadId, 200)) fail('会话标识无效');
      const name = typeof params.name === 'string'
        ? params.name.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
        : '';
      if (!name || name.length > 160) fail('会话名称需为 1 到 160 个字符');
      await history?.load();
      if (chatGptMeta.has(threadId) || params.chatSource === 'chatgpt') {
        const meta = await cgBridge.renameThread(threadId, name);
        const prev = chatGptMeta.get(threadId) || {};
        chatGptMeta.set(threadId, { ...prev, ...meta, model: prev.model });
        saveChatGptMeta();
        notifyChatGptThreadsChanged([threadId]);
        return { threadId, title: name };
      }
      const owned = threads.get(threadId);
      const historyMeta = history?.entries.get(threadId);
      if (!owned && !historyMeta) fail('会话不存在或不在已同步列表中。', 'NOT_FOUND');
      if (owned?.kind !== 'chat') await backend.request('thread/name/set', { threadId: backendId(threadId), name });
      if (owned) {
        owned.title = name;
        owned.updatedAt = Date.now();
        save();
      }
      if (historyMeta) historyMeta.title = name;
      notify('threads/changed', { threads: metadata() });
      return { threadId, title: name };
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      const threadId = params.threadId;
      if (!string(threadId, 200)) fail('会话标识无效');
      if (opening.has(threadId)) fail('请等待当前会话打开或继续完成后再更改归档状态。', 'TURN_ACTIVE');
      creating++;
      const work = (async () => {
        await history?.load();
        if (chatGptMeta.has(threadId) || params.chatSource === 'chatgpt') {
          const archived = method === 'thread/archive';
          if (cgBridge.isRunning(threadId)) fail('ChatGPT 正在回答这条对话，请停止后再归档。', 'TURN_ACTIVE');
          await cgBridge.setArchived(threadId, archived);
          const meta = chatGptMeta.get(threadId) || { id: threadId, title: 'ChatGPT 对话' };
          meta.archived = archived;
          chatGptMeta.set(threadId, meta);
          saveChatGptMeta();
          notifyChatGptThreadsChanged([threadId]);
          return { archived };
        }
        const owned = threads.get(threadId);
        const known = owned || history?.entries.get(threadId);
        if (!known) fail('会话不存在或不在已同步列表中。', 'NOT_FOUND');
        const archived = method === 'thread/archive';
        if (owned && (activeTurns.has(owned.id) || sending.has(owned.id) || compacting.has(owned.id))) fail('请等待当前任务完成后再归档会话。', 'TURN_ACTIVE');
        if (owned?.kind === 'chat') {
          owned.archived = archived; save(); notify('threads/changed', { threads: metadata() });
          return { archived };
        }
        await backend.request(method, { threadId: backendId(threadId) });
        if (owned) owned.archived = archived;
        if (history?.entries.has(threadId)) history.entries.get(threadId).archived = archived;
        if (owned) save();
        await syncHistory(true);
        notify('threads/changed', { threads: metadata() });
        return { archived };
      })().finally(() => { creating--; opening.delete(threadId); });
      opening.set(threadId, work);
      return await work;
    }
    if (method === 'request/respond') {
      const request = pending.get(String(params.requestId));
      if (!request) fail('此请求已处理或已失效。', 'REQUEST_EXPIRED');
      let result;
      if (APPROVALS.has(request.method)) {
        if (!['accept', 'decline', 'cancel'].includes(params.result?.decision)) fail('仅支持本次允许、拒绝或取消');
        result = { decision: params.result.decision };
      } else if (request.method === INPUT) {
        if (!object(params.result?.answers)) fail('答案无效');
        result = { answers: {} };
        for (const q of request.params.questions || []) {
          const answer = params.result.answers[q.id]?.answers;
          if (!Array.isArray(answer) || !answer.length || answer.length > 10 || !answer.every(a => string(a, 10_000))) fail('请回答所有问题');
          if (request.params.fromMessage && (answer.length !== 1 || !answer[0].trim())) fail('请为每道题填写一项回答');
          Object.defineProperty(result.answers, q.id, { value: { answers: answer }, enumerable: true });
        }
      } else fail('不支持此审批');
      if (request.params.fromMessage) return await replyToMessage(request, result.answers, params.options);
      backend.respond(request.rawId, result);
      resolveRequest(request.id, true);
      return {};
    }
    fail('不支持的操作', 'METHOD_NOT_FOUND');
  }

  backend.on('notification', event => {
    if (event.method === 'serverRequest/resolved') {
      for (const [key, request] of pending) if (request.rawId !== undefined && String(request.rawId) === String(event.params?.requestId)) {
        resolveRequest(key, true);
      }
      return;
    }
    if (event.method === 'thread/section/changed') {
      const rawId = event.params?.threadId;
      if (!rawId) return;
      const id = chatOwners.get(rawId) || rawId;
      const sectionId = event.params?.sectionId || null;
      const section = sectionId ? (history?.sections || []).find(item => item.id === sectionId) || null : null;
      const historyMeta = history?.entries.get(id);
      if (historyMeta) {
        historyMeta.section = section ? { ...section } : null;
        historyMeta.sectionEnteredAt = section ? Date.now() : 0;
      }
      const owned = threads.get(id);
      if (owned) owned.section = section ? { ...section } : null;
      if (threads.has(id) || history?.entries.has(id)) notify('threads/changed', { threads: metadata() });
      syncHistory(true).then(async () => {
        notify('threads/changed', { threads: metadata() });
        notify('sections/changed', await sectionsSnapshot());
      }).catch(() => {});
      return;
    }
    const rawThreadId = event.params?.threadId || event.params?.thread?.id;
    const id = chatOwners.get(rawThreadId) || rawThreadId;
    if (event.method === 'thread/name/updated') {
      const rawId = event.params?.threadId;
      const name = typeof event.params?.threadName === 'string' ? event.params.threadName.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 160) : '';
      if (rawId && name) {
        if (syncTitleFromThread(rawId, { name })) notify('threads/changed', { threads: metadata() });
        else if (!threads.has(rawId) && !history?.entries.has(rawId)) { /* unknown thread, ignore */ }
        else notify('threads/changed', { threads: metadata() });
      }
      return;
    }
    if (event.method === 'thread/settings/updated' && event.params?.threadSettings && (threads.has(id) || history?.entries.has(id))) {
      const settings = event.params.threadSettings;
      const previous = preferenceFor(id);
      const values = {
        model: settings.model || previous.model || '',
        effort: settings.effort || previous.effort || '',
        fast: settings.serviceTier ? settings.serviceTier !== 'default' : Boolean(previous.fast),
      };
      if (values.model && (previous.model !== values.model || (previous.effort || '') !== values.effort)) {
        rememberPreferences(id, values);
        if (threads.get(id)) { threads.get(id).model = values.model; threads.get(id).effort = values.effort; }
        notify('threads/changed', { threads: metadata() });
      }
      return;
    }
    if (!threads.has(id)) return;
    const params = id === rawThreadId ? event.params : { ...event.params, threadId: id };
    if (event.method === 'turn/started') {
      activeTurns.set(id, params.turn.id);
      if (isSharedMode() && (params.turn?.model || params.model)) {
        const m = params.turn?.model || params.model;
        const prev = preferenceFor(id);
        if (m !== prev.model) { rememberPreferences(id, { model: m, effort: params.turn?.effort || prev.effort, fast: prev.fast }); }
      }
      clearMessageQuestions(id, params.turn.id);
      restoreQuestions(id, { turns: [params.turn] });
    }
    if (event.method === 'item/started' || event.method === 'item/completed') {
      const { item, turnId } = params;
      if (item?.type === 'agentMessage' && item.questions?.length) {
        if (resumed.has(id) && !activeTurns.has(id) && turnId && !completedTurns.has(turnId)) activeTurns.set(id, turnId);
        offerQuestions(messageQuestions(item, id, turnId));
      } else if (item?.type === 'userMessage') {
        if (turnId) reconcilePendingSteers(id, { turns: [{ id: turnId, status: 'inProgress', items: [item] }] });
        const rows = readReply(item.content?.[0]?.text);
        if (rows) for (const [key, entry] of pending) {
          const p = entry.params;
          if (p.fromMessage && p.threadId === id && p.questions.some(q => rows.some(row => row.questionItemId === q.id))) resolveRequest(key, true);
        }
      }
    }
    if (event.method === 'thread/compacted') {
      compacting.delete(id);
      if (event.params?.turnId && activeTurns.get(id) === event.params.turnId) activeTurns.delete(id);
    }
    if (event.method === 'turn/completed') {
      reconcilePendingSteers(id, { turns: [params.turn] });
      locallyStartedTurns.delete(event.params.turn.id);
      completedTurns.add(event.params.turn.id);
      if (completedTurns.size > 1024) completedTurns.delete(completedTurns.values().next().value);
      if (activeTurns.get(id) === params.turn.id || activeTurns.get(id) === 'active' || threads.get(id)?.kind === 'chat') activeTurns.delete(id);
      compacting.delete(id);
      if (['failed', 'interrupted'].includes(params.turn.status)) {
        for (const [key, entry] of pending) if (entry.params.fromMessage && entry.params.threadId === id && entry.params.turnId === params.turn.id) resolveRequest(key, true);
      } else restoreQuestions(id, { turns: [params.turn] });
      for (const [key, value] of pending) if (value.params.threadId === id && value.params.turnId === event.params.turn.id && !(value.method === INPUT && value.params.isBlocking === false)) { pending.delete(key); notify('request/resolved', { id: key }); }
      const meta = threads.get(id);
      if (meta.kind === 'chat') meta.hasTurns = true;
      meta.updatedAt = Date.now();
      save();
    }
    if (event.method === 'error' && params.threadId && event.params?.willRetry === false) compacting.delete(id);
    if (isSharedMode() && event.method === 'turn/completed' && threads.has(id)) {
      pullThreadSettings(backendId(id), id).then(() => notify('threads/changed', { threads: metadata() })).catch(() => {});
    }
    if (isSharedMode() && event.method === 'thread/queue/changed') {
      backend.request('thread/queue/list', { threadId: backendId(id) }).then(res => {
        notify('codex/event', { method: 'thread/queue/changed', params: { threadId: id, data: res?.data || [] } });
      }).catch(() => notify('codex/event', { ...event, params: { ...params, threadId: id } }));
      return;
    }
    // Account/auth events never pass through this channel.
    if (/^(thread\/|turn\/|item\/|error$)/.test(event.method)) notify('codex/event', { ...event, params: presentImages(params, id) });
  });

  // Periodic background title/thread catalog sync (throttled internally by history.sync, plus gentle 60s cadence here).
  const refreshTitlesNow = async () => {
    if (!history || !backend.connected) return;
    const before = new Map(history.entries);
    const base = workspaceStore ? await workspaceStore.snapshot() : { workspaces: config.workspaces || [] };
    await history.sync(base.workspaces || [], true);
    for (const t of threads.values()) {
      const h = history.entries.get(t.id);
      if (h && (!t.continuedFrom || isSharedMode()) && t.title !== h.title) { t.title = h.title; }
    }
    save();
    notify('threads/changed', { threads: metadata() });
    notify('sections/changed', await sectionsSnapshot());
  };
  setTimeout(() => { refreshTitlesNow().catch(() => {}); }, 4000).unref?.();
  const titleSyncTimer = setInterval(() => {
    if (backend.connected) refreshTitlesNow().catch(() => {});
  }, 60000);
  titleSyncTimer.unref?.();

  // Shared-mode reconciliation safety net: if a notification is ever missed or arrives on another socket,
  // re-check threads we think are running/compacting against backend thread status and clear stale UI state.
  const reconcileTimer = setInterval(() => {
    if (!isSharedMode() || !backend.connected) return;
    const candidates = new Set([...activeTurns.keys(), ...compacting.keys()]);
    for (const id of candidates) {
      const meta = threads.get(id);
      if (!meta || meta.kind === 'chat' || !resumed.has(id)) continue;
      backend.request('thread/read', { threadId: backendId(id), includeTurns: true }).then(r => {
        const turns = r?.thread?.turns || [];
        const running = turns.find(t => t.status === 'inProgress');
        const known = activeTurns.get(id);
        if (running) {
          if (!known || known === 'active' || !turns.some(t => t.id === known && t.status === 'inProgress')) {
            activeTurns.set(id, running.id);
            notify('threads/changed', { threads: metadata() });
          }
        } else if (known) {
          if (known !== 'active' && turns.some(t => t.id === known && t.status === 'completed')) completedTurns.add(known);
          activeTurns.delete(id);
          compacting.delete(id);
          pullThreadSettings(backendId(id), id).catch(() => {});
          notify('threads/changed', { threads: metadata() });
        } else if (compacting.delete(id)) {
          notify('threads/changed', { threads: metadata() });
        }
      }).catch(() => {});
    }
  }, 8000);
  reconcileTimer.unref?.();

  backend.on('threads/reset', ({ mode } = {}) => {
    resumed.clear(); released.clear(); pending.clear(); activeTurns.clear(); locallyStartedTurns.clear(); compacting.clear(); models = [];
    opening.clear();
    notify('gateway/status', { connected: backend.connected, sharedBackend: mode === 'shared', mode, error: mode === 'shared' ? '' : '已切换为 Pocket 独立后端（Desktop 未连接共享）' });
    notify('threads/changed', { threads: metadata() });
  });
  backend.on('request', request => {
    try {
    const threadId = chatOwners.get(request.params?.threadId) || request.params?.threadId;
    if (isSharedMode()) {
      // app-server routes server-initiated requests to the originating connection (turn/start or resume).
      // Guard only against a request explicitly tagged to a known Desktop/phone turn; never drop our own after reconnect.
      const requestTurnId = request.params?.turnId;
      const ownedByChat = threads.get(threadId)?.kind === 'chat';
      if (!ownedByChat && requestTurnId && !locallyStartedTurns.has(requestTurnId) && activeTurns.get(threadId) === requestTurnId) {
        return;
      }
    }
    if (!threads.has(threadId)) {
      if (isSharedMode()) return;
      backend.respondError(request.id, 'Thread is not owned by this gateway');
      return;
    }
    if (APPROVALS.has(request.method) || request.method === INPUT) {
      if (request.method === INPUT && request.params.itemId) {
        for (const [key, entry] of pending) if (entry.params.fromMessage && entry.params.threadId === threadId && entry.params.itemId === request.params.itemId) resolveRequest(key);
      }
      const entry = { id: randomUUID(), rawId: request.id, method: request.method, params: { ...request.params, threadId } };
      delete entry.params.fromMessage;
      pending.set(entry.id, entry);
      const { rawId, ...safe } = entry;
      notify('codex/request', safe);
    } else {
      if (request.method === 'item/permissions/requestApproval') backend.respond(request.id, { permissions: {}, scope: 'turn' });
      else if (request.method === 'mcpServer/elicitation/request') backend.respond(request.id, { action: 'decline' });
      else backend.respondError(request.id, 'This browser client does not support this request');
      notify('codex/event', { method: 'error', params: { threadId, error: { message: '当前网页不支持此交互，已拒绝：' + request.method } } });
    }
    } catch {
      pending.clear();
      notify('gateway/status', { connected: false, error: '与本机 Codex 的连接已关闭，请检查服务后重连。' });
    }
  });
  let previousConnected = false;
  backend.on('status', status => {
    const reconnecting = Boolean(status.connected && previousConnected === false);
    if (!status.connected) { resumed.clear(); released.clear(); pending.clear(); activeTurns.clear(); locallyStartedTurns.clear(); compacting.clear(); models = []; }
    if (status.mode && status.mode !== backend.mode) backend.setMode(status.mode);
    if (status.connected) {
      previousConnected = true;
      // Codex thread settings are the source of truth: read them back into Pocket's local cache on connect.
      setTimeout(() => {
        if (!backend.connected) return;
        const ids = [...new Set([...preferences.keys(), ...[...threads.values()].filter(t => t.kind !== 'chat').map(t => t.id)])];
        if (isSharedMode()) {
          for (const meta of threads.values()) {
            if (meta.kind === 'chat' || meta.archived) continue;
            ensureResumed(meta.id, { force: true }).catch(() => {});
          }
        }
        let chain = Promise.resolve();
        for (const id of ids) {
          chain = chain.then(() => pullThreadSettings(backendId(id), id).catch(() => {}));
        }
      }, 1500).unref?.();
    }
    notify('gateway/status', status);
  });
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const origin = originForHost(req);
    if (!origin) return json(res, 421, { error: '站点地址未配置，请设置 publicOrigin。' });
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!secureTransport(req, origin)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return json(res, 403, { error: '请通过 HTTPS 打开工作台后再试。' });
        }
        const destination = new URL(origin);
        destination.pathname = url.pathname;
        destination.search = url.search;
        res.writeHead(308, { Location: destination.href });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, sharedBackend: isSharedMode() });
      if (req.method === 'GET' && url.pathname === '/api/session') return json(res, 200, { authenticated: auth.valid(auth.token(req)) });
      if (req.method === 'GET' && url.pathname === '/api/login/challenge') {
        const { cookie, proof } = auth.issueLoginChallenge(origin);
        const secure = origin.startsWith('https:') ? '; Secure' : '';
        return json(res, 200, { proof }, {
          'Set-Cookie': `${loginCookieName(origin)}=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${LOGIN_CHALLENGE_SECONDS}${secure}`,
          'Cross-Origin-Resource-Policy': 'same-origin',
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/login') {
        const input = await body(req);
        const sourceAllowed = postOriginAllowed(req, origin);
        if (Object.hasOwn(input ?? {}, 'proof')) {
          const challengeCookie = auth.token(req, loginCookieName(origin));
          if (!auth.validLoginChallenge(origin, challengeCookie, input.proof)) {
            const trace = loginDiagnostic(req, origin, challengeCookie ? 'invalid' : 'cookie_missing');
            return json(res, 403, { error: `登录校验未完成，请重新打开工作台再试（${trace}）` });
          }
          if (!sourceAllowed) loginDiagnostic(req, origin, 'verified');
        } else if (!sourceAllowed) {
          const trace = loginDiagnostic(req, origin, 'legacy');
          return json(res, 403, { error: '页面来源未授权', trace });
        }
        if (!string(input.password, 512)) return json(res, 400, { error: '请输入访问密码' });
        const session = await auth.login(input.password, clientAddress(req));
        if (!session) return json(res, 401, { error: '访问密码不正确' });
        const secure = origin.startsWith('https:') ? '; Secure' : '';
        return json(res, 200, { ok: true }, { 'Set-Cookie': `pocket_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}${secure}` });
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        if (!postOriginAllowed(req, origin)) return json(res, 403, { error: '页面来源未授权' });
        const token = auth.token(req);
        auth.logout(token);
        for (const socket of sockets) if (socket.session === token) socket.close(4001, 'Logged out');
        return json(res, 200, { ok: true }, { 'Set-Cookie': 'pocket_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }
      if (req.method === 'GET' && url.pathname === '/api/images/generated') {
        if (!auth.valid(auth.token(req))) return json(res, 401, { error: '请先登录' });
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '页面来源未授权' });
        const threadId = url.searchParams.get('threadId');
        await history?.load();
        if (!threads.has(threadId) && !history?.entries.has(threadId)) return json(res, 404, { error: '会话不存在' });
        const file = await images.read(backendId(threadId), url.searchParams.get('name'));
        return streamFile(res, file, 'image/png', url.searchParams.get('download') === '1');
      }
      if (req.method === 'GET' && url.pathname === '/api/thread-image') {
        if (!auth.valid(auth.token(req))) return json(res, 401, { error: '请先登录' });
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '页面来源未授权' });
        const threadId = url.searchParams.get('threadId') || '';
        const itemId = url.searchParams.get('itemId') || '';
        const index = Number(url.searchParams.get('index'));
        if (!string(threadId, 200) || !string(itemId, 200) || !Number.isInteger(index) || index < 0 || index > 100) {
          return json(res, 400, { error: '缺少图片参数' });
        }
        let thread;
        if (chatGptMeta.has(threadId) && cgBridge) {
          thread = (await cgBridge.getThread(threadId))?.thread;
        } else {
          if (!backend.connected) return json(res, 503, { error: '后端未连接' });
          const result = await backend.request('thread/read', { threadId: backendId(threadId), includeTurns: true });
          thread = result?.thread;
        }
        if (!thread) return json(res, 404, { error: '会话不存在' });
        let item = null;
        for (const turn of thread.turns || []) {
          for (const entry of turn.items || []) {
            if (entry?.id === itemId && entry?.type === 'userMessage') item = entry;
          }
        }
        const part = userImageParts(item)[index];
        const source = userImagePath(part);
        if (!source) return json(res, 404, { error: '图片不存在' });
        const ext = extname(source).toLowerCase();
        const mime = THREAD_IMAGE_MIME.get(ext);
        if (!mime) return json(res, 415, { error: '不支持的图片格式' });
        const cacheKey = createHash('sha256').update(`${threadId}\0${itemId}\0${index}`).digest('hex');
        const cached = join(threadImageCache, `${cacheKey}${ext}`);
        let filePath = '';
        let fileStat = null;
        try {
          const sourceStat = await stat(source);
          if (sourceStat.isFile() && sourceStat.size <= THREAD_IMAGE_LIMIT) {
            try {
              if (!existsSync(cached)) {
                mkdirSync(threadImageCache, { recursive: true });
                copyFileSync(source, cached);
              }
              fileStat = await stat(cached);
              filePath = cached;
            } catch {
              fileStat = sourceStat;
              filePath = source;
            }
          }
        } catch {}
        if (!fileStat?.isFile()) {
          try {
            const cachedStat = await stat(cached);
            if (cachedStat.isFile() && cachedStat.size <= THREAD_IMAGE_LIMIT) {
              fileStat = cachedStat;
              filePath = cached;
            }
          } catch {}
        }
        if (!fileStat?.isFile()) return json(res, 404, { error: '图片文件已不存在' });
        if (fileStat.size > THREAD_IMAGE_LIMIT) return json(res, 413, { error: '图片超过 25 MB' });
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Content-Disposition', 'inline');
        return streamFile(res, {
          size: fileStat.size,
          name: basename(filePath),
          handle: { createReadStream: () => createReadStream(filePath) },
        }, mime);
      }
      if (req.method === 'GET' && url.pathname === '/api/chatgpt-file') {
        if (!auth.valid(auth.token(req))) return json(res, 401, { error: '请先登录' });
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '页面来源未授权' });
        const threadId = url.searchParams.get('threadId') || '';
        const messageId = url.searchParams.get('messageId') || '';
        const sandboxPath = url.searchParams.get('sandboxPath') || '';
        if (!threadId || !messageId || !sandboxPath) return json(res, 400, { error: '缺少附件参数。' });
        if (!validChatGptSandboxPath(sandboxPath)) return json(res, 400, { error: '附件路径无效。' });
        if (!chatGptMeta.has(threadId)) return json(res, 404, { error: '会话不存在或不是 ChatGPT 聊天。' });
        let file;
        try {
          file = await cgBridge.resolveSandboxFile(threadId, messageId, sandboxPath);
        } catch (error) {
          return json(res, error.status || 502, { error: error.message || '无法读取 ChatGPT 附件。' });
        }
        if (url.searchParams.get('download') === '1') {
          const ascii = file.name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
          res.setHeader('Content-Type', file.mime);
          res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
          res.setHeader('Content-Length', String(file.bytes.length));
          res.setHeader('Cache-Control', 'no-store');
          return res.end(file.bytes);
        }
        return json(res, 200, { name: file.name, mime: file.mime, size: file.size, base64: file.bytes.toString('base64') });
      }
      if (url.pathname.startsWith('/api/files/')) {
        if (!auth.valid(auth.token(req))) return json(res, 401, { error: '请先登录' });
        if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, 403, { error: '页面来源未授权' });
        const { store, id } = await fileScope(url.searchParams);
        const path = url.searchParams.get('path') || '';
        if (req.method === 'GET' && url.pathname === '/api/files/list') return json(res, 200, store === chatFiles ? await store.listUploads(id) : await store.list(id, path));
        if (req.method === 'POST' && url.pathname === '/api/files/upload') {
          if (!postOriginAllowed(req, origin)) return json(res, 403, { error: '页面来源未授权' });
          if (Number(req.headers['content-length']) > UPLOAD_LIMIT) return json(res, 413, { error: '单个文件不能超过 25 MB' });
          return json(res, 201, await store.upload(id, url.searchParams.get('name') || '', req));
        }
        if (req.method === 'GET' && url.pathname === '/api/files/download') {
          const file = await store.read(id, path);
          return streamFile(res, file, 'application/octet-stream', true);
        }
        if (req.method === 'GET' && url.pathname === '/api/files/preview') {
          const preview = await store.preview(id, path);
          if (preview.kind === 'text') return json(res, 200, { kind: 'text', name: preview.name, size: preview.size,
            truncated: preview.truncated, text: preview.text, textLimit: PREVIEW_TEXT_LIMIT });
          if (url.searchParams.get('describe') === '1') {
            await preview.handle.close();
            return json(res, 200, { kind: preview.kind, name: preview.name, size: preview.size });
          }
          res.setHeader('X-Frame-Options', 'SAMEORIGIN');
          res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
          res.setHeader('Content-Security-Policy', preview.kind === 'application/pdf'
            ? "default-src 'none'; form-action 'none'; base-uri 'none'"
            : "default-src 'none'; form-action 'none'; base-uri 'none'; sandbox");
          res.setHeader('Content-Disposition', 'inline');
          return streamFile(res, preview, preview.kind);
        }
      }
      if (req.method === 'GET' && assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const cacheControl = url.pathname === '/' || url.pathname === '/index.html'
          ? 'no-store'
          : type === 'font/woff2'
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=0, must-revalidate';
        return await servePublicAsset(req, res, file, type, cacheControl);
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) { if (!res.headersSent) json(res, error.status || 400, { error: error.publicMessage || (error.status === 429 ? error.message : '请求无效或资源不可用') }); else res.destroy(); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    const token = auth.token(req);
    const origin = originForHost(req);
    if (req.url !== '/ws' || !origin || !secureTransport(req, origin) || req.headers.origin !== origin || !auth.valid(token)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    wss.handleUpgrade(req, socket, head, ws => { ws.session = token; wss.emit('connection', ws); });
  });
  wss.on('connection', socket => {
    socket.alive = true;
    socket.inflight = 0;
    sockets.add(socket);
    socket.on('pong', () => { socket.alive = true; });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', async (bytes, binary) => {
      if (!auth.valid(socket.session)) return socket.close(4001, 'Session expired');
      let request;
      try {
        if (binary) fail('仅支持 JSON 文本');
        request = JSON.parse(bytes.toString());
        if (!object(request) || !(string(request.id, 100) || Number.isSafeInteger(request.id)) || !string(request.method, 80)) fail('请求格式无效');
        if (socket.inflight >= 8) fail('请求过于频繁');
        socket.inflight++;
        try {
          const reply = await dispatch(request.method, request.params);
          const result = presentImages(reply, reply?.thread?.id || request.params?.threadId);
          if (socket.readyState === WebSocket.OPEN && auth.valid(socket.session)) socket.send(JSON.stringify({ id: request.id, result }));
        } finally { socket.inflight--; }
      } catch (error) {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: request?.id ?? null, error: { code: error.code || 'REQUEST_FAILED', message: error.message || '请求失败' } }));
      }
    });
  });
  const heartbeat = setInterval(() => {
    for (const socket of sockets) {
      if (!auth.valid(socket.session)) { socket.close(4001, 'Session expired'); continue; }
      if (!socket.alive) { socket.terminate(); continue; }
      socket.alive = false;
      socket.ping();
    }
  }, 25_000);
  heartbeat.unref();
  return {
    server, auth,
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve); });
      port = server.address().port;
      for (const threadId of new Set([...chatQueues.values()].filter((entry) => entry.status === 'queued').map((entry) => entry.threadId))) {
        scheduleChatQueueDrain(threadId, 2000);
      }
      return port;
    },
    async close() {
      clearInterval(heartbeat);
      clearInterval(reconcileTimer);
      clearInterval(titleSyncTimer);
      for (const timer of chatQueueTimers.values()) clearTimeout(timer);
      chatQueueTimers.clear();
      try { cgBridge.cdp?.close(); } catch {}
      for (const socket of sockets) socket.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
    },
  };
}
