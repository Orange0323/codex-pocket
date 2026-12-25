import WebSocket from 'ws';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DEFAULT_CDP_URL = process.env.POCKET_CHATGPT_CDP_URL || 'http://127.0.0.1:9222';
const FALLBACK_MODELS = [
  { id: 'auto', model: 'auto', displayName: 'Auto（自动选择）', isDefault: true, supportedReasoningEfforts: [] },
  { id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', supportedReasoningEfforts: [] },
];

function bridgeError(message, code = 'CHATGPT_BRIDGE_ERROR', status) {
  return Object.assign(new Error(message), { code, ...(status ? { status } : {}) });
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value * 1000);
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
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
              if (path === '/backend-api/f/conversation' && method === 'POST') {
                const runCap = window.__pocketChatRun || (window.__pocketChatRun = { streamText: '', buf: '', startedAt: Date.now(), seenBlocks: 0 });
                runCap.startedAt = Date.now();
                runCap.matchedRequests = (runCap.matchedRequests || 0) + 1;
                const resp = await origFetch(input, init);
                runCap.status = resp.status;
                if (!resp.ok) {
                  try { runCap.error = (await resp.clone().text()).slice(0, 400); } catch (e) {}
                  runCap.done = true;
                  return resp;
                }
                if (resp.body) {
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
    } else if (role === 'assistant') {
      if (msg.content?.content_type !== 'text') continue;
      if (msg.channel && msg.channel !== 'final') continue;
      if (msg.recipient && msg.recipient !== 'all') continue;
      const text = messageText(msg.content);
      if (!text.trim()) continue;
      if (!currentTurn) {
        currentTurn = { id: `turn-${msg.id}`, status: 'completed', items: [] };
        turns.push(currentTurn);
      }
      currentTurn.items.push({ id: msg.id, type: 'agentMessage', text });
      if (msg.status === 'in_progress') currentTurn.status = 'inProgress';
    }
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

export class ChatGptBridge {
  constructor({ cdpUrl = DEFAULT_CDP_URL, cacheDir = null } = {}) {
    this.cdpUrl = cdpUrl.replace(/\/+$/, '');
    this.cacheDir = cacheDir;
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
    const rect = await this.callInPage(`() => {
      const el = (${findExpr})();
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`, 15000);
    if (!rect) return false;
    await this.cdpMouseClickPoint(rect.x, rect.y);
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

  async modelMenuState() {
    return await this.callInPage(`() => {
      const button = [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')]
        .find(el => el.getBoundingClientRect().width > 0);
      const items = [...document.querySelectorAll('[role="menuitemradio"]')]
        .filter(el => el.getBoundingClientRect().width > 0);
      return {
        expanded: Boolean(button && (button.getAttribute('aria-expanded') === 'true' || items.length)),
        labels: items
          .map(el => (el.innerText || '').trim().replace(/\\s+/g, ' '))
          .filter(t => t && t.length <= 80),
      };
    }`, 10000);
  }

  async closeModelMenuIfOpen() {
    const state = await this.modelMenuState();
    if (!state.expanded) return;
    await this.cdpClickElementByJs(`() => [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')].find(el => el.getBoundingClientRect().width > 0)`);
    await new Promise((r) => setTimeout(r, 250));
  }

  async selectChatModel(model) {
    const modelSlug = String(model || 'auto').trim() || 'auto';
    const wantDefault = modelSlug === 'auto';
    const cached = (this.modelsCache || []).find((m) => m.model === modelSlug || m.id === modelSlug);
    const labelCandidates = wantDefault
      ? ['Default', '默认']
      : cached?.menuLabel
        ? [cached.menuLabel, cached.displayName]
        : [null];

    if (!wantDefault && !cached && !modelMenuLabelFor(modelSlug)) {
      // Support direct readable labels (e.g. GPT-6.3 Astra) if already known; otherwise refuse silent wrong-model send.
      if (!/^gpt-[\d.]+\s+[a-z]+$/i.test(modelSlug)) {
        throw bridgeError(`未识别的 ChatGPT 聊天模型「${modelSlug}」，请刷新模型列表后重试。`, 'CHATGPT_MODEL_UNKNOWN');
      }
      labelCandidates[0] = modelSlug;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureChatGptMode();
      let menu = await this.modelMenuState();
      if (!menu.expanded) {
        const opened = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')].find(el => el.getBoundingClientRect().width > 0)`);
        if (!opened) throw bridgeError('找不到 ChatGPT 模型选择按钮，页面可能还在加载。', 'CHATGPT_MODEL_SELECT_FAILED');
        await new Promise((r) => setTimeout(r, 700));
        menu = await this.modelMenuState();
      }
      let clicked = false;
      if (wantDefault) {
        clicked = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('[role="menuitemradio"]')].find(el => el.getBoundingClientRect().width > 0 && /^(Default|默认)/i.test((el.innerText || '').trim()))`);
      } else {
        const labels = labelCandidates.filter(Boolean);
        clicked = await this.cdpClickElementByJs(`() => {
          const labels = ${JSON.stringify(labels)};
          const items = [...document.querySelectorAll('[role="menuitemradio"]')].filter(el => el.getBoundingClientRect().width > 0);
          for (const label of labels) {
            const norm = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '').trim();
            const target = norm(label);
            const hit = items.find(el => {
              const t = norm(el.textContent || el.innerText || '');
              return t === target || t.startsWith(target + ' ');
            });
            if (hit) return hit;
          }
          return null;
        }`);
      }
      await new Promise((r) => setTimeout(r, 500));
      await this.closeModelMenuIfOpen();
      if (clicked) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw bridgeError(`ChatGPT 模型菜单中找不到「${wantDefault ? 'Default' : modelSlug}」，未发送消息以避免用错模型。`, 'CHATGPT_MODEL_SELECT_FAILED');
  }

  toMeta(item, originHint) {
    const id = item.id || item.conversation_id;
    const title = (item.title || 'ChatGPT 对话').trim() || '新对话';
    const meta = {
      id,
      title,
      kind: 'chat',
      chatSource: 'chatgpt',
      source: 'chatgpt',
      archived: Boolean(item.is_archived),
      origin: item.conversation_origin || originHint || null,
      starred: Boolean(item.is_starred),
      createdAt: parseTimestampMs(item.create_time),
      updatedAt: parseTimestampMs(item.update_time),
    };
    this.threadsCache.set(id, meta);
    return meta;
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
        if (freshEnough && Array.isArray(disk.turns)) {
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
      .then(() => writeFile(temp, JSON.stringify({ version: 1, savedAt: Date.now(), updatedAt, meta: payload.meta, turns: payload.thread.turns }), { mode: 0o600 }))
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
      if (!Array.isArray(disk.turns)) return;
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
    const meta = {
      ...cached,
      id: conversationId,
      title: (detail.title || cached.title || 'ChatGPT 对话').trim() || 'ChatGPT 对话',
      kind: 'chat',
      chatSource: 'chatgpt',
      source: 'chatgpt',
      archived: Boolean(detail.is_archived),
      updatedAt: parseTimestampMs(detail.update_time),
    };
    this.threadsCache.set(conversationId, meta);
    const payload = { thread: { id: conversationId, turns }, meta };
    this.threadDetailCache.set(conversationId, { updatedAt: meta.updatedAt, payload });
    this.persistThreadDetail(conversationId, meta.updatedAt, payload);
    return payload;
  }

  async getModels() {
    if (this.modelsCache && Date.now() - this.modelsCachedAt < 5 * 60 * 1000) return this.modelsCache;
    return await this.withUiLock(async () => {
      try {
        let menu = await this.modelMenuState();
        let openedByUs = false;
        if (!menu.expanded) {
          const opened = await this.cdpClickElementByJs(`() => [...document.querySelectorAll('button[aria-label="Select ChatGPT model"]')].find(el => el.getBoundingClientRect().width > 0)`);
          if (!opened) return this.modelsCache || FALLBACK_MODELS;
          openedByUs = true;
        }
        for (let wait = 0; wait < 8 && !menu.labels.length; wait++) {
          await new Promise((r) => setTimeout(r, 150));
          menu = await this.modelMenuState();
        }
        // Preserve an already-open menu; close only when this call opened it.
        if (openedByUs) await this.closeModelMenuIfOpen();
        const cleanLabels = [...new Set(menu.labels || [])];
        if (!cleanLabels.length) return this.modelsCache || FALLBACK_MODELS;
        const out = [];
        const seen = new Set();
        const defaultLabel = cleanLabels.find((l) => /^(Default|默认)/i.test(l));
        if (defaultLabel) {
          seen.add(defaultLabel);
          out.push({ id: 'auto', model: 'auto', displayName: `${defaultLabel}（默认模型）`, menuLabel: defaultLabel, isDefault: true, supportedReasoningEfforts: [] });
        }
        for (const label of cleanLabels) {
          if (out.length >= 10) break;
          if (seen.has(label) || /^(Older|更多|Legacy)/i.test(label)) continue;
          const slug = slugFromModelLabel(label);
          if (!slug || seen.has(slug)) continue;
          seen.add(label); seen.add(slug);
          out.push({ id: slug, model: slug, displayName: label, menuLabel: label, isDefault: !defaultLabel && out.length === 0, supportedReasoningEfforts: [] });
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

  startTurn({ threadId = null, draftId = null, text, displayText = text, model = 'auto', effort = '', onEvent = () => {} }) {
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
    const targetPath = threadId ? `/c/${threadId}` : '/';

    run.promise = (async () => {
      try {
        const cdp = await this.ensurePage();
        await cdp.send('Page.enable').catch(() => {});
        await cdp.send('Runtime.enable').catch(() => {});
        await cdp.send('Page.bringToFront').catch(() => {});
        await this.callInPage(`async () => { ${CAPTURE_HOOK_SOURCE} }`, 15000);

        // Serialize page UI operations (navigation, mode, model menu, composer) with model-list reads so they never interfere.
        await this.withUiLock(async () => {
          // 1. Make sure page is in ChatGPT mode, never Codex local-task mode.
          await this.ensureChatGptMode();

          // 2. Navigate to target conversation or fresh chat home (never treat an existing /c/... thread as new chat).
          await this.callInPage(`async () => {
            const targetPath = ${JSON.stringify(targetPath)};
            const isHere = targetPath === '/' ? location.pathname === '/' : location.pathname === targetPath;
            if (!isHere) {
              if (window.__reactRouterDataRouter) {
                try { await window.__reactRouterDataRouter.navigate(targetPath); } catch (e) { location.href = targetPath; return; }
              } else {
                location.href = targetPath;
              }
            }
            return location.pathname;
          }`, 15000);

          // 3. Wait for visible composer AND exact target pathname before touching text.
          const deadlineNav = Date.now() + 20_000;
          let composerReady = false;
          while (Date.now() < deadlineNav) {
            const st = await this.callInPage(`() => {
              const el = [...document.querySelectorAll('[contenteditable="true"]')].find(e => e.getBoundingClientRect().width > 0);
              return { ready: Boolean(el), path: location.pathname };
            }`, 10000);
            const targetOk = threadId
              ? (st?.path === targetPath || st?.path === targetPath + '/')
              : (st?.path === '/' || st?.path === '');
            if (st?.ready && targetOk) { composerReady = true; break; }
            await new Promise((r) => setTimeout(r, 300));
          }
          if (!composerReady) {
            throw bridgeError(threadId
              ? `打开 ChatGPT 会话 ${threadId} 超时，页面未停留在目标会话，未发送消息。`
              : '新建聊天页加载超时或仍停留在已有会话页，为防止串会话已中止发送。', 'CHATGPT_PAGE_NOT_READY');
          }

          // 4. Select model through official model menu (CDP trusted clicks).
          await this.selectChatModel(run.model);

          // 5. Focus and clear composer using trusted key events, then insert trusted text.
          await this.cdpClickElementByJs(`() => [...document.querySelectorAll('[contenteditable="true"]')].find(e => e.getBoundingClientRect().width > 0)`);
          await this.callInPage(`() => {
            const el = [...document.querySelectorAll('[contenteditable="true"]')].find(e => e.getBoundingClientRect().width > 0);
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
              const el = [...document.querySelectorAll('[contenteditable="true"]')].find(e => e.getBoundingClientRect().width > 0);
              const ceText = el ? (el.innerText || '').trim() : '';
              const btn = document.querySelector('button[data-testid="send-button"]')
                || [...document.querySelectorAll('button')].find(b => /^(Send|发送)$/i.test((b.getAttribute('aria-label') || '').trim()) && b.getBoundingClientRect().width > 0);
              if (!btn) return { ceText, found: false, disabled: true };
              const r = btn.getBoundingClientRect();
              return { ceText, found: r.width > 0, disabled: Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }`, 10000);
            if (sendPoint?.found && !sendPoint.disabled && sendPoint.ceText.length > 0) break;
          }
          if (!sendPoint || !sendPoint.ceText || !sendPoint.found || sendPoint.disabled) {
            throw bridgeError('ChatGPT 发送按钮不可用（可能免费聊天额度已用尽、输入框状态未就绪或页面受限），消息未发送。', 'CHATGPT_SEND_UNAVAILABLE');
          }

          // 7. Reset per-run stream capture state and click Send via trusted mouse events.
          await this.callInPage(`() => {
            window.__pocketChatRun = { status: null, error: null, done: false, streamText: '', buf: '', startedAt: Date.now(), seenBlocks: 0, matchedRequests: 0, sentClickedAt: 0 };
            window.__pocketChatRun.sentClickedAt = Date.now();
            return true;
          }`, 10000);
          await this.cdpMouseClickPoint(sendPoint.x, sendPoint.y);
        });

        // 8. Wait for real conversation id (or fail explicitly). Never resolve success without it.
        const idDeadline = Date.now() + 35_000;
        let preCaptured = false;
        while (Date.now() < idDeadline) {
          const info = await this.callInPage(`() => {
            const cap = window.__pocketChatRun;
            return {
              url: location.href,
              status: cap?.status ?? null,
              error: cap?.error || '',
              matched: cap?.matchedRequests || 0,
              done: Boolean(cap?.done),
              earlyText: cap?.streamText || '',
            };
          }`, 10000);
          if (info.earlyText) {
            run.sseAccum += info.earlyText;
            preCaptured = true;
          }
          if (info.status && Number(info.status) !== 200) {
            let detail = String(info.error || '').slice(0, 240);
            try {
              const parsedErr = JSON.parse(info.error);
              if (parsedErr.detail) detail = typeof parsedErr.detail === 'string' ? parsedErr.detail : JSON.stringify(parsedErr.detail).slice(0, 240);
            } catch {}
            throw bridgeError(`ChatGPT 拒绝了这条消息（HTTP ${info.status}）：${detail || '请求未通过安全校验或额度受限'}`, 'CHATGPT_SEND_FAILED', Number(info.status));
          }
          if (!run.conversationId) {
            const m = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(info.url || '');
            if (m) run.conversationId = m[1];
          }
          if (!run.conversationId && run.sseAccum) {
            const parsed = parseConversationSse(run.sseAccum);
            if (parsed.conversationId) run.conversationId = parsed.conversationId;
            if (parsed.errorMessage) throw bridgeError(parsed.errorMessage, 'CHATGPT_STREAM_ERROR');
          }
          if (run.conversationId && (preCaptured || info.matched > 0 || run.conversationId === threadId)) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!run.conversationId) {
          throw bridgeError('点击发送后 35 秒内未收到 ChatGPT 会话编号（可能被 Cloudflare/风控拦截或页面未提交成功），未确认消息已进入对话，请先刷新查看再重试。', 'CHATGPT_NO_CONVERSATION_ID');
        }

        this.running.delete(run.tempKey);
        this.running.set(run.conversationId, run);
        this.invalidateThreadDetail(run.conversationId);

        const cachedMeta = this.threadsCache.get(run.conversationId) || {};
        const meta = {
          id: run.conversationId,
          title: cachedMeta.title || run.displayUserText.slice(0, 48) || 'ChatGPT 对话',
          kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt',
          archived: false, createdAt: cachedMeta.createdAt || Date.now(), updatedAt: Date.now(),
        };
        this.threadsCache.set(run.conversationId, meta);
        run.startedEmitted = true;
        onEvent('chat/thread/started', { threadId: run.conversationId, draftId: run.draftId, turnId: run.turnId, meta, items: run.snapshotItems() });
        run.readyResolve({ conversationId: run.conversationId, turnId: run.turnId, meta, items: run.snapshotItems(), completedBeforeReturn: false });

        // 9. Stream assistant deltas from the official SSE capture; always tag with real conversationId.
        let lastEmit = '';
        let idleSince = Date.now();
        let sawAnyStream = false;
        const deadline = Date.now() + 15 * 60 * 1000;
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

          const finished = run.stopRequested
            || (sawAnyStream && (snap.done || parsed.complete))
            || (sawAnyStream && Date.now() - idleSince > 45_000)
            || (!sawAnyStream && snap.done && snap.seenBlocks > 0 && Date.now() - idleSince > 6_000);
          if (finished) {
            const emitId = run.conversationId;
            onEvent('item/completed', { threadId: emitId, turnId: run.turnId, item: { id: run.itemId, type: 'agentMessage', text: run.emittedText } });
            onEvent('turn/completed', { threadId: emitId, turn: { id: run.turnId, status: run.stopRequested ? 'interrupted' : 'completed', items: run.snapshotItems() } });
            break;
          }
          if (!sawAnyStream && snap.done && Date.now() - idleSince > 20_000) {
            // Stream closed quickly without parsed text segments; fall through to authoritative refetch.
            break;
          }
        }

        run.completed = true;
        const finalId = run.conversationId;
        const expectedLen = (run.emittedText || '').trim().length;
        for (let attempt = 0; attempt < 5; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? (run.stopRequested ? 1200 : 1500) : 1500));
          try {
            const payload = await this.getThread(finalId, { fresh: true });
            const lastTurn = payload.thread.turns[payload.thread.turns.length - 1];
            const agentChars = (lastTurn?.items || []).filter((it) => it.type === 'agentMessage').reduce((sum, it) => sum + (it.text || '').trim().length, 0);
            if (attempt === 4 || (expectedLen === 0 && agentChars > 0) || (expectedLen > 0 && agentChars >= Math.min(expectedLen, 40))) {
              onEvent('chat/thread/refreshed', { threadId: finalId, turns: payload.thread.turns, meta: payload.meta });
              break;
            }
          } catch {}
        }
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

