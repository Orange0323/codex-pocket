import WebSocket from 'ws';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DEFAULT_CDP_URL = process.env.POCKET_CHATGPT_CDP_URL || 'http://127.0.0.1:9222';
const THREAD_DETAIL_CACHE_VERSION = 2;
const FALLBACK_MODELS = [
  { id: 'auto', model: 'auto', displayName: 'Auto（自动选择）', isDefault: true, supportedReasoningEfforts: [] },
  { id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', supportedReasoningEfforts: [] },
];

export const COMPOSER_EDITOR_SELECTOR = [
  '[contenteditable="true"][data-composer-markdown]',
  'form[data-chatgpt-composer] [contenteditable="true"]',
  '[contenteditable="true"][aria-label="Ask ChatGPT"]',
].join(', ');

const SEND_BUTTON_SELECTOR = 'button[data-testid="send-button"]';
const SEND_BUTTON_LABEL = /^(Send|Send message|发送|发送消息)$/i;

export function pickMainComposer(doc, selector = COMPOSER_EDITOR_SELECTOR) {
  const visible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const preferred = [...doc.querySelectorAll(selector)].find(visible);
  if (preferred) return preferred;
  return [...doc.querySelectorAll('[contenteditable="true"]')].find((el) =>
    visible(el)
    && (el.getAttribute('aria-label') || '') !== 'Start writing'
    && !el.closest('[data-thread-reading-passage], .writing-block-editor')
    && Boolean(el.closest('form'))
  ) || null;
}

export function pickMainSendButton(doc) {
  const visible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const composer = pickMainComposer(doc);
  const form = (composer && (composer.closest('form[data-chatgpt-composer]') || composer.closest('form')))
    || doc.querySelector('form[data-chatgpt-composer]');
  const roots = form ? [form] : [...doc.querySelectorAll('form[data-chatgpt-composer]')];
  const targets = roots.length ? roots : [doc];
  for (const root of targets) {
    const explicit = [...root.querySelectorAll(SEND_BUTTON_SELECTOR)].find(visible);
    if (explicit) return explicit;
    const labelled = [...root.querySelectorAll('button')].find((el) =>
      visible(el) && SEND_BUTTON_LABEL.test((el.getAttribute('aria-label') || '').trim()));
    if (labelled) return labelled;
  }
  return null;
}

function bridgeError(message, code = 'CHATGPT_BRIDGE_ERROR', status) {
  return Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
}

function validSandboxPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/mnt/data/')) return false;
  if (path.endsWith('/') || path.includes('\\') || path.includes('..')) return false;
  if (/[\x00-\x1f\x7f?#]/.test(path)) return false;
  const rest = path.slice('/mnt/data/'.length);
  return rest.length > 0 && rest.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value * 1000);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

export function conversationIdFromChatPath(pathname) {
  let value = String(pathname || '');
  if (/^https?:\/\//i.test(value)) {
    try { value = new URL(value).pathname; } catch {}
  }
  const clean = value.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
  const match = /^\/(?:g\/[^/]+\/)?c\/([^/]+)$/.exec(clean);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

export function normalizeProjectRoute(projectRoute = '') {
  const cleaned = String(projectRoute || '')
    .trim()
    .split(/[?#]/, 1)[0]
    .replace(/^https?:\/\/chatgpt\.com\/?/i, '')
    .replace(/^\/+|\/+$/g, '');
  const route = cleaned.startsWith('g/') ? cleaned.slice(2) : cleaned;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(route) ? route : '';
}

export function chatConversationTargetPath(threadId, projectRoute = '') {
  if (!threadId) return '/';
  const route = normalizeProjectRoute(projectRoute);
  return route
    ? `/g/${encodeURIComponent(route)}/c/${encodeURIComponent(threadId)}`
    : `/c/${encodeURIComponent(threadId)}`;
}

export function messageText(content) {
  if (!content || typeof content !== 'object') return '';
  if ((content.content_type === 'text' || content.content_type === 'multimodal_text') && Array.isArray(content.parts)) {
    const out = [];
    for (const part of content.parts) {
      if (typeof part === 'string') out.push(part);
      else if (part?.content_type === 'text' && typeof part.text === 'string') out.push(part.text);
      else if (part?.content_type === 'image_asset_pointer') out.push('[图片]');
    }
    return out.join(content.content_type === 'multimodal_text' ? '\n' : '');
  }
  return typeof content.text === 'string' ? content.text : '';
}

function messageItemText(item) {
  if (!item) return '';
  if (typeof item.text === 'string') return item.text;
  return (item.content || []).map((part) => part?.text || '').join('\n');
}

function normalizeMessageText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

export function turnMatchesUserText(turn, text) {
  const probe = normalizeMessageText(text).slice(0, 80);
  if (!probe) return Boolean((turn?.items || []).some((item) => item.type === 'userMessage'));
  return (turn?.items || []).some((item) => {
    if (item.type !== 'userMessage') return false;
    return normalizeMessageText(messageItemText(item)).includes(probe);
  });
}


export function slugFromModelLabel(label) {
  return String(label || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
}

export function modelMenuLabelFor(model) {
  const value = String(model || 'auto').trim();
  if (!value || value === 'auto') return 'Default';
  return null;
}

const CAPTURE_HOOK_SOURCE = `
          if (!window.__pocketCaptureInstalled) {
            window.__pocketCaptureInstalled = true;
            const origFetch = window.fetch.bind(window);
            window.fetch = async function(input, init) {
              const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
              let path = '';
              try { path = new URL(rawUrl, location.origin).pathname; } catch (e) {}
              const method = (init && init.method || (typeof input === 'object' && input ? input.method : null) || 'GET').toUpperCase();
              const sendRequest = method === 'POST'
                && (path === '/backend-api/f/conversation' || path === '/backend-api/conversation');
              if (sendRequest) {
                const runCap = window.__pocketChatRun || (window.__pocketChatRun = { streamText: '', buf: '', startedAt: Date.now(), seenBlocks: 0 });
                runCap.startedAt = Date.now();
                runCap.endpoint = path;
                runCap.matchedRequests = (runCap.matchedRequests || 0) + 1;
                const resp = await origFetch(input, init);
                runCap.status = resp.status;
                if (!resp.ok) {
                  try { runCap.error = (await resp.clone().text()).slice(0, 400); } catch (e) {}
                  runCap.done = true;
                  return resp;
                }
                const contentType = String(resp.headers && resp.headers.get ? resp.headers.get('content-type') || '' : '').toLowerCase();
                if (resp.body && contentType.includes('text/event-stream')) {
                  const reader = resp.body.getReader();
                  const dec = new TextDecoder();
                  const stream = new ReadableStream({
                    async pull(ctrl) {
                      try {
                        const { done, value } = await reader.read();
                        if (done) { runCap.done = true; ctrl.close(); return; }
                        runCap.buf += dec.decode(value, { stream: true });
                        const blocks = runCap.buf.split('\\n\\n');
                        runCap.buf = blocks.pop();
                        for (const block of blocks) {
                          runCap.seenBlocks++;
                          if (block.includes('message_stream_complete')) runCap.done = true;
                          runCap.streamText += block + '\\n\\n';
                          if (runCap.streamText.length > 1200000) runCap.streamText = runCap.streamText.slice(-1000000);
                        }
                        ctrl.enqueue(value);
                      } catch (e) { runCap.error = String(e); runCap.done = true; ctrl.error(e); }
                    },
                    cancel() { try { reader.cancel(); } catch (e) {} }
                  });
                  return new Response(stream, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
                }
                return resp;
              }
              return origFetch(input, init);
            };
          }
          return true;`;

export function buildTurns(conversation) {
  const mapping = conversation?.mapping || {};
  const chain = [];
  const seen = new Set();
  let cursor = conversation?.current_node || null;
  if (!cursor || !mapping[cursor]) {
    const leaves = Object.values(mapping).filter((node) => node?.message && !(node.children || []).some((c) => mapping[c]?.message));
    leaves.sort((a, b) => (a.message?.create_time || 0) - (b.message?.create_time || 0));
    cursor = leaves[leaves.length - 1]?.message?.id || null;
  }
  while (cursor && mapping[cursor] && !seen.has(cursor)) {
    seen.add(cursor);
    chain.unshift(mapping[cursor]);
    cursor = mapping[cursor].parent;
  }

  const turns = [];
  const turnActivity = new Map();
  let currentTurn = null;
  let lastMessageId = null;
  for (const node of chain) {
    const msg = node.message;
    if (!msg || msg.metadata?.is_visually_hidden_from_conversation) continue;
    lastMessageId = msg.id || lastMessageId;
    const role = msg.author?.role;
    if (role === 'user') {
      const text = messageText(msg.content).trim();
      if (!text) continue;
      currentTurn = { id: `turn-${msg.id}`, status: 'completed', items: [{ id: msg.id, type: 'userMessage', content: [{ type: 'text', text }] }] };
      turns.push(currentTurn);
      turnActivity.set(currentTurn, { assistantSeen: false, finalReply: false });
    } else if (role === 'assistant') {
      const state = currentTurn ? turnActivity.get(currentTurn) : null;
      if (state) state.assistantSeen = true;
      if (msg.content?.content_type !== 'text') continue;
      if (msg.channel && msg.channel !== 'final') continue;
      if (msg.recipient && msg.recipient !== 'all') continue;
      const text = messageText(msg.content);
      if (!text.trim()) continue;
      if (!currentTurn) {
        currentTurn = { id: `turn-${msg.id}`, status: 'completed', items: [] };
        turns.push(currentTurn);
        turnActivity.set(currentTurn, { assistantSeen: true, finalReply: false });
      }
      currentTurn.items.push({ id: msg.id, type: 'agentMessage', text });
      const currentState = turnActivity.get(currentTurn);
      if (currentState) currentState.finalReply = true;
      if (msg.status === 'in_progress') currentTurn.status = 'inProgress';
    }
  }
  for (const [turn, state] of turnActivity) {
    if (state.assistantSeen && !state.finalReply && turn.status === 'completed') turn.status = 'inProgress';
  }
  return { turns, currentNode: conversation?.current_node || lastMessageId };
}

export function parseConversationSse(sseText) {
  const segments = new Map();
  const order = [];
  let parentId = null;
  let conversationId = null;
  let inputMessageId = null;
  let complete = false;
  let errorMessage = '';

  const ensure = (id) => {
    const key = id || '__current__';
    if (!segments.has(key)) {
      segments.set(key, { id: key, text: '', finished: false });
      order.push(key);
    }
    return segments.get(key);
  };

  for (const line of sseText.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') {
      if (raw === '[DONE]') complete = true;
      continue;
    }
    let obj;
    try { obj = JSON.parse(raw); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (typeof obj.conversation_id === 'string' && obj.conversation_id) conversationId = obj.conversation_id;
    if (obj.type === 'input_message' && obj.input_message?.id) inputMessageId = obj.input_message.id;
    if (obj.type === 'message_stream_complete') complete = true;
    if (obj.type === 'error' || obj.type === 'stream_error') {
      errorMessage = obj.error_message || obj.message || JSON.stringify(obj).slice(0, 300);
    }
    let patchOps = null;
    let messageObj = null;
    if (obj.message && typeof obj.message === 'object') messageObj = obj.message;
    else if (obj.v && typeof obj.v === 'object' && !Array.isArray(obj.v) && obj.v.message) messageObj = obj.v.message;
    else if (obj.o === 'patch' && Array.isArray(obj.v)) patchOps = obj.v;
    else if (Array.isArray(obj.v) && obj.v.some((x) => x && x.p)) patchOps = obj.v;
    else if (typeof obj.p === 'string') patchOps = [obj];
    if (messageObj) {
      if (messageObj.conversation_id) conversationId = messageObj.conversation_id;
      if (messageObj.id) parentId = messageObj.id;
      if (messageObj.author?.role === 'assistant' && messageObj.content?.content_type === 'text') {
        const seg = ensure(messageObj.id);
        const initial = messageText(messageObj.content);
        if (initial) seg.text = initial;
        if (messageObj.status && messageObj.status !== 'in_progress') seg.finished = true;
      }
    }
    if (patchOps) {
      for (const op of patchOps) {
        if (!op || typeof op !== 'object') continue;
        if (op.p === '/message/content/parts/0' && op.o === 'append' && typeof op.v === 'string') {
          ensure(parentId).text += op.v;
        } else if (op.p === '/message/status' && typeof op.v === 'string' && op.v !== 'in_progress') {
          ensure(parentId).finished = true;
        }
      }
    }
  }
  const visible = order.map((k) => segments.get(k)).filter((s) => s.text.trim());
  return { conversationId, inputMessageId, segments: visible, complete, errorMessage };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.opening = null;
  }
  async connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      const timer = setTimeout(() => { try { ws.terminate(); } catch {} reject(bridgeError('连接 ChatGPT 浏览器超时。', 'CHATGPT_CDP_TIMEOUT')); }, 10000);
      ws.once('open', () => { clearTimeout(timer); this.opening = null; resolve(); });
      ws.once('error', (error) => { clearTimeout(timer); this.opening = null; reject(bridgeError('无法连接 ChatGPT 浏览器：' + error.message, 'CHATGPT_CDP_UNAVAILABLE')); });
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(bridgeError(msg.error.message || 'CDP 调用失败'));
          else p.resolve(msg.result);
        }
      });
      ws.on('close', () => {
        this.ws = null;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(bridgeError('ChatGPT 浏览器连接已断开。', 'CHATGPT_CDP_CLOSED')); }
        this.pending.clear();
      });
    });
    return this.opening;
  }
  async send(method, params = {}, timeoutMs = 30000) {
    await this.connect();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw bridgeError('ChatGPT 浏览器连接未就绪。', 'CHATGPT_CDP_UNAVAILABLE');
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(bridgeError('ChatGPT 浏览器响应超时（' + method + '）。', 'CHATGPT_CDP_TIMEOUT')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, timeoutMs = 30000) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (result?.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面脚本执行失败';
      const e = new Error(String(text).slice(0, 400));
      e.code = /POCKET_NOT_LOGGED_IN/.test(String(text)) ? 'CHATGPT_NOT_LOGGED_IN' : 'CHATGPT_PAGE_ERROR';
      throw e;
    }
    return result?.result?.value;
  }
  close() { try { this.ws?.close(); } catch {} }
}

const HELPER_PRELUDE = `const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const COMPOSER_EDITOR_SELECTOR = ${JSON.stringify(COMPOSER_EDITOR_SELECTOR)};
const SEND_BUTTON_SELECTOR = ${JSON.stringify(SEND_BUTTON_SELECTOR)};
const SEND_BUTTON_LABEL = ${SEND_BUTTON_LABEL.toString()};
${pickMainComposer.toString()}
${pickMainSendButton.toString()}
async function api(path, opts = {}) {
  const sRes = await fetch('/api/auth/session', { credentials: 'include' });
  if (!sRes.ok) throw new Error('POCKET_NOT_LOGGED_IN');
  const s = await sRes.json().catch(() => null);
  if (!s || !s.accessToken) throw new Error('POCKET_NOT_LOGGED_IN');
  const headers = { ...(opts.headers || {}), Authorization: 'Bearer ' + s.accessToken };
  const accountId = s.account && s.account.id || (s.accounts && Object.keys(s.accounts)[0]);
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, { credentials: 'include', ...opts, headers });
  return r;
}`;

export function chatSendEvidence(info, { existingThread = false, baseline = {}, sentText = '' } = {}) {
  if (!info) return '';
  if (info.matched > 0) return 'request';
  if (info.earlyText) return 'stream';
  const routeId = conversationIdFromChatPath(info.path || info.url || '');
  if (!existingThread && routeId) return 'route';
  const dom = info.dom || {};
  const composer = String(dom.composerText || '').replace(/\s+/g, ' ').trim();
  const lastUser = String(dom.lastUserText || '').replace(/\s+/g, ' ').trim();
  const beforeLastUser = String(baseline.lastUserText || '').replace(/\s+/g, ' ').trim();
  const prefix = String(sentText || '').slice(0, 160).replace(/\s+/g, ' ').trim();
  if (prefix && lastUser.includes(prefix) && lastUser !== beforeLastUser) return 'user-message';
  const userCount = Number(dom.userCount || 0);
  const previousUserCount = Number(baseline.userCount || 0);
  if (prefix && userCount > previousUserCount && lastUser.includes(prefix)) return 'user-message';
  if (dom.stopVisible && !composer) return 'stop-button';
  return '';
}

export class ChatGptBridge {
  constructor({
    cdpUrl = DEFAULT_CDP_URL,
    cacheDir = null,
    sendClickGraceMs = 9_000,
    sendConfirmTimeoutMs = 24_000,
    noStreamTimeoutMs = 120_000,
    streamTimeoutMs = 15 * 60_000,
    refreshAttempts = 10,
    refreshDelayMs = 1000,
    asyncPollMs = 1200,
    asyncIdleGraceMs = 30_000,
    modelOpenRetries = 20,
    modelOpenRetryMs = 250,
  } = {}) {
    this.cdpUrl = cdpUrl.replace(/\/+$/, '');
    this.cacheDir = cacheDir;
    this.sendClickGraceMs = sendClickGraceMs;
    this.sendConfirmTimeoutMs = sendConfirmTimeoutMs;
    this.noStreamTimeoutMs = noStreamTimeoutMs;
    this.streamTimeoutMs = streamTimeoutMs;
    this.refreshAttempts = refreshAttempts;
    this.refreshDelayMs = refreshDelayMs;
    this.asyncPollMs = asyncPollMs;
    this.asyncIdleGraceMs = asyncIdleGraceMs;
    this.modelOpenRetries = modelOpenRetries;
    this.modelOpenRetryMs = modelOpenRetryMs;
    this.threadDetailCache = new Map();
    this.cacheWrites = new Set();
    this.cdp = null;
    this.targetId = null;
    this.ensurePromise = null;
    this.modelsCache = null;
    this.modelsCachedAt = 0;
    this.threadsCache = new Map();
    this.running = new Map();
    this.seq = 0;
    this.uiTail = Promise.resolve();
  }

  withUiLock(fn) {
    const run = this.uiTail.then(fn, fn);
    this.uiTail = run.then(() => {}, () => {});
    return run;
  }

  async ensurePage() {
    if (this.ensurePromise) return await this.ensurePromise;
    this.ensurePromise = this.ensurePageUnlocked().finally(() => { this.ensurePromise = null; });
    return await this.ensurePromise;
  }

  async ensurePageUnlocked() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const listRes = await fetch(this.cdpUrl + '/json/list', { signal: AbortSignal.timeout(8000) });
        if (!listRes.ok) throw new Error('HTTP ' + listRes.status);
        const targets = await listRes.json();
        let page = targets.find((t) => t.type === 'page' && t.id === this.targetId && /^https:\/\/chatgpt\.com/.test(t.url));
        if (!page) page = targets.find((t) => t.type === 'page' && /^https:\/\/chatgpt\.com/.test(t.url));
        if (!page) {
          page = await (await fetch(this.cdpUrl + '/json/new?https%3A%2F%2Fchatgpt.com%2F', { method: 'PUT', signal: AbortSignal.timeout(8000) })).json();
        }
        const reusable = this.cdp && this.cdp.wsUrl === page.webSocketDebuggerUrl
          && (this.cdp.ws?.readyState === WebSocket.OPEN || this.cdp.ws?.readyState === WebSocket.CONNECTING || this.cdp.opening);
        if (!reusable) {
          this.cdp?.close();
          this.cdp = new CdpClient(page.webSocketDebuggerUrl);
        }
        this.targetId = page.id;
        await this.cdp.connect();
        await this.cdp.send('Page.enable').catch(() => {});
        return this.cdp;
      } catch (error) {
        this.cdp?.close();
        this.cdp = null;
        if (attempt === 2) {
          throw bridgeError('无法连接家里电脑上的 ChatGPT 浏览器（WSL remote-chromium 127.0.0.1:9222）。请确认 remote-chromium 容器和 remote-chromium-cdp-bridge 服务在运行。详情：' + error.message, 'CHATGPT_CDP_UNAVAILABLE');
        }
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }

  async callInPage(fnBody, timeoutMs = 30000) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cdp = await this.ensurePage();
      try {
        return await cdp.evaluate('(async () => { ' + HELPER_PRELUDE + ' return await (' + fnBody + ')(); })()', timeoutMs);
      } catch (error) {
        if (attempt === 0 && (error.code === 'CHATGPT_CDP_CLOSED' || /连接已断开|连接未就绪|closed before the connection|Execution context was destroyed|Target closed|No target|Session closed/i.test(error.message))) {
          this.cdp?.close(); this.cdp = null;
          continue;
        }
        if (error.code === 'CHATGPT_NOT_LOGGED_IN' || /POCKET_NOT_LOGGED_IN/.test(error.message)) {
          const loginUrl = process.env.POCKET_CHATGPT_LOGIN_URL || ''; throw bridgeError(`远程浏览器里的 ChatGPT 尚未登录。请打开家里的 Remote Chromium${loginUrl ? `（${loginUrl}）` : ''}登录 chatgpt.com 后再试。`, 'CHATGPT_NOT_LOGGED_IN');
        }
        throw error;
      }
    }
  }

  async cdpMouseClickPoint(x, y) {
    const cdp = await this.ensurePage();
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 45));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  }

  async cdpPressKey(key, code, vk) {
    const cdp = await this.ensurePage();
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  }

  async cdpClickElementByJs(findExpr) {
    const point = await this.callInPage(`() => {
      const el = (${findExpr})();
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      const left = Math.max(1, r.left);
      const right = Math.min(innerWidth - 1, r.right);
      const top = Math.max(1, r.top);
      const bottom = Math.min(innerHeight - 1, r.bottom);
      if (right - left < 4 || bottom - top < 4) return null;
      const middleX = (left + right) / 2;
      const middleY = (top + bottom) / 2;
      const candidates = [
        [middleX, middleY],
        [middleX, Math.min(bottom - 12, top + Math.min(24, (bottom - top) / 2))],
        [middleX, Math.max(top + 12, bottom - Math.min(24, (bottom - top) / 2))],
      ];
      for (const [x, y] of candidates) {
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) return { x, y };
      }
      return null;
    }`, 15000);
    if (!point) return false;
    await this.cdpMouseClickPoint(point.x, point.y);
    return true;
  }

  async ensureChatGptMode() {
    for (let step = 0; step < 2; step++) {
      const mode = await this.callInPage(`() => {
        const btn = document.querySelector('button[aria-label*="Switch mode"]');
        return btn ? (btn.getAttribute('aria-label') || '') : '';
      }`, 10000);
      if (!mode || !/codex/i.test(mode.replace(/chatgpt/i, '')) && !/current mode:\s*codex/i.test(mode)) return true;
      if (!/current mode:\s*codex/i.test(mode)) return true;
      const clickedBtn = await this.cdpClickElementByJs(`() => document.querySelector('button[aria-label*="Switch mode"]')`);
      if (!clickedBtn) return true;
      await new Promise((r) => setTimeout(r, 650));
      const clickedItem = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')].find(el => el.getBoundingClientRect().width > 0 && /^ChatGPT\b/i.test((el.textContent || el.innerText || '').trim()))`);
      await new Promise((r) => setTimeout(r, 900));
      if (!clickedItem) {
        await this.cdpClickElementByJs(`() => document.querySelector('button[aria-label*="Switch mode"]')`);
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!clickedItem) throw bridgeError('容器浏览器已切到 Codex 模式，且自动切回 ChatGPT 模式失败；请手动在容器里切回 ChatGPT。', 'CHATGPT_MODE_SWITCH_FAILED');
    }
    return true;
  }

  static menuPageHelpers() {
    return `
      function __ah(el) {
        let p = el ? el.parentElement : null;
        while (p && p.nodeType === 1) {
          if (p.getAttribute('aria-hidden') === 'true' || (p.hasAttribute && p.hasAttribute('inert'))) return true;
          p = p.parentElement;
        }
        return false;
      }
      function __vis(el) {
        if (!el || __ah(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      function __norm(s) { return (s || '').trim().replace(/\\s+/g, ' '); }
      function __menus() {
        return [...document.querySelectorAll('[role="menu"]')]
          .filter(m => m.getBoundingClientRect().width > 0)
          .sort((a, c) => a.getBoundingClientRect().left - c.getBoundingClientRect().left);
      }
      function __reasoningSlider() {
        const wrap = [...document.querySelectorAll('[data-reasoning-slider="true"]')]
          .find(el => !__ah(el) && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
        if (!wrap) return null;
        const inner = wrap.querySelector('[role="slider"]');
        return inner || wrap;
      }
      function __sliders() {
        const reasoning = __reasoningSlider();
        if (reasoning) return [reasoning];
        return [...document.querySelectorAll('[role="slider"]')].filter(el => {
          if (__ah(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const max = Number(el.getAttribute('aria-valuemax'));
          return Number.isFinite(max) && max <= 10;
        });
      }
      function __statusEl() {
        return [...document.querySelectorAll('[role="status"]')].find(e => {
          const text = e.textContent || '';
          return !__ah(e) && (/of \\d/.test(text) || /共\\s*\\d+\\s*档|第\\s*\\d+\\s*档/.test(text));
        }) || null;
      }
      function __countFromStatus(text) {
        const m = (text || '').match(/of (\\d+)/) || (text || '').match(/共\\s*(\\d+)\\s*档/);
        return m ? Number(m[1]) : null;
      }
      function __labelFromStatus(text) {
        return __norm((text || '').split(/[,，]/)[0].replace(/第\\s*\\d+\\s*档.*$/, ''));
      }
      function __olderEntry() {
        const menus = __menus();
        const main = menus[0];
        if (!main) return null;
        return [...main.querySelectorAll('[role="menuitem"]')].find(el => __vis(el) && el.getAttribute('aria-haspopup') === 'menu' && /Older models|旧版模型/i.test(el.innerText || '')) || null;
      }
      function __toggle() {
        return [...document.querySelectorAll('[data-model-picker-view-toggle="true"]')].find(el => __vis(el)) || null;
      }
    `;
  }

  async modelMenuState() {
    return await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const menus = __menus();
      const mainMenu = menus[0] || null;
      const mainRadios = mainMenu ? [...mainMenu.querySelectorAll('[role="menuitemradio"]')].filter(__vis) : [];
      const sliders = __sliders();
      const statusEl = __statusEl();
      const slider = sliders[0] || null;
      const btn = document.querySelector('button[aria-label="Select ChatGPT model"]');
      const labelEl = [...document.querySelectorAll('[data-model-selection-label]')].find(el => !__ah(el)) || null;
      const headerModel = labelEl ? __norm(labelEl.textContent) : '';
      const statusText = statusEl ? __norm(statusEl.textContent) : null;
      const count = statusText ? __countFromStatus(statusText) : null;
      const powerLabel = statusText ? __labelFromStatus(statusText) : '';
      const simpleView = Boolean(slider) && (Boolean(statusText) || Boolean(__reasoningSlider()));
      const view = simpleView ? 'simple' : (mainRadios.length ? 'advanced' : (menus.length ? 'other' : 'closed'));
      const subLabels = [];
      for (const sub of menus.slice(1)) {
        for (const el of [...sub.querySelectorAll('[role="menuitemradio"]')].filter(__vis)) {
          const t = __norm(el.innerText);
          if (t) subLabels.push(t);
        }
      }
      const olderEntry = __olderEntry();
      return {
        expanded: Boolean(menus.length || (btn && btn.getAttribute('aria-expanded') === 'true')),
        view,
        pill: btn ? __norm(btn.innerText) : '',
        effort: btn?.getAttribute('data-selected-reasoning-effort') || null,
        modelKey: headerModel || null,
        labels: mainRadios.map(el => __norm(el.innerText)).filter(Boolean),
        checked: mainRadios.filter(el => el.getAttribute('aria-checked') === 'true').map(el => __norm(el.innerText)),
        hasOlder: Boolean(olderEntry),
        olderLabels: [...new Set(subLabels)].filter(t => !mainRadios.some(m => __norm(m.innerText) === t)),
        power: slider ? {
          position: Number(slider.getAttribute('aria-valuenow') || 0),
          min: Number(slider.getAttribute('aria-valuemin') || 0),
          max: Number(slider.getAttribute('aria-valuemax') ?? 4),
          count: count || Number(slider.getAttribute('aria-valuemax') || 4) - Number(slider.getAttribute('aria-valuemin') || 0) + 1 || 5,
          label: powerLabel,
          status: statusText || '',
          headerModel,
          headerText: __norm(headerModel + ' ' + powerLabel),
        } : null,
      };
    }`, 10000);
  }

  async closeModelMenuIfOpen() {
    for (let i = 0; i < 3; i++) {
      const state = await this.modelMenuState().catch(() => null);
      if (!state || !state.expanded) return;
      const clicked = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')].find(el => el.getBoundingClientRect().width > 0)`);
      if (!clicked) await this.cdpPressKey('Escape', 'Escape', 27);
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  async openModelMenu() {
    await this.ensureChatGptMode();
    let state = await this.modelMenuState().catch(() => null);
    if (state?.expanded) return state;
    let opened = false;
    for (let attempt = 0; attempt <= this.modelOpenRetries; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, this.modelOpenRetryMs));
        state = await this.modelMenuState().catch(() => null);
        if (state?.expanded) return state;
      }
      opened = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')].find(el => el.getBoundingClientRect().width > 0)`).catch(() => false);
      if (opened) break;
    }
    if (!opened) throw bridgeError('找不到 ChatGPT 模型选择按钮，页面可能还在加载。', 'CHATGPT_MODEL_SELECT_FAILED');
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const next = await this.modelMenuState();
      if (next.expanded) {
        await new Promise((r) => setTimeout(r, 450));
        return await this.modelMenuState();
      }
    }
    return await this.modelMenuState();
  }

  async switchModelPickerView(targetView) {
    const isReady = (s) => Boolean(s.expanded) && (targetView === 'advanced'
      ? s.view === 'advanced' && (s.labels || []).length > 0
      : s.view === 'simple' && Boolean(s.power));
    let state = await this.modelMenuState();
    if (!state.expanded) {
      state = await this.openModelMenu();
    }
    for (let i = 0; i < 12 && !isReady(state); i++) {
      if (state.expanded && (state.view === 'simple' || state.view === 'advanced')) {
        await this.cdpClickElementByJs(`() => {
          ${ChatGptBridge.menuPageHelpers()}
          return __toggle();
        }`);
      }
      await new Promise((r) => setTimeout(r, 650));
      state = await this.modelMenuState();
    }
    return state;
  }

  async clickVisibleModelOption(labels) {
    const wanted = labels.filter(Boolean).map(String);
    const focused = await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const wanted = ${JSON.stringify(wanted)};
      const norm = s => __norm(s).toLowerCase();
      const menus = __menus();
      if (!menus[0]) return false;
      const items = [...menus[0].querySelectorAll('[role="menuitemradio"]')].filter(__vis);
      for (const label of wanted) {
        const target = norm(label);
        const hit = items.find(el => {
          const t = norm(el.innerText);
          return t === target || t.startsWith(target + ' ');
        });
        if (hit) {
          hit.focus();
          return document.activeElement === hit || hit.contains(document.activeElement);
        }
      }
      return false;
    }`, 10000);
    if (!focused) return false;
    await new Promise((r) => setTimeout(r, 80));
    await this.cdpPressKey('Enter', 'Enter', 13);
    return true;
  }

  async hoverVisibleOlderEntry() {
    const rect = await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const el = __olderEntry();
      if (!el) return null;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`, 10000);
    if (!rect) return false;
    const cdp = await this.ensurePage();
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x + 1, y: rect.y });
    return true;
  }

  async clickVisibleOlderEntry() {
    // Clicking closes the popover in Radix submenus; open it with ArrowRight on the focused item.
    const focused = await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const el = __olderEntry();
      if (!el) return false;
      el.focus();
      return document.activeElement === el || el.contains(document.activeElement);
    }`, 10000);
    if (!focused) return false;
    await this.cdpPressKey('ArrowRight', 'ArrowRight', 39);
    await new Promise((r) => setTimeout(r, 450));
    const state = await this.modelMenuState();
    return (state.olderLabels || []).length > 0;
  }

  async clickVisibleOlderOption(label) {
    const focused = await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const menus = __menus();
      const labelNorm = __norm(${JSON.stringify(label)}).toLowerCase();
      for (const sub of menus.slice(1).reverse()) {
        const hit = [...sub.querySelectorAll('[role="menuitemradio"]')].find(el => __vis(el) && __norm(el.innerText).toLowerCase() === labelNorm);
        if (hit) {
          hit.focus();
          return document.activeElement === hit || hit.contains(document.activeElement);
        }
      }
      return false;
    }`, 10000);
    if (!focused) return false;
    await new Promise((r) => setTimeout(r, 80));
    await this.cdpPressKey('Enter', 'Enter', 13);
    return true;
  }

  slugCandidatesForModel(modelSlug) {
    const base = String(modelSlug || 'auto').trim().toLowerCase() || 'auto';
    if (base === 'auto') return ['Default', '默认'];
    const cached = (this.modelsCache || []).find((m) => String(m.model || m.id || '').toLowerCase() === base);
    const candidates = [];
    if (cached?.menuLabel) candidates.push(cached.menuLabel);
    if (cached?.displayName && !cached.older) candidates.push(cached.displayName.replace(/（.*?）/g, '').trim());
    return [...new Set(candidates.filter(Boolean))];
  }

  async pickModelFromList(modelSlug) {
    const slugLower = String(modelSlug || 'auto').trim().toLowerCase() || 'auto';
    const state = await this.switchModelPickerView('advanced');
    if (state.view !== 'advanced' || !(state.labels || []).length) return false;
    const slugify = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
    const looseLabel = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    if (slugLower === 'auto') {
      const defaultLabel = state.labels.find((l) => /^(Default|默认)/i.test(l));
      if (!defaultLabel) return false;
      const clicked = await this.clickVisibleModelOption([defaultLabel]);
      if (clicked) await new Promise((r) => setTimeout(r, 1000));
      return clicked;
    }

    const candidates = this.slugCandidatesForModel(slugLower);
    const mainMatch = state.labels.find((label) => slugify(label) === slugLower)
      || candidates.map((c) => state.labels.find((label) => looseLabel(label) === looseLabel(c))).find(Boolean);

    if (mainMatch) {
      const clicked = await this.clickVisibleModelOption([mainMatch]);
      if (clicked) await new Promise((r) => setTimeout(r, 1000));
      return clicked;
    }

    if (!state.hasOlder) return false;
    await this.hoverVisibleOlderEntry();
    let latest = state;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      latest = await this.modelMenuState();
      if ((latest.olderLabels || []).length) break;
    }
    if (!(latest.olderLabels || []).length) {
      await this.clickVisibleOlderEntry().catch(() => false);
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 200));
        latest = await this.modelMenuState();
        if ((latest.olderLabels || []).length) break;
      }
    }
    const olderLabel = (latest.olderLabels || []).find((label) => slugify(label) === slugLower);
    if (!olderLabel) {
      await this.cdpPressKey('Escape', 'Escape', 27).catch(() => {});
      return false;
    }
    const clicked = await this.clickVisibleOlderOption(olderLabel);
    if (clicked) await new Promise((r) => setTimeout(r, 1000));
    return clicked;
  }

  async setPowerIndex(targetIndex) {
    const state = await this.switchModelPickerView('simple');
    if (!state.power) {
      throw bridgeError('当前会话页面没有可用的思考档位滑块，未发送消息以避免用错档位。', 'CHATGPT_POWER_UNAVAILABLE');
    }
    await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const wrap = [...document.querySelectorAll('[data-reasoning-slider="true"]')].find(el => !__ah(el));
      const sl = __sliders()[0];
      const target = wrap || sl;
      if (!target) return false;
      target.focus();
      return true;
    }`, 10000);

    const readSlider = async () => await this.callInPage(`() => {
      ${ChatGptBridge.menuPageHelpers()}
      const sl = __sliders()[0];
      const st = __statusEl();
      return {
        value: sl ? Number(sl.getAttribute('aria-valuenow')) : -1,
        min: sl ? Number(sl.getAttribute('aria-valuemin') || 0) : 0,
        max: sl ? Number(sl.getAttribute('aria-valuemax') ?? 4) : 4,
        count: st ? (__countFromStatus(st.textContent) || 5) : 5,
        label: st ? __labelFromStatus(st.textContent) : '',
        status: st ? __norm(st.textContent) : null,
      };
    }`, 10000);

    let cur = await readSlider();
    const target = Math.max(cur.min ?? 0, Math.min(Number.isFinite(Number(targetIndex)) ? Math.round(Number(targetIndex)) : 0, cur.max ?? 4));
    for (let step = 0; step < 12 && cur.value !== target && cur.value >= 0; step++) {
      const right = cur.value < target;
      await this.cdpPressKey(right ? 'ArrowRight' : 'ArrowLeft', right ? 'ArrowRight' : 'ArrowLeft', right ? 39 : 37);
      await new Promise((r) => setTimeout(r, 200));
      cur = await readSlider();
    }
    return cur;
  }

  powerPillLabelFromHeader(power, fallbackModel) {
    if (!power) return null;
    const label = String(power.label || '').trim();
    const zhMap = { Instant: '即时', Light: '轻量', Medium: '标准', High: '高级', 'Extra High': '超高', Pro: '专业' };
    const localLabel = zhMap[label] || label;
    if (fallbackModel && fallbackModel !== 'auto') {
      const short = String(power.headerModel || fallbackModel).replace(/^GPT-/i, '').replace(/\s+/g, ' ').trim();
      return `${short} ${localLabel}`;
    }
    if (/^Instant$/i.test(label)) return '即时';
    return power.headerText ? power.headerText.replace(label, localLabel).replace(/\s+/g, ' ').trim() : localLabel;
  }

  modelMatchesHeader(modelSlug, headerModel, powerCount) {
    const slugLower = String(modelSlug || 'auto').toLowerCase();
    if (slugLower === 'auto') return powerCount === 5;
    const normalize = (value) => String(value || '').trim().toLowerCase()
      .replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').replace(/^gpt-/, '');
    const wanted = normalize(modelSlug);
    const got = normalize(headerModel);
    return Boolean(got) && (got === wanted || got.startsWith(wanted + '-'));
  }

  async readCurrentPowerSelection() {
    const state = await this.modelMenuState();
    return {
      powerIndex: state.power ? state.power.position : null,
      powerCount: state.power ? state.power.count : 5,
      powerLabel: state.power?.label || null,
      powerHeader: state.power?.headerText || state.pill || null,
      headerModel: state.power?.headerModel || state.modelKey || '',
      pill: state.pill,
      effort: state.effort || '',
      modelKey: state.modelKey || null,
      checked: state.checked || [],
    };
  }

  async applyChatModelAndPower(model = 'auto', powerIndex = 0) {
    return await this.withUiLock(async () => await this._applyChatModelAndPowerUnlocked(model, powerIndex));
  }

  async _applyChatModelAndPowerUnlocked(model = 'auto', powerIndex = 0) {
    const modelSlug = String(model || 'auto').trim() || 'auto';
    const targetPower = Number.isFinite(Number(powerIndex)) ? Math.max(0, Math.min(4, Math.round(Number(powerIndex)))) : 0;
    try {
      await this.openModelMenu();
      const picked = await this.pickModelFromList(modelSlug);
      if (!picked) {
        await this.closeModelMenuIfOpen();
        throw bridgeError(`ChatGPT 模型列表中找不到或无法选择「${modelSlug === 'auto' ? '默认' : modelSlug}」（可能受套餐额度限制），未发送消息。`, 'CHATGPT_MODEL_SELECT_FAILED');
      }
      const slider = await this.setPowerIndex(targetPower);
      if (!slider || slider.value < 0) {
        throw bridgeError('思考档位滑块状态读取失败，未发送消息。', 'CHATGPT_POWER_SELECT_FAILED');
      }
      const clampedTarget = Math.max(Number(slider.min || 0), Math.min(Number(slider.max ?? 4), targetPower));
      if (slider.value !== clampedTarget) {
        throw bridgeError(`思考档位切换未生效（目标第 ${clampedTarget + 1} 档，当前第 ${Number(slider.value) + 1} 档），未发送消息。`, 'CHATGPT_POWER_SELECT_FAILED');
      }
      const confirmed = await this.readCurrentPowerSelection();
      if (!this.modelMatchesHeader(modelSlug, confirmed.headerModel, confirmed.powerCount)) {
        throw bridgeError(`模型切换未生效：目标「${modelSlug === 'auto' ? '默认' : modelSlug}」，当前实际是「${confirmed.headerModel || confirmed.pill || '未知'}」（可能受套餐额度限制），未发送消息。`, 'CHATGPT_MODEL_SELECT_FAILED');
      }
      await this.closeModelMenuIfOpen();
      const afterClose = await this.readCurrentPowerSelection();
      const effortMap = { Instant: 'none', Light: 'low', Medium: 'medium', High: 'high', 'Extra High': 'xhigh' };
      const label = modelSlug === 'auto' && confirmed.powerLabel === 'Instant'
        ? '即时'
        : this.powerPillLabelFromHeader({ label: confirmed.powerLabel, headerModel: confirmed.headerModel, headerText: confirmed.powerHeader }, modelSlug === 'auto' ? null : modelSlug);
      return {
        powerIndex: confirmed.powerIndex ?? targetPower,
        powerCount: confirmed.powerCount,
        powerLabel: confirmed.powerLabel || slider.label || '',
        label,
        pill: label,
        effort: effortMap[confirmed.powerLabel] || confirmed.effort || '',
        headerModel: confirmed.headerModel || '',
        checked: confirmed.checked || [],
        modelKey: confirmed.modelKey || null,
      };
    } catch (error) {
      await this.closeModelMenuIfOpen().catch(() => {});
      throw error;
    }
  }

  translateOfficialPill(pillText) {
    const raw = String(pillText || '').trim().replace(/\s+/g, ' ');
    if (!raw) return raw;
    const map = { Instant: '即时', Light: '轻量', Medium: '标准', High: '高级', 'Extra High': '超高' };
    if (map[raw]) return map[raw];
    for (const [en, zh] of Object.entries(map)) {
      if (raw.endsWith(' ' + en)) return raw.slice(0, -(en.length + 1)) + ' ' + zh;
    }
    return raw;
  }

  async selectChatModel(model, powerIndex = null) {
    const modelSlug = String(model || 'auto').trim() || 'auto';
    const target = powerIndex === null || powerIndex === undefined ? (modelSlug === 'auto' ? 0 : null) : Number(powerIndex);
    if (target === null) {
      await this.withUiLock(async () => {
        try {
          await this.openModelMenu();
          const picked = await this.pickModelFromList(modelSlug);
          await this.closeModelMenuIfOpen().catch(() => {});
          if (!picked) throw bridgeError(`ChatGPT 模型列表中找不到或无法选择「${modelSlug}」。`, 'CHATGPT_MODEL_SELECT_FAILED');
        } catch (error) {
          await this.closeModelMenuIfOpen().catch(() => {});
          throw error;
        }
      });
      return true;
    }
    await this.applyChatModelAndPower(modelSlug, target);
    return true;
  }

  toMeta(item, originHint) {
    const id = item.id || item.conversation_id;
    const title = (item.title || 'ChatGPT 对话').trim() || '新对话';
    const templateId = typeof item.conversation_template_id === 'string' ? item.conversation_template_id.trim() : '';
    const gizmoId = (typeof item.gizmo_id === 'string' && item.gizmo_id.trim())
      || (/^g-p-/i.test(templateId) ? templateId : null);
    const meta = {
      id,
      title,
      kind: 'chat',
      chatSource: 'chatgpt',
      source: 'chatgpt',
      archived: Boolean(item.is_archived),
      origin: item.conversation_origin || originHint || null,
      starred: Boolean(item.is_starred),
      gizmoId,
      createdAt: parseTimestampMs(item.create_time),
      updatedAt: parseTimestampMs(item.update_time),
    };
    this.threadsCache.set(id, meta);
    return meta;
  }

  async listProjects() {
    const rawItems = await this.callInPage(`async () => {
      const all = [];
      let cursor = '';
      const seenCursors = new Set();
      for (let page = 0; page < 20; page++) {
        const query = 'conversations_per_gizmo=0&owned_only=false'
          + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
        const r = await api('/backend-api/gizmos/snorlax/sidebar?' + query);
        if (!r.ok) throw new Error('读取 ChatGPT 项目列表失败（HTTP ' + r.status + '）');
        const j = await r.json();
        const items = Array.isArray(j.items) ? j.items : (Array.isArray(j.data) ? j.data : []);
        all.push(...items);
        const next = typeof j.cursor === 'string' ? j.cursor : (typeof j.next_cursor === 'string' ? j.next_cursor : '');
        if (!next || !items.length || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return all;
    }`, 45000);

    const projects = new Map();
    const clean = (value, max = 240) => {
      if (typeof value !== 'string') return '';
      return value.replace(/\s+/g, ' ').trim().slice(0, max);
    };
    const iconNames = {
      archive: '▣', book: '📘', brain: '🧠', briefcase: '💼', calendar: '▦',
      camera: '◉', chart: '▥', clock: '◷', code: '</>', compass: '✦',
      'currency-dollar': '💲', database: '▤', file: '▱', flag: '⚑', flask: '🧪',
      folder: '▱', gamepad: '🎮', globe: '🌐', heart: '♥', home: '⌂',
      lightbulb: '💡', link: '↗', list: '☷', logs: '📊', mail: '✉', music: '♫',
      note: '✎', palette: '🎨', pencil: '✎', plant: '🌿', rocket: '🚀',
      search: '⌕', shield: '🛡', shopping: '🛒', sparkles: '✨', star: '★',
      stethoscope: '🩺', target: '◎', terminal: '>_', trophy: '🏆', user: '👤',
      users: '👥', video: '▶', wrench: '⚙', zap: '⚡',
    };
    const projectIcon = (value) => {
      const raw = clean(value, 40);
      if (!raw) return '';
      if (!/^[a-z0-9_-]+$/i.test(raw)) return [...raw].slice(0, 4).join('');
      return iconNames[raw.toLocaleLowerCase()] || '▱';
    };
    for (const item of Array.isArray(rawItems) ? rawItems : []) {
      const outer = item?.gizmo && typeof item.gizmo === 'object' ? item.gizmo : {};
      const gizmo = outer?.gizmo && typeof outer.gizmo === 'object' ? outer.gizmo : (item?.gizmo || item || {});
      const display = gizmo?.display && typeof gizmo.display === 'object' ? gizmo.display : {};
      const id = clean(gizmo.id || gizmo.gizmo_id || item?.gizmo_id || outer?.id, 160);
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
      const name = clean(display.name || gizmo.name || item?.name, 120) || '未命名项目';
      const description = clean(display.description || gizmo.description, 320);
      const emoji = projectIcon(display.emoji || gizmo.emoji);
      const theme = clean(display.theme || gizmo.theme, 80);
      const shortUrl = clean(display.short_url || gizmo.short_url, 500);
      const rawUpdated = display.updated_at ?? gizmo.updated_at ?? outer.updated_at
        ?? gizmo.update_time ?? outer.update_time ?? item?.updated_at ?? item?.update_time;
      const updatedAt = rawUpdated ? parseTimestampMs(rawUpdated) : null;
      projects.set(id, {
        id,
        name,
        description,
        emoji,
        theme,
        shortUrl,
        archived: Boolean(display.is_archived ?? gizmo.is_archived ?? outer.is_archived ?? item?.is_archived),
        starred: Boolean(display.is_starred ?? gizmo.is_starred ?? outer.is_starred ?? item?.is_starred),
        updatedAt,
      });
    }
    return [...projects.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name));
  }

  async listThreads() {
    const data = await this.callInPage(`async () => {
      async function fetchAll(qs) {
        const all = [];
        let offset = 0;
        const limit = 100;
        for (let page = 0; page < 10; page++) {
          const r = await api('/backend-api/conversations?limit=' + limit + '&offset=' + offset + '&order=updated&' + qs);
          if (!r.ok) throw new Error('读取 ChatGPT 会话列表失败（HTTP ' + r.status + '）');
          const j = await r.json();
          const items = Array.isArray(j.items) ? j.items : [];
          all.push(...items);
          offset += items.length;
          if (!items.length || (j.total != null && offset >= j.total) || items.length < limit) break;
        }
        return all;
      }
      const normalP = fetchAll('exclude_conversation_origin=tpp&expand=false&hide_snorlax=false&is_archived=false&is_starred=false');
      const tppP = fetchAll('conversation_origin=tpp&expand=false&hide_snorlax=false&is_archived=false&is_starred=false').catch(() => []);
      const archivedP = fetchAll('is_archived=true&limit=100').catch(() => []);
      const [normal, tpp, archived] = await Promise.all([normalP, tppP, archivedP]);
      return { normal, tpp, archived };
    }`, 60000);

    const merged = new Map();
    for (const it of data.normal || []) merged.set(it.id, this.toMeta(it, null));
    for (const it of data.tpp || []) merged.set(it.id, this.toMeta(it, 'tpp'));
    for (const it of data.archived || []) merged.set(it.id, this.toMeta(it, null));
    const result = [...merged.values()].map((m) => ({ ...m, hasActiveTurn: this.isRunning(m.id) }));
    result.sort((a, b) => b.updatedAt - a.updatedAt);
    return result;
  }

  async getThread(conversationId, { fresh = false } = {}) {
    const knownMeta = this.threadsCache.get(conversationId) || null;
    const cacheMatchesList = updatedAt => !knownMeta || Number(updatedAt || 0) + 2000 >= Number(knownMeta.updatedAt || 0);
    const memory = this.threadDetailCache.get(conversationId);
    if (!fresh && memory && cacheMatchesList(memory.updatedAt)) {
      return { thread: { id: conversationId, turns: memory.payload.thread.turns }, meta: { ...memory.payload.meta, ...(knownMeta || {}), kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt' } };
    }
    if (!fresh && this.cacheDir) {
      try {
        const disk = JSON.parse(await readFile(this.detailCacheFile(conversationId), 'utf8'));
        const freshEnough = knownMeta ? cacheMatchesList(disk.updatedAt) : Date.now() - Number(disk.savedAt || 0) < 10 * 60_000;
        if (freshEnough && disk.version === THREAD_DETAIL_CACHE_VERSION && Array.isArray(disk.turns)) {
          const payload = { thread: { id: conversationId, turns: disk.turns }, meta: disk.meta };
          this.threadDetailCache.set(conversationId, { updatedAt: disk.updatedAt, payload });
          return { thread: payload.thread, meta: { ...payload.meta, ...(knownMeta || {}), kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt' } };
        }
      } catch {}
    }
    return await this.fetchThread(conversationId);
  }

  detailCacheFile(conversationId) {
    return join(this.cacheDir, String(conversationId).replace(/[^a-zA-Z0-9_-]/g, '_') + '.json');
  }

  persistThreadDetail(conversationId, updatedAt, payload) {
    if (!this.cacheDir) return;
    const file = this.detailCacheFile(conversationId);
    const temp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
    this.cacheDirReady ||= mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    const write = this.cacheDirReady
      .then(() => writeFile(temp, JSON.stringify({ version: THREAD_DETAIL_CACHE_VERSION, savedAt: Date.now(), updatedAt, meta: payload.meta, turns: payload.thread.turns }), { mode: 0o600 }))
      .then(() => rename(temp, file))
      .catch(() => {})
      .finally(() => this.cacheWrites.delete(write));
    this.cacheWrites.add(write);
  }

  async flushThreadDetailCache() {
    await Promise.allSettled([...this.cacheWrites]);
  }

  invalidateThreadDetail(conversationId) {
    if (!conversationId) return;
    this.threadDetailCache.delete(conversationId);
    if (this.cacheDir) rm(this.detailCacheFile(conversationId), { force: true }).catch(() => {});
  }

  patchThreadDetailMeta(conversationId, patch) {
    const update = (payload, updatedAt) => ({ payload: { ...payload, meta: { ...payload.meta, ...patch } }, updatedAt });
    const updatedAt = this.threadsCache.get(conversationId)?.updatedAt || Date.now();
    const memory = this.threadDetailCache.get(conversationId);
    if (memory) {
      const next = update(memory.payload, updatedAt);
      this.threadDetailCache.set(conversationId, next);
      this.persistThreadDetail(conversationId, updatedAt, next.payload);
      return;
    }
    if (!this.cacheDir) return;
    readFile(this.detailCacheFile(conversationId), 'utf8').then(raw => {
      const disk = JSON.parse(raw);
      if (disk.version !== THREAD_DETAIL_CACHE_VERSION || !Array.isArray(disk.turns)) return;
      const payload = { thread: { id: conversationId, turns: disk.turns }, meta: disk.meta };
      const next = update(payload, updatedAt);
      this.threadDetailCache.set(conversationId, next);
      this.persistThreadDetail(conversationId, updatedAt, next.payload);
    }).catch(() => {});
  }

  async fetchThread(conversationId) {
    const detail = await this.callInPage(`async () => {
      const cid = ${JSON.stringify(conversationId)};
      const r = await api('/backend-api/conversation/' + cid);
      if (!r.ok) throw new Error('无法读取 ChatGPT 会话（HTTP ' + r.status + '）');
      return await r.json();
    }`, 45000);
    const cached = this.threadsCache.get(conversationId) || {};
    const { turns } = buildTurns(detail);
    const inferredModel = this.normalizeOfficialModelSlug(detail.default_model_slug);
    const meta = {
      ...cached,
      id: conversationId,
      title: (detail.title || cached.title || 'ChatGPT 对话').trim() || 'ChatGPT 对话',
      kind: 'chat',
      chatSource: 'chatgpt',
      source: 'chatgpt',
      archived: Boolean(detail.is_archived),
      updatedAt: parseTimestampMs(detail.update_time),
      gizmoId: (typeof detail.gizmo_id === 'string' && detail.gizmo_id.trim())
        || cached.gizmoId
        || (/^g-p-/i.test(String(detail.conversation_template_id || '')) ? detail.conversation_template_id : null),
      ...(cached.model ? {} : (inferredModel ? { model: inferredModel } : {})),
      ...(detail.default_model_slug ? { officialModelSlug: detail.default_model_slug } : {}),
    };
    this.threadsCache.set(conversationId, meta);
    const payload = { thread: { id: conversationId, turns }, meta };
    this.threadDetailCache.set(conversationId, { updatedAt: meta.updatedAt, payload });
    this.persistThreadDetail(conversationId, meta.updatedAt, payload);
    return payload;
  }

  async resolveSandboxFile(conversationId, messageId, sandboxPath) {
    const cid = String(conversationId || '');
    const mid = String(messageId || '');
    const sp = String(sandboxPath || '');
    if (!cid || !mid) throw bridgeError('缺少会话或消息编号。', 'CHATGPT_SANDBOX_INVALID', 400);
    if (!validSandboxPath(sp)) throw bridgeError('附件路径无效。', 'CHATGPT_SANDBOX_INVALID', 400);
    let result;
    try {
      result = await this.callInPage(`async () => {
        const cid = ${JSON.stringify(cid)};
        const mid = ${JSON.stringify(mid)};
        const sp = ${JSON.stringify(sp)};
        const r = await api('/backend-api/conversation/' + cid);
        if (!r.ok) throw new Error('POCKET_SANDBOX_CONVERSATION_HTTP_' + r.status);
        const detail = await r.json();
        const node = detail && detail.mapping && detail.mapping[mid];
        const parts = node && node.message && node.message.content && node.message.content.parts;
        const text = Array.isArray(parts)
          ? parts.map(p => typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : '')).join('\\n')
          : '';
        if (!text.includes('sandbox:' + sp)) throw new Error('POCKET_SANDBOX_NOT_REFERENCED');
        const url = '/backend-api/conversation/' + cid + '/interpreter/download?download_intent=false&sandbox_path='
          + encodeURIComponent(sp) + '&message_id=' + encodeURIComponent(mid);
        const dRes = await api(url);
        if (!dRes.ok) throw new Error('POCKET_SANDBOX_DOWNLOAD_HTTP_' + dRes.status);
        const info = await dRes.json();
        if (!info || !info.download_url) throw new Error('POCKET_SANDBOX_NO_DOWNLOAD_URL');
        const fRes = await fetch(info.download_url, { credentials: 'include' });
        if (!fRes.ok) throw new Error('POCKET_SANDBOX_CONTENT_HTTP_' + fRes.status);
        const declared = Number(fRes.headers.get('content-length') || 0);
        if (declared > 25 * 1024 * 1024) throw new Error('POCKET_SANDBOX_TOO_LARGE');
        const buffer = await fRes.arrayBuffer();
        if (buffer.byteLength > 25 * 1024 * 1024) throw new Error('POCKET_SANDBOX_TOO_LARGE');
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return {
          name: info.file_name || sp.split('/').pop(),
          mime: info.mime_type || fRes.headers.get('content-type') || 'application/octet-stream',
          size: bytes.length,
          base64: btoa(binary),
        };
      }`, 60000);
    } catch (error) {
      const message = String(error?.message || '');
      if (message.includes('POCKET_SANDBOX_NOT_REFERENCED')) {
        throw bridgeError('该附件不在当前消息的引用范围内。', 'CHATGPT_SANDBOX_NOT_REFERENCED', 403);
      }
      if (message.includes('POCKET_SANDBOX_TOO_LARGE')) {
        throw bridgeError('附件超过 25 MB，暂不支持在线预览。', 'CHATGPT_SANDBOX_TOO_LARGE', 413);
      }
      if (message.includes('POCKET_SANDBOX_DOWNLOAD_HTTP_404') || message.includes('POCKET_SANDBOX_CONTENT_HTTP_404')) {
        throw bridgeError('ChatGPT 中已找不到这个附件。', 'CHATGPT_SANDBOX_NOT_FOUND', 404);
      }
      throw error;
    }
    const bytes = Buffer.from(result.base64 || '', 'base64');
    return {
      name: String(result.name || 'attachment'),
      mime: String(result.mime || 'application/octet-stream'),
      size: bytes.length,
      bytes,
    };
  }

  normalizeOfficialModelSlug(rawSlug) {
    const raw = String(rawSlug || '').trim().toLowerCase();
    if (!raw || raw === 'auto') return 'auto';
    if (/thinking|wm$|instant|reasoning|fallback/.test(raw)) return 'auto';
    const slugify = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
    const exact = (this.modelsCache || []).find((m) => slugify(m.menuLabel || m.displayName) === raw);
    if (exact) return exact.model;
    // Official backend slugs use dashes between version digits (gpt-6-2 = GPT-6.2 Sol, gpt-6-3 = GPT-6.3 Astra).
    const dotted = raw.replace(/^(gpt-)(\d+)-(\d+)(.*)$/, '$1$2.$3$4');
    const knownMap = {
      'gpt-6.2': 'gpt-6.2-sol',
      'gpt-6.3': 'gpt-6.3-astra',
      'gpt-6.1': 'gpt-6.1-terra',
      'gpt-6': 'gpt-6',
      'gpt-5.6': 'gpt-5.6-luna',
    };
    const baseDotted = dotted.replace(/-(sol|astra|terra|luna|thinking)$/i, '');
    return knownMap[baseDotted] || (dotted.startsWith('gpt-') ? raw.replace(/^(gpt-)(\d+)-(\d+)$/, '$1$2.$3') : null);
  }

  async getModels() {
    if (this.modelsCache && Date.now() - this.modelsCachedAt < 5 * 60 * 1000) return this.modelsCache;
    return await this.withUiLock(async () => {
      try {
        const stateBefore = await this.modelMenuState();
        let menu;
        try {
          menu = await this.switchModelPickerView('advanced');
          if (menu.hasOlder) {
            await this.clickVisibleOlderEntry();
            for (let i = 0; i < 6; i++) {
              await new Promise((r) => setTimeout(r, 180));
              menu = await this.modelMenuState();
              if (menu.olderLabels.length) break;
            }
          }
        } catch {
          menu = await this.modelMenuState();
        }
        // Restore popover to its initial closed state (never leave it open).
        if (!stateBefore.expanded) await this.closeModelMenuIfOpen().catch(() => {});
        const cleanLabels = [...new Set(menu.labels || [])];
        if (!cleanLabels.length) return this.modelsCache || FALLBACK_MODELS;
        const out = [];
        const seen = new Set();
        const defaultLabel = cleanLabels.find((l) => /^(Default|默认)/i.test(l));
        if (defaultLabel) {
          seen.add(defaultLabel);
          out.push({ id: 'auto', model: 'auto', displayName: `${defaultLabel}（默认）`, menuLabel: defaultLabel, isDefault: true, older: false, supportedReasoningEfforts: [] });
        }
        for (const label of cleanLabels) {
          if (seen.has(label) || /^(Older|更多|Legacy|旧版)/i.test(label)) continue;
          const slug = slugFromModelLabel(label);
          if (!slug || seen.has(slug)) continue;
          seen.add(label); seen.add(slug);
          out.push({ id: slug, model: slug, displayName: label, menuLabel: label, isDefault: !defaultLabel && out.length === 0, older: false, supportedReasoningEfforts: [] });
        }
        for (const label of [...new Set(menu.olderLabels || [])]) {
          if (out.length >= 24 || seen.has(label)) continue;
          const slug = slugFromModelLabel(label);
          if (!slug || seen.has(slug)) continue;
          seen.add(label); seen.add(slug);
          out.push({ id: slug, model: slug, displayName: label, menuLabel: label, isDefault: false, older: true, supportedReasoningEfforts: [] });
        }
        if (!out.length) return this.modelsCache || FALLBACK_MODELS;
        this.modelsCache = out;
        this.modelsCachedAt = Date.now();
        return this.modelsCache;
      } catch {
        return this.modelsCache || FALLBACK_MODELS;
      }
    });
  }

  isRunning(conversationId) {
    const run = this.running.get(conversationId);
    return Boolean(run && !run.completed);
  }

  async pageGeneratingState() {
    try {
      return await this.callInPage(`() => {
        const visible = (el) => {
          if (!el || typeof el.getBoundingClientRect !== 'function') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const stop = document.querySelector('button[data-testid="stop-button"]')
          || [...document.querySelectorAll('button')].find((el) => visible(el)
            && /^(Stop|Stop generating|Stop streaming|Stop responding|停止生成|停止回答|停止|停止流式传输)$/i
              .test((el.getAttribute('aria-label') || '').trim()));
        return {
          generating: Boolean(stop && visible(stop)),
          path: location.pathname,
          stopLabel: stop ? (stop.getAttribute('aria-label') || '') : '',
        };
      }`, 10000);
    } catch {
      return { generating: false, path: '', stopLabel: '' };
    }
  }

  async isThreadGenerating(conversationId) {
    if (this.isRunning(conversationId)) return true;
    try {
      const page = await this.pageGeneratingState();
      const pageId = conversationIdFromChatPath(page?.path || '');
      if (pageId && conversationId && pageId === conversationId) return Boolean(page?.generating);
    } catch {}
    try {
      const payload = await this.getThread(conversationId, { fresh: true });
      return payload.thread.turns.at(-1)?.status === 'inProgress';
    } catch {
      return false;
    }
  }

  getRunningTurn(conversationId) {
    const run = this.running.get(conversationId);
    if (!run || run.completed) return null;
    return { id: run.turnId, status: 'inProgress', items: run.snapshotItems() };
  }

  async renameThread(conversationId, title) {
    await this.callInPage(`async () => {
      const r = await api('/backend-api/conversation/' + ${JSON.stringify(conversationId)}, { method: 'PATCH', body: JSON.stringify({ title: ${JSON.stringify(title)} }) });
      if (!r.ok) throw new Error('重命名 ChatGPT 会话失败（HTTP ' + r.status + '）');
      return true;
    }`);
    const cached = this.threadsCache.get(conversationId) || { id: conversationId, kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt' };
    cached.title = title; cached.updatedAt = Date.now();
    this.threadsCache.set(conversationId, cached);
    this.patchThreadDetailMeta(conversationId, { title });
    return cached;
  }

  async setArchived(conversationId, archived) {
    await this.callInPage(`async () => {
      const r = await api('/backend-api/conversation/' + ${JSON.stringify(conversationId)}, { method: 'PATCH', body: JSON.stringify({ is_archived: ${archived ? 'true' : 'false'} }) });
      if (!r.ok) throw new Error((archived ? '归档' : '取消归档') + ' ChatGPT 会话失败（HTTP ' + r.status + '）');
      return true;
    }`);
    const cached = this.threadsCache.get(conversationId) || { id: conversationId, kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt' };
    cached.archived = Boolean(archived); cached.updatedAt = Date.now();
    this.threadsCache.set(conversationId, cached);
    this.patchThreadDetailMeta(conversationId, { archived: Boolean(archived) });
    return cached;
  }

  async stop(conversationId) {
    const run = this.running.get(conversationId);
    if (run) run.stopRequested = true;
    await this.callInPage(`async () => {
      const r = await api('/backend-api/stop_conversation', { method: 'POST', body: JSON.stringify({ conversation_id: ${JSON.stringify(conversationId)}, exclude_async_types: [] }) });
      if (!r.ok) throw new Error('停止 ChatGPT 回答失败（HTTP ' + r.status + '）');
      return true;
    }`);
  }

  startTurn({ threadId = null, draftId = null, text, displayText = text, model = 'auto', effort = '', powerIndex = 0, projectRoute = '', onEvent = () => {} }) {
    if (threadId && this.isRunning(threadId)) {
      throw bridgeError('这段 ChatGPT 对话正在回答中，请先点「停止」或等待它回答完再发送。', 'TURN_ACTIVE');
    }
    const turnId = `cg-${Date.now().toString(36)}-${++this.seq}`;
    const itemId = `agent-${turnId}`;
    const run = {
      turnId,
      itemId,
      displayUserText: displayText,
      model: model || 'auto',
      effort: effort || '',
      powerIndex: Number.isFinite(Number(powerIndex)) ? Number(powerIndex) : 0,
      projectRoute: normalizeProjectRoute(projectRoute),
      completed: false,
      stopRequested: false,
      startedEmitted: false,
      readySettled: false,
      emittedText: '',
      lastEmitted: '',
      sseAccum: '',
      conversationId: threadId || null,
      draftId: draftId || (!threadId ? `draft-${turnId}` : null),
      tempKey: threadId || draftId || `draft-${turnId}`,
      userItem: { id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: displayText }] },
      readyResolve: null,
      readyReject: null,
      snapshotItems() {
        const items = [this.userItem];
        if (this.emittedText) items.push({ id: this.itemId, type: 'agentMessage', text: this.emittedText });
        return items;
      },
    };
    run.readyPromise = new Promise((resolve, reject) => {
      run.readyResolve = (v) => { if (!run.readySettled) { run.readySettled = true; resolve(v); } };
      run.readyReject = (e) => { if (!run.readySettled) { run.readySettled = true; reject(e); } };
    });
    this.running.set(run.tempKey, run);
    const targetPath = chatConversationTargetPath(threadId, projectRoute);

    run.promise = (async () => {
      try {
        if (threadId) {
          try {
            const baseline = await this.getThread(threadId);
            run.baselineLastTurnId = baseline.thread?.turns?.at(-1)?.id || null;
          } catch {}
        }
        const cdp = await this.ensurePage();
        await cdp.send('Page.enable').catch(() => {});
        await cdp.send('Runtime.enable').catch(() => {});
        await cdp.send('Page.bringToFront').catch(() => {});
        await this.callInPage(`async () => { ${CAPTURE_HOOK_SOURCE} }`, 15000);

        // Serialize page UI operations (navigation, mode, model menu, composer) with model-list reads so they never interfere.
        await this.withUiLock(async () => {
          // 1. Make sure page is in ChatGPT mode, never Codex local-task mode.
          await this.ensureChatGptMode();

          // 2. Navigate to target conversation or fresh chat home (never treat an existing conversation route as new chat).
          await this.callInPage(`async () => {
            const targetPath = ${JSON.stringify(targetPath)};
            const targetThreadId = ${JSON.stringify(threadId || '')};
            const match = /^\\/(?:g\\/[^/]+\\/)?c\\/([^/]+)\\/?$/.exec(location.pathname);
            let actualThreadId = '';
            try { actualThreadId = match ? decodeURIComponent(match[1]) : ''; } catch (e) { actualThreadId = match ? match[1] : ''; }
            const normalizedPath = location.pathname.replace(/\\/+$/, '') || '/';
            const isHere = targetThreadId
              ? actualThreadId === targetThreadId
              : normalizedPath === '/';
            if (!isHere) {
              if (window.__reactRouterDataRouter) {
                try { await window.__reactRouterDataRouter.navigate(targetPath); } catch (e) { location.href = targetPath; return; }
              } else {
                location.href = targetPath;
              }
            }
            return location.pathname;
          }`, 15000);

          // 3. Wait for visible composer AND the target conversation identity before touching text.
          const deadlineNav = Date.now() + 20_000;
          let composerReady = false;
          while (Date.now() < deadlineNav) {
            const st = await this.callInPage(`() => {
              const el = pickMainComposer(document);
              return { ready: Boolean(el), path: location.pathname };
            }`, 10000);
            const actualThreadId = conversationIdFromChatPath(st?.path);
            const normalizedPath = String(st?.path || '').replace(/\/+$/, '') || '/';
            const targetOk = threadId
              ? actualThreadId === threadId
              : normalizedPath === '/';
            if (st?.ready && targetOk) { composerReady = true; break; }
            await new Promise((r) => setTimeout(r, 300));
          }
          if (!composerReady) {
            throw bridgeError(threadId
              ? `打开 ChatGPT 会话 ${threadId} 超时，页面未停留在目标会话，未发送消息。`
              : '新建聊天页加载超时或仍停留在已有会话页，为防止串会话已中止发送。', 'CHATGPT_PAGE_NOT_READY');
          }
          // Navigating to a conversation can reload the document and drop an earlier hook.
          await this.callInPage(`async () => { ${CAPTURE_HOOK_SOURCE} }`, 15000);
          if ((await this.pageGeneratingState()).generating) {
            throw bridgeError('ChatGPT 正在回复上一条消息，请等待回答完成后再发送；本次消息未发送。', 'CHATGPT_GENERATING');
          }

          // 4. Select model and power index through official picker, verifying real state.
          run.selectedPower = await this._applyChatModelAndPowerUnlocked(run.model, run.powerIndex);

          // 5. Focus and clear composer using trusted key events, then insert trusted text.
          await this.cdpClickElementByJs(`() => pickMainComposer(document)`);
          await this.callInPage(`() => {
            const el = pickMainComposer(document);
            if (!el) return false;
            el.focus();
            const r = document.createRange(); r.selectNodeContents(el);
            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
            return true;
          }`, 10000);
          await this.cdpPressKey('Backspace', 'Backspace', 8);
          await new Promise((r) => setTimeout(r, 200));
          const cdpInsert = await this.ensurePage();
          await cdpInsert.send('Input.insertText', { text });

          // 6. Verify ProseMirror state has text and official Send button is enabled.
          let sendPoint = null;
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 200));
            sendPoint = await this.callInPage(`() => {
              const el = pickMainComposer(document);
              const ceText = el ? (el.innerText || '').trim() : '';
              const stop = document.querySelector('button[data-testid="stop-button"]')
                || [...document.querySelectorAll('button')].find((b) => b.getBoundingClientRect().width > 0
                  && /^(Stop|Stop generating|Stop streaming|Stop responding|停止生成|停止回答|停止|停止流式传输)$/i
                    .test((b.getAttribute('aria-label') || '').trim()));
              if (stop) return { ceText, composerFound: Boolean(el), generating: true, found: false, disabled: true };
              const btn = pickMainSendButton(document);
              if (!btn) return { ceText, composerFound: Boolean(el), found: false, disabled: true };
              const r = btn.getBoundingClientRect();
              const left = Math.max(1, r.left);
              const right = Math.min(innerWidth - 1, r.right);
              const top = Math.max(1, r.top);
              const bottom = Math.min(innerHeight - 1, r.bottom);
              const inView = r.width > 0 && r.height > 0 && right - left >= 4 && bottom - top >= 4;
              const x = (left + right) / 2;
              const y = (top + bottom) / 2;
              const hit = inView ? document.elementFromPoint(x, y) : null;
              const hitOk = Boolean(hit && (hit === btn || btn.contains(hit)));
              return { ceText, composerFound: Boolean(el), found: r.width > 0, disabled: Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true'), inView, hitOk, x, y };
            }`, 10000);
            if (sendPoint?.generating) break;
            if (sendPoint?.composerFound && sendPoint.found && !sendPoint.disabled && sendPoint.ceText.length > 0 && sendPoint.inView !== false && sendPoint.hitOk !== false) break;
          }
          if (sendPoint?.generating) {
            throw bridgeError('ChatGPT 正在回复上一条消息，请等待回答完成后再发送；本次消息未发送。', 'CHATGPT_GENERATING');
          }
          if (!sendPoint || !sendPoint.composerFound || !sendPoint.ceText || !sendPoint.found || sendPoint.disabled || sendPoint.inView === false || sendPoint.hitOk === false) {
            const reasons = [];
            if (!sendPoint?.composerFound) reasons.push('未找到主输入框');
            else if (!sendPoint.ceText) reasons.push('主输入框未接受文本');
            if (!sendPoint?.found) reasons.push('未找到发送按钮');
            else if (sendPoint.disabled) reasons.push('发送按钮被禁用');
            if (sendPoint?.inView === false) reasons.push('发送按钮不在视口内');
            if (sendPoint?.hitOk === false) reasons.push('发送按钮被遮挡');
            throw bridgeError(`ChatGPT 发送按钮不可用（${reasons.join('、') || '输入框状态未就绪'}），消息未发送。`, 'CHATGPT_SEND_UNAVAILABLE');
          }

          // 7. Reset per-run stream capture state and click Send via trusted mouse events.
          run.sendBaseline = await this.callInPage(`() => {
            const composer = pickMainComposer(document);
            const users = [...document.querySelectorAll('[data-message-author-role="user"]')];
            const last = users[users.length - 1];
            return {
              path: location.pathname,
              composerText: composer ? (composer.innerText || '') : '',
              userCount: users.length,
              lastUserText: last ? (last.innerText || last.textContent || '') : '',
            };
          }`, 10000).catch(() => ({}));
          await this.callInPage(`() => {
            window.__pocketChatRun = { status: null, error: null, done: false, streamText: '', buf: '', startedAt: Date.now(), seenBlocks: 0, matchedRequests: 0, sentClickedAt: 0 };
            window.__pocketChatRun.sentClickedAt = Date.now();
            return true;
          }`, 10000);
          await this.cdpMouseClickPoint(sendPoint.x, sendPoint.y);
        });

        // 8. Wait for genuine send evidence. An existing thread id is known before
        // the click and proves nothing; a dead click must fail instead of waiting
        // silently for the whole streaming deadline.
        const existingThread = Boolean(threadId);
        const sentPrefix = String(displayText || text || '').slice(0, 160);
        const sendProgress = async () => await this.callInPage(`() => {
          const cap = window.__pocketChatRun;
          const composer = pickMainComposer(document);
          const users = [...document.querySelectorAll('[data-message-author-role="user"]')];
          const last = users[users.length - 1];
          const stop = document.querySelector('button[data-testid="stop-button"]')
            || [...document.querySelectorAll('button')].find(b => /^(Stop|Stop generating|Stop streaming|Stop responding|停止生成|停止回答|停止|停止流式传输)$/i.test((b.getAttribute('aria-label') || '').trim()) && b.getBoundingClientRect().width > 0);
          return {
            url: location.href,
            path: location.pathname,
            status: cap?.status ?? null,
            error: cap?.error || '',
            matched: cap?.matchedRequests || 0,
            done: Boolean(cap?.done),
            earlyText: cap?.streamText || '',
            dom: {
              composerText: composer ? (composer.innerText || composer.textContent || '') : '',
              userCount: users.length,
              lastUserText: last ? (last.innerText || last.textContent || '') : '',
              stopVisible: Boolean(stop && stop.getBoundingClientRect().width > 0),
            },
          };
        }`, 10000);
        const handleProgress = (info) => {
          if (info.earlyText) run.sseAccum += info.earlyText;
          if (info.status && Number(info.status) !== 200) {
            let detail = String(info.error || '').slice(0, 240);
            try {
              const parsedErr = JSON.parse(info.error);
              if (parsedErr.detail) detail = typeof parsedErr.detail === 'string' ? parsedErr.detail : JSON.stringify(parsedErr.detail).slice(0, 240);
            } catch {}
            throw bridgeError(`ChatGPT 拒绝了这条消息（HTTP ${info.status}）：${detail || '请求未通过安全校验或额度受限'}`, 'CHATGPT_SEND_FAILED', Number(info.status));
          }
          if (!run.conversationId) {
            const routeId = conversationIdFromChatPath(info.path || info.url || '');
            if (routeId) run.conversationId = routeId;
          }
          if (!run.conversationId && run.sseAccum) {
            const parsed = parseConversationSse(run.sseAccum);
            if (parsed.conversationId) run.conversationId = parsed.conversationId;
            if (parsed.errorMessage) throw bridgeError(parsed.errorMessage, 'CHATGPT_STREAM_ERROR');
          }
          return chatSendEvidence(info, {
            existingThread,
            baseline: run.sendBaseline || {},
            sentText: sentPrefix,
          });
        };

        let dispatchEvidence = '';
        let fallbackPressed = false;
        let fallbackDeadline = Date.now() + this.sendClickGraceMs;
        let confirmDeadline = Date.now() + this.sendConfirmTimeoutMs;
        let idDeadline = 0;
        while (Date.now() < confirmDeadline) {
          const info = await sendProgress();
          dispatchEvidence = handleProgress(info);
          if (dispatchEvidence && run.conversationId) break;
          if (dispatchEvidence && !run.conversationId) {
            idDeadline ||= Date.now() + 35_000;
            if (Date.now() >= idDeadline) break;
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          if (!fallbackPressed && Date.now() >= fallbackDeadline) {
            fallbackPressed = true;
            const fallback = await this.callInPage(`() => {
              const cap = window.__pocketChatRun;
              const composer = pickMainComposer(document);
              const text = composer ? (composer.innerText || composer.textContent || '').replace(/\\s+/g, ' ').trim() : '';
              const expected = ${JSON.stringify(sentPrefix.replace(/\s+/g, ' ').trim())};
              const stop = document.querySelector('button[data-testid="stop-button"]')
                || [...document.querySelectorAll('button')].find((b) => b.getBoundingClientRect().width > 0
                  && /^(Stop|Stop generating|Stop streaming|Stop responding|停止生成|停止回答|停止|停止流式传输)$/i
                    .test((b.getAttribute('aria-label') || '').trim()));
              const send = pickMainSendButton(document);
              const canPressEnter = Boolean(send && !send.disabled && send.getAttribute('aria-disabled') !== 'true'
                && text.includes(expected) && !(stop && stop.getBoundingClientRect().width > 0)
                && !cap?.matchedRequests && !cap?.streamText);
              return { canPressEnter };
            }`, 10000).catch(() => ({ canPressEnter: false }));
            if (fallback?.canPressEnter) {
              await this.callInPage(`() => {
                if (!window.__pocketChatRun) window.__pocketChatRun = { startedAt: Date.now() };
                window.__pocketChatRun.fallbackAt = Date.now();
                return true;
              }`, 10000).catch(() => {});
              await this.cdpPressKey('Enter', 'Enter', 13);
              confirmDeadline = Date.now() + this.sendConfirmTimeoutMs;
            } else {
              confirmDeadline = Date.now();
            }
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!dispatchEvidence) {
          const finalInfo = await sendProgress().catch(() => null);
          if (finalInfo) dispatchEvidence = handleProgress(finalInfo);
        }
        if (!dispatchEvidence) {
          if (existingThread) {
            throw bridgeError('点击发送后未产生 ChatGPT 请求、流式回复或新消息，已确认本次没有发出；原文仍保留在输入框。请刷新后重试。', 'CHATGPT_SEND_NOT_CONFIRMED');
          }
          throw bridgeError('点击发送后 35 秒内未收到 ChatGPT 会话编号（可能被 Cloudflare/风控拦截、页面未提交成功或发送按钮未响应），未确认消息已进入对话，请先刷新查看再重试。', 'CHATGPT_NO_CONVERSATION_ID');
        }
        if (!run.conversationId) {
          throw bridgeError('ChatGPT 已收到请求，但 35 秒内仍未返回会话编号；为避免重复发送不会自动重试，请先刷新列表确认。', 'CHATGPT_NO_CONVERSATION_ID');
        }
        run.dispatchEvidence = dispatchEvidence;

        this.running.delete(run.tempKey);
        this.running.set(run.conversationId, run);
        this.invalidateThreadDetail(run.conversationId);

        const cachedMeta = this.threadsCache.get(run.conversationId) || {};
        const meta = {
          id: run.conversationId,
          title: cachedMeta.title || run.displayUserText.slice(0, 48) || 'ChatGPT 对话',
          kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt',
          archived: false, createdAt: cachedMeta.createdAt || Date.now(), updatedAt: Date.now(),
          ...(cachedMeta.gizmoId ? { gizmoId: cachedMeta.gizmoId } : {}),
          ...(run.projectRoute || cachedMeta.projectRoute ? { projectRoute: run.projectRoute || cachedMeta.projectRoute } : {}),
          model: run.model,
          ...(run.selectedPower?.effort || run.effort ? { effort: run.selectedPower?.effort || run.effort } : {}),
          powerIndex: run.selectedPower?.powerIndex ?? run.powerIndex,
          powerLabel: run.selectedPower?.label || null,
        };
        this.threadsCache.set(run.conversationId, meta);
        run.startedEmitted = true;
        onEvent('chat/thread/started', { threadId: run.conversationId, draftId: run.draftId, turnId: run.turnId, meta, items: run.snapshotItems() });
        run.readyResolve({ conversationId: run.conversationId, turnId: run.turnId, meta, items: run.snapshotItems(), completedBeforeReturn: false });

        // 9. Stream assistant deltas from the official SSE capture; always tag with real conversationId.
        // Some ChatGPT tasks (advanced file creation, connectors/tools) acknowledge the POST with a
        // metadata-only SSE ([DONE]) and finish asynchronously in conversation history. Never treat
        // that early stream end as a completed turn; keep polling history + page state instead.
        let lastEmit = '';
        let idleSince = Date.now();
        let sawAnyStream = false;
        const deadline = Date.now() + this.streamTimeoutMs;
        const startedAt = Date.now();
        let terminalStatus = '';
        let streamClosed = false;
        let parsedComplete = false;
        let asyncMode = false;
        let asyncPollAt = 0;
        let asyncIdleSince = 0;
        let finalPayload = null;
        let lastTurn = null;
        const historyProbe = text || displayText || '';
        const replyItemsOf = (turn) => (turn?.items || []).filter((item) => item.type === 'agentMessage' && String(item.text || '').trim());
        const matchesSentTurn = (turn) => {
          if (!turn) return false;
          if (run.baselineLastTurnId && turn.id === run.baselineLastTurnId) return false;
          if (turnMatchesUserText(turn, historyProbe)) return true;
          return Boolean(run.baselineLastTurnId && turn.status === 'inProgress');
        };
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          const snap = await this.callInPage(`() => {
            const cap = window.__pocketChatRun;
            if (!cap) return null;
            const out = { status: cap.status, error: cap.error, done: cap.done, seenBlocks: cap.seenBlocks || 0, text: cap.streamText || '' };
            cap.streamText = '';
            return out;
          }`, 15000);
          if (!snap) continue;
          if (snap.text) run.sseAccum += snap.text;

          const parsed = parseConversationSse(run.sseAccum);
          if (parsed.errorMessage) throw bridgeError(parsed.errorMessage, 'CHATGPT_STREAM_ERROR');
          const combined = parsed.segments.map((s) => s.text).join('\n\n');
          if (combined !== lastEmit) {
            lastEmit = combined;
            run.emittedText = combined;
            sawAnyStream = true;
            idleSince = Date.now();
            const emitId = run.conversationId;
            if (run.lastEmitted && combined.startsWith(run.lastEmitted)) {
              onEvent('item/agentMessage/delta', { threadId: emitId, turnId: run.turnId, itemId: run.itemId, delta: combined.slice(run.lastEmitted.length) });
            } else {
              onEvent('item/snapshot', { threadId: emitId, turnId: run.turnId, items: run.snapshotItems() });
            }
            run.lastEmitted = combined;
          }

          if (snap.status && Number(snap.status) !== 200) {
            throw bridgeError(`ChatGPT 请求失败（HTTP ${snap.status}）：${String(snap.error || '').slice(0, 200)}`, 'CHATGPT_SEND_FAILED', Number(snap.status));
          }
          if (parsed.complete) parsedComplete = true;

          const now = Date.now();
          if (run.stopRequested) {
            terminalStatus = 'interrupted';
            streamClosed = true;
            break;
          }
          const captureDone = Boolean(snap.done || parsed.complete);
          if (sawAnyStream) {
            if (captureDone || now - idleSince > 45_000) {
              terminalStatus = 'completed';
              streamClosed = true;
              break;
            }
            continue;
          }
          if (captureDone) {
            asyncMode = true;
          } else if (!asyncMode && now - startedAt > 6_000 && now >= asyncPollAt) {
            asyncPollAt = now + this.asyncPollMs;
            const page = await this.pageGeneratingState();
            const samePage = conversationIdFromChatPath(page?.path || '') === run.conversationId;
            if (page?.generating && samePage) {
              asyncMode = true;
              asyncIdleSince = 0;
            }
          }
          if (!asyncMode) {
            if (now - startedAt > this.noStreamTimeoutMs) {
              throw bridgeError('ChatGPT 已收到请求，但超过等待时限仍没有开始回复；未自动重试，请刷新会话核对后决定是否重发。', 'CHATGPT_NO_STREAM_TIMEOUT');
            }
            continue;
          }
          if (now < asyncPollAt) continue;
          asyncPollAt = now + this.asyncPollMs;
          const info = await sendProgress().catch(() => null);
          const pageBusy = Boolean(info?.dom?.stopVisible)
            && conversationIdFromChatPath(info?.path || info?.url || '') === run.conversationId;
          let candidate = null;
          let payload = null;
          try {
            payload = await this.getThread(run.conversationId, { fresh: true });
            candidate = payload.thread.turns[payload.thread.turns.length - 1] || null;
          } catch {}
          if (matchesSentTurn(candidate)) {
            finalPayload = payload;
            lastTurn = candidate;
            const replyItems = replyItemsOf(candidate);
            if (replyItems.length) {
              terminalStatus = candidate.status === 'failed' ? 'failed' : candidate.status === 'interrupted' ? 'interrupted' : 'completed';
              streamClosed = true;
              break;
            }
            if (candidate.status === 'failed' || candidate.status === 'interrupted') {
              terminalStatus = candidate.status;
              streamClosed = true;
              break;
            }
          }
          const historyBusy = Boolean(candidate?.status === 'inProgress' && matchesSentTurn(candidate));
          if (pageBusy || historyBusy) {
            asyncIdleSince = 0;
            continue;
          }
          if (!asyncIdleSince) asyncIdleSince = now;
          if (now - asyncIdleSince >= this.asyncIdleGraceMs) {
            terminalStatus = lastTurn?.status === 'failed' ? 'failed' : lastTurn?.status === 'interrupted' ? 'interrupted' : 'completed';
            streamClosed = true;
            break;
          }
        }
        if (!streamClosed) {
          throw bridgeError('ChatGPT 回复等待超时，尚未收到完整结果；请刷新会话核对，系统不会自动重发。', 'CHATGPT_STREAM_TIMEOUT');
        }

        const finalId = run.conversationId;
        const hasReply = (turn) => replyItemsOf(turn).length > 0;
        if (!finalPayload || !hasReply(lastTurn)) {
          for (let attempt = 0; attempt < this.refreshAttempts; attempt++) {
            await new Promise((r) => setTimeout(r, this.refreshDelayMs));
            try {
              const payload = await this.getThread(finalId, { fresh: true });
              const candidate = payload.thread.turns[payload.thread.turns.length - 1] || null;
              const ours = matchesSentTurn(candidate) || !run.baselineLastTurnId;
              const terminal = candidate && ours && hasReply(candidate) && ['completed', 'failed', 'interrupted'].includes(candidate.status);
              const completedByIdle = candidate && candidate.status === 'inProgress' && (parsedComplete || run.stopRequested);
              if (terminal || completedByIdle || attempt === this.refreshAttempts - 1) {
                finalPayload = payload;
                lastTurn = candidate;
                break;
              }
            } catch {}
          }
        }
        if (lastTurn?.status === 'failed') {
          terminalStatus = 'failed';
        } else if (lastTurn?.status === 'interrupted') {
          terminalStatus = 'interrupted';
        } else if (lastTurn?.status === 'inProgress' && !parsedComplete && !run.stopRequested) {
          throw bridgeError('ChatGPT 回复流已结束，但最终历史仍显示进行中；为避免误报完成，请刷新会话核对。', 'CHATGPT_FINAL_STATE_UNCONFIRMED');
        }
        if (!finalPayload && !parsedComplete && !run.stopRequested) {
          throw bridgeError('ChatGPT 回复流已结束，但无法读取最终会话历史确认结果；请刷新会话核对。', 'CHATGPT_FINAL_REFRESH_FAILED');
        }
        const finalReply = replyItemsOf(lastTurn).map((it) => it.text || '').join('\n\n');
        if (terminalStatus === 'completed' && !finalReply && !String(run.emittedText || '').trim()) {
          throw bridgeError('ChatGPT 已收到消息，但在等待时间内没有返回可显示的回答；请刷新会话查看结果，系统不会自动重发。', 'CHATGPT_NO_REPLY');
        }
        let completionTurn;
        if (finalPayload) {
          if (finalReply) run.emittedText = finalReply;
          let completionItems = lastTurn?.items?.length ? lastTurn.items.slice() : run.snapshotItems();
          if (!completionItems.some((item) => item.type === 'agentMessage' && String(item.text || '').trim()) && run.emittedText) {
            completionItems = [...completionItems, { id: run.itemId, type: 'agentMessage', text: run.emittedText }];
          }
          completionTurn = {
            id: lastTurn?.id || run.turnId,
            status: terminalStatus,
            ...(terminalStatus === 'failed' ? { error: { message: 'ChatGPT 对话以失败状态结束。' } } : {}),
            items: completionItems,
          };
          onEvent('chat/thread/refreshed', { threadId: finalId, turn: completionTurn, previousTurnId: run.turnId, meta: finalPayload.meta });
        } else {
          onEvent('item/completed', { threadId: finalId, turnId: run.turnId, item: { id: run.itemId, type: 'agentMessage', text: run.emittedText } });
          completionTurn = {
            id: run.turnId,
            status: terminalStatus,
            ...(terminalStatus === 'failed' ? { error: { message: 'ChatGPT 对话以失败状态结束。' } } : {}),
            items: run.snapshotItems(),
          };
        }
        run.completed = true;
        onEvent('turn/completed', { threadId: finalId, turn: completionTurn, previousTurnId: run.turnId });
      } catch (error) {
        run.completed = true;
        run.failed = true;
        run.readyReject(error);
        const msg = error.message || 'ChatGPT 对话发送失败。';
        onEvent('error', { threadId: run.conversationId || run.draftId || null, turnId: run.turnId, willRetry: false, error: { message: msg } });
        if (run.startedEmitted && run.conversationId) {
          onEvent('turn/completed', { threadId: run.conversationId, turn: { id: run.turnId, status: 'failed', error: { message: msg }, items: run.snapshotItems() } });
        }
      } finally {
        run.completed = true;
        run.readyResolve({ conversationId: run.conversationId || null, turnId: run.turnId, completedBeforeReturn: true });
        for (const [k, r] of [...this.running.entries()]) {
          if (r === run) this.running.delete(k);
        }
      }
    })();
    run.promise.catch(() => {});
    return run;
  }

  async sendAndWaitStart(params) {
    const run = this.startTurn(params);
    return await run.readyPromise;
  }
}

