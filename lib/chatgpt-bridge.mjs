import WebSocket from 'ws';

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
  constructor({ cdpUrl = DEFAULT_CDP_URL } = {}) {
    this.cdpUrl = cdpUrl.replace(/\/+$/, '');
    this.cdp = null;
    this.targetId = null;
    this.ensurePromise = null;
    this.modelsCache = null;
    this.modelsCachedAt = 0;
    this.threadsCache = new Map();
    this.running = new Map();
    this.seq = 0;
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
          throw bridgeError('远程浏览器里的 ChatGPT 尚未登录。请打开家里的 Remote Chromium（https://browse.orange0323.dpdns.org）登录 chatgpt.com 后再试。', 'CHATGPT_NOT_LOGGED_IN');
        }
        throw error;
      }
    }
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
      const normal = await fetchAll('exclude_conversation_origin=tpp&expand=false&hide_snorlax=false&is_archived=false&is_starred=false');
      let tpp = [];
      try { tpp = await fetchAll('conversation_origin=tpp&expand=false&hide_snorlax=false&is_archived=false&is_starred=false'); } catch (e) {}
      const archived = await fetchAll('is_archived=true');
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

  async getThread(conversationId) {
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
    return { thread: { id: conversationId, turns }, meta };
  }

  async getModels() {
    if (this.modelsCache && Date.now() - this.modelsCachedAt < 5 * 60 * 1000) return this.modelsCache;
    try {
      const list = await this.callInPage(`async () => {
        const r = await api('/backend-api/models?history_and_training_disabled=false');
        if (!r.ok) return [];
        const j = await r.json();
        return (j.models || []).map(m => ({ slug: m.slug, title: m.title || m.slug, tags: m.tags || [] })).filter(m => m.slug);
      }`, 20000);
      const filtered = list.filter((m) => !m.tags.includes('hidden') && !m.slug.includes('multisys') && !m.slug.includes('_mini') && !m.slug.endsWith('-wm'));
      const out = [];
      const seen = new Set();
      const seenTitles = new Set();
      for (const slug of ['auto', 'gpt-6']) {
        const found = filtered.find((m) => m.slug === slug) || list.find((m) => m.slug === slug);
        if (found) {
          const title = slug === 'auto' ? 'Auto（自动选择）' : found.title;
          seen.add(slug); seenTitles.add(found.title); out.push({ slug: found.slug, title });
        }
      }
      for (const m of filtered) {
        if (out.length >= 8) break;
        if (!seen.has(m.slug) && !seenTitles.has(m.title) && /^gpt-[0-9]/i.test(m.slug) && !m.slug.includes('mini') && m.slug !== 'research') {
          seen.add(m.slug); seenTitles.add(m.title); out.push({ slug: m.slug, title: m.title });
        }
      }
      this.modelsCache = (out.length ? out : [{ slug: 'auto', title: 'Auto（自动选择）' }]).map((m, i) => ({
        id: m.slug, model: m.slug, displayName: m.title, isDefault: m.slug === 'auto' || (!out.some((x) => x.slug === 'auto') && i === 0), supportedReasoningEfforts: [],
      }));
      this.modelsCachedAt = Date.now();
      return this.modelsCache;
    } catch {
      return FALLBACK_MODELS;
    }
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

  startTurn({ threadId = null, text, displayText = text, model = 'auto', effort = '', onEvent = () => {} }) {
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
      emittedText: '',
      lastEmitted: '',
      sseAccum: '',
      conversationId: threadId || null,
      tempKey: threadId || `draft-${turnId}`,
      userItem: { id: `u-${turnId}`, type: 'userMessage', content: [{ type: 'text', text: displayText }] },
      readyResolve: null,
      readyReject: null,
      snapshotItems() {
        const items = [this.userItem];
        if (this.emittedText) items.push({ id: this.itemId, type: 'agentMessage', text: this.emittedText });
        return items;
      },
    };
    run.readyPromise = new Promise((resolve, reject) => { run.readyResolve = resolve; run.readyReject = reject; });
    this.running.set(run.tempKey, run);
    const targetPath = threadId ? `/c/${threadId}` : '/';

    run.promise = (async () => {
      try {
        await this.ensurePage();
        await this.callInPage(`async () => {
          const targetPath = ${JSON.stringify(targetPath)};
          const wantText = ${JSON.stringify(text)};
          const modelSlug = ${JSON.stringify(run.model)};
          const wantThink = ${effort === 'high' || effort === 'think' ? 'true' : 'false'};

          window.__pocketChatRun = { status: null, error: null, done: false, streamText: '', buf: '', startedAt: Date.now(), seenBlocks: 0, sentClickedAt: 0 };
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

          function visibleComposer() {
            return [...document.querySelectorAll('[contenteditable="true"]')].find(el => el.getBoundingClientRect().width > 0) || null;
          }

          async function navigateIfNeeded() {
            const here = location.pathname;
            const alreadyThere = here === targetPath || (targetPath === '/' && (here === '/' || here.startsWith('/c/local-chatgpt')));
            if (alreadyThere) return;
            if (window.__reactRouterDataRouter) {
              await window.__reactRouterDataRouter.navigate(targetPath);
            } else {
              location.href = targetPath;
              return;
            }
            for (let i = 0; i < 40; i++) {
              await sleep(200);
              if (visibleComposer()) break;
            }
            await sleep(800);
          }

          await navigateIfNeeded();
          let ce = visibleComposer();
          if (!ce) { await sleep(1500); ce = visibleComposer(); }
          if (!ce) throw new Error('找不到 ChatGPT 输入框，页面可能还在加载。');

          if (modelSlug && modelSlug !== 'auto') {
            const menuBtns = [...document.querySelectorAll('button')].filter(b => {
              const t = (b.innerText || '').trim();
              const a = b.getAttribute('aria-label') || '';
              return /model switcher|模型|Select model/i.test(a) || /^(GPT-|Auto|gpt-)/i.test(t);
            });
            for (const btn of menuBtns.slice(0, 3)) {
              btn.click();
              await sleep(350);
              const items = [...document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"]')];
              const prefix = modelSlug === 'gpt-6' ? 'gpt-6' : modelSlug;
              const opt = items.find(o => (o.innerText || '').trim().toLowerCase().startsWith(prefix));
              if (opt) { opt.click(); await sleep(300); break; }
              document.body.click();
              await sleep(150);
            }
          }
          if (wantThink) {
            const thinkBtn = [...document.querySelectorAll('form button')].find(b => (b.innerText || '').trim() === 'Think' && b.getAttribute('aria-pressed') !== 'true');
            if (thinkBtn) { thinkBtn.click(); await sleep(200); }
          }

          ce = visibleComposer();
          ce.focus();
          ce.click();
          const range = document.createRange();
          range.selectNodeContents(ce);
          const sel = getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand('insertText', false, wantText);
          await sleep(350);
          const form = ce.closest('form');
          let btn = form ? (form.querySelector('button[type="submit"]') || [...form.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || '').toLowerCase() === 'send')) : null;
          if (!btn || btn.disabled) {
            await sleep(600);
            btn = form ? (form.querySelector('button[type="submit"]') || [...form.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || '').toLowerCase() === 'send')) : null;
          }
          if (!btn || btn.disabled) throw new Error('发送按钮不可用（可能是免费额度已用完或页面未就绪）。');
          window.__pocketChatRun.sentClickedAt = Date.now();
          btn.click();
          return true;
        }`, 60000);

        if (!run.conversationId) {
          const idDeadline = Date.now() + 20_000;
          while (Date.now() < idDeadline && !run.conversationId) {
            const urlInfo = await this.callInPage(`async () => ({ url: location.href, earlyText: (window.__pocketChatRun && window.__pocketChatRun.streamText) || '' })`, 10000);
            if (urlInfo.earlyText) {
              run.sseAccum += urlInfo.earlyText;
              const p0 = parseConversationSse(run.sseAccum);
              if (p0.conversationId) run.conversationId = p0.conversationId;
            }
            if (!run.conversationId && urlInfo.url) {
              const m = /\/c\/(?:local-chatgpt%3A)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(urlInfo.url);
              if (m) run.conversationId = m[1];
            }
            if (!run.conversationId) await new Promise((r) => setTimeout(r, 250));
          }
        }
        if (run.conversationId) {
          this.running.delete(run.tempKey);
          run.tempKey = run.conversationId;
          this.running.set(run.conversationId, run);
          const meta = {
            id: run.conversationId, title: run.displayUserText.slice(0, 48) || 'ChatGPT 对话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt',
            archived: false, createdAt: Date.now(), updatedAt: Date.now(),
          };
          this.threadsCache.set(run.conversationId, meta);
          onEvent('chat/thread/started', { threadId: run.conversationId, turnId: run.turnId, meta, items: run.snapshotItems() });
          run.readyResolve({ conversationId: run.conversationId, turnId: run.turnId, meta, items: run.snapshotItems() });
        } else {
          run.readyResolve({ conversationId: null, turnId: run.turnId });
        }

        let lastEmit = '';
        let idleSince = Date.now();
        let sawAnyStream = false;
        const deadline = Date.now() + 15 * 60 * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          const snap = await this.callInPage(`async () => {
            const cap = window.__pocketChatRun;
            if (!cap) return null;
            const out = { status: cap.status, error: cap.error, done: cap.done, text: cap.streamText || '' };
            cap.streamText = '';
            return out;
          }`, 15000);
          if (!snap) continue;
          if (snap.text) run.sseAccum += snap.text;

          const targetId = run.conversationId || threadId;
          if (run.sseAccum || targetId) {
            const parsed = parseConversationSse(run.sseAccum);
            if (parsed.errorMessage) throw bridgeError(parsed.errorMessage, 'CHATGPT_STREAM_ERROR');
            if (parsed.conversationId && !run.conversationId) {
              run.conversationId = parsed.conversationId;
              this.running.delete(run.tempKey);
              run.tempKey = run.conversationId;
              this.running.set(run.conversationId, run);
            }
            const combined = parsed.segments.map((s) => s.text).join('\n\n');
            if (combined !== lastEmit) {
              lastEmit = combined;
              run.emittedText = combined;
              sawAnyStream = true;
              idleSince = Date.now();
              const emitId = run.conversationId || targetId || run.tempKey;
              if (run.lastEmitted && combined.startsWith(run.lastEmitted)) {
                onEvent('item/agentMessage/delta', { threadId: emitId, turnId: run.turnId, itemId: run.itemId, delta: combined.slice(run.lastEmitted.length) });
              } else {
                onEvent('item/snapshot', { threadId: emitId, turnId: run.turnId, items: run.snapshotItems() });
              }
              run.lastEmitted = combined;
            }
          }

          if (sawAnyStream) {
            const finished = snap.done || run.stopRequested || Date.now() - idleSince > 60_000;
            if (finished) {
              const emitId = run.conversationId || targetId;
              if (emitId) {
                onEvent('item/completed', { threadId: emitId, turnId: run.turnId, item: { id: run.itemId, type: 'agentMessage', text: run.emittedText } });
                onEvent('turn/completed', { threadId: emitId, turn: { id: run.turnId, status: run.stopRequested ? 'interrupted' : 'completed', items: run.snapshotItems() } });
              }
              break;
            }
          } else if (snap.done && snap.status && snap.status !== 200) {
            throw bridgeError(`ChatGPT 请求失败（HTTP ${snap.status}）：${String(snap.error || '').slice(0, 200)}`, 'CHATGPT_SEND_FAILED');
          }
        }

        run.completed = true;
        const finalId = run.conversationId || threadId;
        if (finalId) {
          const expectedLen = (run.emittedText || '').trim().length;
          for (let attempt = 0; attempt < 4; attempt++) {
            await new Promise((r) => setTimeout(r, attempt === 0 ? (run.stopRequested ? 1200 : 1800) : 1500));
            try {
              const payload = await this.getThread(finalId);
              const lastTurn = payload.thread.turns[payload.thread.turns.length - 1];
              const agentChars = (lastTurn?.items || []).filter((it) => it.type === 'agentMessage').reduce((sum, it) => sum + (it.text || '').trim().length, 0);
              if (attempt === 3 || agentChars >= Math.min(expectedLen, 40) && (expectedLen === 0 || agentChars > 0)) {
                onEvent('chat/thread/refreshed', { threadId: finalId, turns: payload.thread.turns, meta: payload.meta });
                break;
              }
            } catch {}
          }
        }
      } catch (error) {
        run.completed = true;
        run.failed = true;
        const emitId = run.conversationId || threadId || run.tempKey;
        run.readyReject(error);
        onEvent('error', { threadId: emitId, turnId: run.turnId, willRetry: false, error: { message: error.message || 'ChatGPT 对话发送失败。' } });
        onEvent('turn/completed', { threadId: emitId, turn: { id: run.turnId, status: 'failed', error: { message: error.message || '发送失败' }, items: run.snapshotItems() } });
      } finally {
        run.completed = true;
        run.readyResolve({ conversationId: run.conversationId || threadId || null, turnId: run.turnId, completedBeforeReturn: true });
        setTimeout(() => {
          for (const [k, r] of this.running) if (r === run && run.completed) this.running.delete(k);
        }, 10_000).unref?.();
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

