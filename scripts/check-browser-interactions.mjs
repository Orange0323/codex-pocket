// Runs against an isolated gateway and browser profile; never touches live chats.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { createGateway } from '../lib/gateway.mjs';
import { CodexHistory } from '../lib/history.mjs';
const root = path.resolve(import.meta.dirname, '..');
const scratch = await mkdtemp(path.join(tmpdir(), 'pocket-browser-check-'));
const userImagePath = path.join(scratch, 'user-message.png');
await writeFile(userImagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/iQAAAAASUVORK5CYII=', 'base64'));
const pause = ms => new Promise(r => setTimeout(r, ms));
const until = async fn => { for (let i = 0; i < 100; i++) { try { const v = await fn(); if (v) return v; } catch {} await pause(100); } throw new Error('Condition timed out'); };
function contrastAuditInPage() {
  const parse = (value) => {
    const match = value.match(/rgba?\(([^)]+)\)/);
    if (!match) return null;
    const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()));
    return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
  };
  const luminance = ({ r, g, b }) => {
    const channel = (value) => {
      const normalized = value / 255;
      return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const ratio = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
  const failures = [];
  for (const element of document.querySelectorAll("body *")) {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0 || rect.width === 0 || rect.height === 0 || element.classList.contains("sr-only")) continue;
    const text = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent.trim()).filter(Boolean).join(" ");
    if (!text) continue;
    let backdrop = { r: 255, g: 255, b: 255 };
    for (let current = element; current; current = current.parentElement) {
      const color = parse(getComputedStyle(current).backgroundColor);
      if (color?.a === 1) { backdrop = color; break; }
    }
    const foreground = parse(style.color);
    if (foreground && ratio(foreground, backdrop) < 4.5) failures.push({ text: text.slice(0, 40), selector: element.id || element.className || element.tagName, color: style.color, background: backdrop, ownBackground: style.backgroundColor, opacity: style.opacity, disabled: element.disabled });
  }
  return failures;
}
class Backend extends EventEmitter {
  connected = true; calls = []; answers = []; goal = null; desktopThread = null;
  compactError = ''; resumeDelay = 0; blockedThreadIds = new Set();
  skills = [
    { name: 'summarize', path: 'C:\\fixture-skills\\summarize\\SKILL.md', enabled: true, scope: 'user', description: '整理并提炼资料', interface: { displayName: '资料整理' } },
    { name: 'disabled-skill', path: 'C:\\fixture-skills\\disabled\\SKILL.md', enabled: false, scope: 'user', description: '不应出现' },
  ];
  rateLimits = { rateLimits: { limitId: 'codex', primary: { windowDurationMins: 300, usedPercent: 35, resetsAt: 1893456000 }, secondary: { windowDurationMins: 10080, usedPercent: 55, resetsAt: 1896048000 } } };
  thread = { id: 'browser-fixture', turns: [] };
  sections = [
    { id: 'sec-pinned', name: 'Pinned', appearance: null },
    { id: 'sec-existing', name: 'C-本机优化', appearance: null },
  ];
  sectionSequence = 0;
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'model/list') return { data: [
      { id: 'test', model: 'test', displayName: 'Test model', supportedReasoningEfforts: [] },
      { id: 'new-model', model: 'new-model', displayName: 'New model', supportedReasoningEfforts: ['high', 'ultra'].map(reasoningEffort => ({ reasoningEffort, description: '' })) },
    ] };
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'plus' } };
    if (method === 'account/rateLimits/read') return this.rateLimits;
    if (method === 'thread/list') return { data: this.desktopThread && !params.archived ? [{ ...this.desktopThread, section: this.sections.find(s => s.id === this.desktopThread.section?.id) || this.desktopThread.section || null, turns: [] }] : [], nextCursor: null };
    if (method === 'threadSection/list') return { data: this.sections.map(section => ({ ...section })), nextCursor: null };
    if (method === 'threadSection/create') {
      const section = { id: `sec-browser-${++this.sectionSequence}`, name: params.name, appearance: null };
      this.sections.push(section);
      return { section };
    }
    if (method === 'threadSection/update') {
      const section = this.sections.find(item => item.id === params.sectionId);
      if (section) section.name = params.name;
      return { section };
    }
    if (method === 'threadSection/delete') {
      this.sections = this.sections.filter(item => item.id !== params.sectionId);
      for (const thread of [this.thread, this.desktopThread]) {
        if (thread?.section?.id === params.sectionId) thread.section = null;
      }
      return {};
    }
    if (method === 'thread/section/move') {
      const target = [this.thread, this.desktopThread].find(item => item?.id === params.threadId);
      const section = params.sectionId ? this.sections.find(item => item.id === params.sectionId) || null : null;
      if (target) target.section = section ? { ...section } : null;
      this.emit('notification', { method: 'thread/section/changed', params: { threadId: params.threadId, sectionId: params.sectionId || null } });
      return {};
    }
    if (method === 'thread/read' && params.threadId === 'desktop-1') return { thread: this.desktopThread };
    if (method === 'thread/resume' && params.threadId === 'desktop-1') {
      if (this.resumeDelay) await pause(this.resumeDelay);
      return { thread: this.desktopThread };
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') return {};
    if (method === 'thread/name/set') return {};
    if (method === 'thread/unsubscribe') return { status: 'unsubscribed' };
    if (method === 'thread/settings/update') return {};
    if (method === 'thread/resume' && this.blockedThreadIds.has(params.threadId)) throw new Error(`thread ${params.threadId} already has an active writer`);
    if (method === 'thread/fork') return { thread: { ...this.thread, id: 'unexpected-fork', turns: [] } };
    if (method === 'thread/turns/list') return { data: [], nextCursor: null };
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    if (['thread/start', 'thread/resume', 'thread/read'].includes(method)) {
      return { thread: { ...this.thread, ...(params.threadId ? { id: params.threadId } : {}) } };
    }
    if (method === 'thread/goal/get') return { goal: this.goal };
    if (method === 'thread/goal/set') { this.goal = { ...this.goal, ...params, status: params.status || 'active', tokensUsed: 0, timeUsedSeconds: 0 }; return { goal: this.goal }; }
    if (method === 'thread/goal/clear') { this.goal = null; return {}; }
    if (method === 'skills/list') return { data: [{ cwd: params.cwds?.[0], errors: [], skills: this.skills }] };
    if (method === 'thread/compact/start') {
      if (this.compactError) throw Object.assign(new Error(this.compactError), { code: 'COMPACT_EMPTY' });
      return {};
    }
    if (method === 'turn/start') {
      const content = (params.input || []).map((part) => part.type === 'text'
        ? { type: 'text', text: part.text }
        : part.type === 'skill' ? { type: 'skill', name: part.name, path: part.path } : part);
      return { turn: { id: 'test-turn', status: 'completed', items: [{ id: 'test-user-message', type: 'userMessage', content }] } };
    }
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    if (method === 'turn/interrupt') {
      if (params.threadId === 'desktop-1' && this.desktopThread) this.desktopThread.status = { type: 'idle' };
      return {};
    }
    throw new Error('Unexpected method ' + method);
  }
  respond(id, result) { this.answers.push({ id, result }); }
  respondError(id, message) { throw new Error(message); }
}
const backend = new Backend();
const performanceCheck = process.argv.includes('--performance');
if (performanceCheck) {
  backend.thread.turns = Array.from({ length: 60 }, (_, i) => ({ id: `history-${i}`, status: 'completed', items: [
    { id: `user-${i}`, type: 'userMessage', content: [{ type: 'text', text: `性能验收问题 ${i}：检查记录，不包含真实会话数据。` }] },
    { id: `command-${i}`, type: 'commandExecution', status: 'completed', command: `test-command-${i}`, aggregatedOutput: (`${i} sample output: preserving every line of the log\n`).repeat(2200) },
    { id: `tool-${i}`, type: 'mcpToolCall', status: 'completed', result: { lines: Array.from({ length: 500 }, (_, j) => `${i}:${j} synthetic tool output with complete details`) } },
    { id: `reply-${i}`, type: 'agentMessage', text: `## 第 ${i} 段回复\n\n` + '这是一段用于检查长会话渲染的文字，包含 **加粗**、列表和 `代码`。\n\n'.repeat(12) + '\n|项目|结果|\n|---|---|\n|测试|通过|\n' },
  ] }));
}
await mkdir(path.join(scratch, 'data'));
await writeFile(path.join(scratch, 'data', 'threads.json'), JSON.stringify([
  { id: backend.thread.id, title: '交互验证', workspaceId: 'default', source: 'web' },
  { id: 'second-thread', title: '第二个会话', workspaceId: 'default', source: 'web' },
]));
await writeFile(path.join(scratch, 'data', 'history.json'), JSON.stringify({
  entries: [{ id: 'desktop-1', title: '桌面续聊验证', workspaceId: 'default', cwd: scratch, updatedAt: 1797945977000, source: 'desktop', archived: false, historyMode: 'paginated' }],
  workspaces: [], lastSyncedAt: 1797946977694,
}));
backend.desktopThread = { id: 'desktop-1', name: '桌面续聊验证', source: 'vscode', cwd: scratch, updatedAt: 1000, historyMode: 'paginated', status: { type: 'notLoaded' }, turns: [] };
await mkdir(path.join(scratch, 'preview'));
await writeFile(path.join(scratch, 'preview', '说明.md'), '# 文件预览\n\n这一行来自本机测试文件。\n\n![图片](pixel.png)');
await writeFile(path.join(scratch, 'preview', 'TODO.md'), '# TODO 预览\n\n第六行：TODO.md 显式链接预览成功。\n');
await writeFile(path.join(scratch, 'preview', 'source.js'), 'const answer = 42;\n');
await writeFile(path.join(scratch, 'preview', 'pixel.png'), Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex'));
if (!performanceCheck) backend.thread.turns = [{ id: 'preview-link-turn', status: 'completed', items: [{
  id: 'preview-link-reply', type: 'agentMessage', text: `查看 \`${path.join(scratch, 'preview', '说明.md')}\` 和 [TODO.md](<${path.join(scratch, 'preview', 'TODO.md')}:6>)，以及 [外链](https://example.com/file)。`,
}] }];
const dataDir = path.join(scratch, 'data');
const history = new CodexHistory({ backend, dataDir });
const handoffCalls = [];
function fakeHandoffRunner({ manifestPath, requestDir }) {
  const wait = (async () => {
    handoffCalls.push(JSON.parse(await readFile(manifestPath, 'utf8')));
    await writeFile(path.join(requestDir, 'desktop-stopped.flag'), '{}');
    backend.blockedThreadIds.clear();
    await until(() => existsSync(path.join(requestDir, 'pocket-ready.flag')) || existsSync(path.join(requestDir, 'abort.flag')));
    await writeFile(path.join(requestDir, 'desktop-started.flag'), '{}');
    if (existsSync(path.join(requestDir, 'abort.flag'))) {
      throw new Error('fixture handoff aborted');
    }
    return { code: 0 };
  })();
  return { wait: () => wait };
}
const chatGptBridge = {
  threads: new Map([
    ['cg-1', {
      meta: { id: 'cg-1', title: 'ChatGPT历史甲', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 3000, gizmoId: 'g-p-self' },
      turns: [
        { id: 'turn-u1', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: '你好 ChatGPT' }] }] },
      { id: 'turn-a1', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', text: '这是来自 ChatGPT 网页的真实回答。\n\n<row align="start">\n  <icon name="file-text" size="3xl" color="#159b83"/>\n  <box flex={1} gap={1}>\n    **[2612290931_v1_A_request.md](sandbox:/mnt/data/2612290931_v1_A_request.md)**\n    <caption>任务编号：2612290931 · v1 · CPU / 静态分析</caption>\n  </box>\n</row>' }] },
      ],
    }],
    ['cg-2', { meta: { id: 'cg-2', title: '已归档的 ChatGPT 对话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: true, updatedAt: 2000, gizmoId: 'g-p-codes' }, turns: [] }],
    ['cg-long', {
      meta: { id: 'cg-long', title: '超长会话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 4000, gizmoId: 'g-p-codes' },
      turns: Array.from({ length: 45 }, (_, index) => ({
        id: `cg-long-turn-${index}`,
        status: 'completed',
        items: [
          { id: `cg-long-u-${index}`, type: 'userMessage', content: [{ type: 'text', text: `长对话第 ${index} 轮问题` }] },
          { id: `cg-long-a-${index}`, type: 'agentMessage', text: index === 44
            ? `长对话第 ${index} 轮回答\n\n<WritingBlock variant="standard" title="折叠写作卡片">\n## 卡片正文\n\n折叠内容\n</WritingBlock><MemoryCite />`
            : `长对话第 ${index} 轮回答` },
        ],
      })),
    }],
  ]),
  running: new Map(),
  holdNext: false,
  held: null,
  getThreadDelay: 0,
  calls: [],
  projects: [
    { id: 'g-p-self', name: '自我提问', description: '持续探索问题', emoji: '🧠', archived: false, starred: true, updatedAt: 5000 },
    { id: 'g-p-codes', name: 'Codes', description: '编程项目', emoji: '⌘', archived: false, starred: false, updatedAt: 4000 },
  ],
  cdp: { close() {} },
  sandboxFiles: new Map([
    ['cg-1|a1|/mnt/data/2612290931_v1_A_request.md', {
      name: '2612290931_v1_A_request.md',
      mime: 'text/markdown',
      bytes: Buffer.from("---\nproject: Heart-VLM\ntask_id: '2612290931'\n---\n\n# 任务清单\n\n- 第一项\n", 'utf8'),
    }],
  ]),
  async listThreads() { this.calls.push('listThreads'); return [...this.threads.values()].map((x) => ({ ...x.meta })); },
  async listProjects() { this.calls.push('listProjects'); return this.projects.map((project) => ({ ...project })); },
  async getModels() { return [
    { id: 'auto', model: 'auto', displayName: 'Default（默认模型）', menuLabel: 'Default', isDefault: true, older: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', menuLabel: 'GPT-6.3 Astra', older: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', menuLabel: 'GPT-6.2 Sol', older: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', menuLabel: 'GPT-6.1 Terra', older: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'GPT-6 Luna', menuLabel: 'GPT-6 Luna', older: false, supportedReasoningEfforts: [] },
    { id: 'gpt-6.2-astra', model: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra', menuLabel: 'GPT-6.2 Astra', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6.2-sol-work', model: 'gpt-6.2-sol-work', displayName: 'GPT-6.2 Sol Work', menuLabel: 'GPT-6.2 Sol Work', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', menuLabel: 'GPT-6.1 Sol', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6-astra', model: 'gpt-6-astra', displayName: 'GPT-6 Astra', menuLabel: 'GPT-6 Astra', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6-sol', model: 'gpt-6-sol', displayName: 'GPT-6 Sol', menuLabel: 'GPT-6 Sol', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', menuLabel: 'GPT-6', older: true, supportedReasoningEfforts: [] },
    { id: 'gpt-5.6-luna', model: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', menuLabel: 'GPT-5.6 Luna', older: true, supportedReasoningEfforts: [] },
  ]; },
  async getThread(id) {
    this.calls.push(['getThread', id]);
    if (this.getThreadDelay) await pause(this.getThreadDelay);
    if (!this.threads.has(id)) throw new Error('missing chatgpt thread');
    const entry = this.threads.get(id);
    return { thread: { id, turns: structuredClone(entry.turns) }, meta: { ...entry.meta } };
  },
  isRunning(id) { return this.running.has(id); },
  getRunningTurn(id) { return this.running.get(id) || null; },
  async stop(id) { this.calls.push(['stop', id]); this.running.delete(id); },
  async renameThread(id, title) { this.calls.push(['rename', id, title]); const t = this.threads.get(id); t.meta.title = title; return t.meta; },
  async setArchived(id, archived) { this.calls.push(['archive', id, archived]); const t = this.threads.get(id); t.meta.archived = archived; return t.meta; },
  async resolveSandboxFile(conversationId, messageId, sandboxPath) {
    this.calls.push(['resolveSandboxFile', conversationId, messageId, sandboxPath]);
    const file = this.sandboxFiles.get(`${conversationId}|${messageId}|${sandboxPath}`);
    if (!file) throw Object.assign(new Error('ChatGPT 中已找不到这个附件。'), { status: 404 });
    return { name: file.name, mime: file.mime, size: file.bytes.length, bytes: Buffer.from(file.bytes) };
  },
  startTurn(params) {
    this.calls.push(['startTurn', { threadId: params.threadId, draftId: params.draftId || null, text: params.text, model: params.model, powerIndex: params.powerIndex }]);
    const realId = params.threadId || 'cg-new-9';
    const turnId = 'cg-run-' + Date.now();
    const meta = this.threads.get(realId)?.meta || { id: realId, title: params.displayText.slice(0, 40), kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: Date.now() };
    const userItems = [{ id: 'u-' + turnId, type: 'userMessage', content: [{ type: 'text', text: params.displayText }] }];
    const entry = this.threads.get(realId) || { meta, turns: [] };
    entry.meta = meta;
    entry.turns.push({ id: 'turn-' + turnId, status: 'inProgress', items: structuredClone(userItems) });
    this.threads.set(realId, entry);
    const self = this;
    const hold = this.holdNext;
    this.holdNext = false;
    const ready = Promise.resolve({ conversationId: realId, turnId, meta, items: structuredClone(userItems) });
    const promise = (async () => {
      await ready;
      self.running.set(realId, { id: turnId, status: 'inProgress', items: structuredClone(userItems) });
      params.onEvent('chat/thread/started', { threadId: realId, ...(params.draftId ? { draftId: params.draftId } : {}), turnId, meta, items: structuredClone(userItems) });
      if (hold) {
        self.held = { realId, turnId, meta, entry, params, userItems };
        return;
      }
      await pause(450);
      if (!self.running.has(realId)) return;
      params.onEvent('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'agent-' + turnId, delta: '流式第一句 ' });
      await pause(450);
      params.onEvent('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'agent-' + turnId, delta: '完整回答' });
      entry.turns[entry.turns.length - 1].status = 'completed';
      entry.turns[entry.turns.length - 1].items.push({ id: 'agent-' + turnId, type: 'agentMessage', text: '流式第一句 完整回答' });
      params.onEvent('item/completed', { threadId: realId, turnId, item: { id: 'agent-' + turnId, type: 'agentMessage', text: '流式第一句 完整回答' } });
      params.onEvent('chat/thread/refreshed', {
        threadId: realId,
        turn: structuredClone(entry.turns[entry.turns.length - 1]),
        previousTurnId: turnId,
        meta: { ...meta, title: params.threadId ? meta.title : 'ChatGPT自动标题' },
      });
      self.running.delete(realId);
      params.onEvent('turn/completed', { threadId: realId, turn: { id: entry.turns[entry.turns.length - 1].id, status: 'completed', items: entry.turns[entry.turns.length - 1].items }, previousTurnId: turnId });
    })();
    promise.catch(() => {});
    return { turnId, readyPromise: ready, promise };
  },
  async finishHeld(answer = '首答完成') {
    const held = this.held;
    if (!held) throw new Error('no held ChatGPT turn');
    this.held = null;
    const { realId, turnId, meta, entry, params, userItems } = held;
    params.onEvent('item/agentMessage/delta', { threadId: realId, turnId, itemId: 'agent-' + turnId, delta: answer });
    const items = [...structuredClone(userItems), { id: 'agent-' + turnId, type: 'agentMessage', text: answer }];
    entry.turns[entry.turns.length - 1] = { id: 'turn-' + turnId, status: 'completed', items };
    params.onEvent('item/completed', { threadId: realId, turnId, item: { id: 'agent-' + turnId, type: 'agentMessage', text: answer } });
    params.onEvent('chat/thread/refreshed', { threadId: realId, turn: structuredClone(entry.turns[entry.turns.length - 1]), previousTurnId: turnId, meta });
    this.running.delete(realId);
    params.onEvent('turn/completed', { threadId: realId, turn: { id: entry.turns[entry.turns.length - 1].id, status: 'completed', items }, previousTurnId: turnId });
  },
};
const gateway = createGateway({ root, dataDir, history, handoffRunner: fakeHandoffRunner, password: 'browser-fixture-password', backend, chatgptBridge: chatGptBridge, config: { host: '127.0.0.1', port: 0, sandbox: 'read-only', defaultModel: 'new-model', defaultEffort: 'ultra', workspaces: [{ id: 'default', name: 'Test', path: scratch }] } });
let edge, socket;
try {
  const port = await gateway.listen(), origin = `http://127.0.0.1:${port}`;
  const profile = path.join(scratch, 'edge');
  edge = spawn('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  const debugPort = await until(() => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').then(s => s.split('\n')[0]).catch(() => null));
  const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  let seq = 0; const pending = new Map(), errors = [];
  socket.on('message', raw => { const m = JSON.parse(raw); if (m.id) { const p = pending.get(m.id); if (p) { clearTimeout(p.timer); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails); });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; const timer = setTimeout(() => reject(new Error('CDP timeout ' + method)), 10000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const assertReadable = async label => {
    const failures = await evaluate(`(${contrastAuditInPage.toString()})()`);
    assert.deepEqual(failures, [], `${label} has low-contrast visible text`);
  };
  const click = async selector => {
    const point = await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  await cdp('Runtime.enable');
  if (performanceCheck) await cdp('Performance.enable');
  const mobile = process.argv.includes('--mobile');
  await cdp('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1280, height: mobile ? 844 : 900, deviceScaleFactor: 1, mobile });
  await cdp('Page.navigate', { url: origin });
  await until(() => evaluate(`document.getElementById('login-view')?.hidden === false`));
  assert.deepEqual(await evaluate(`[document.documentElement.dataset.uiStyle, document.documentElement.dataset.theme]`), ['codex', 'light']);
  await evaluate(`document.getElementById('password').value='browser-fixture-password'`);
  await click('#login-submit');
  await until(() => evaluate(`document.getElementById('connection-text').textContent==='已连接'`));
  await until(() => evaluate(`document.getElementById('usage-short-summary').textContent.includes('5h 65%') && document.getElementById('usage-weekly-summary').textContent.includes('本周 45%')`));
  assert.equal(chatGptBridge.calls.includes('listThreads'), false);
  assert.match(await evaluate(`document.getElementById('usage-short-reset').textContent`), /重置$/);
  assert.match(await evaluate(`document.getElementById('usage-weekly-reset').textContent`), /重置$/);
  assert.equal(await evaluate(`document.getElementById('model-select').value`), 'new-model');
  assert.equal(await evaluate(`document.getElementById('effort-select').value`), 'ultra');
  assert.equal(await evaluate(`document.querySelector('.sidebar .wordmark-text')?.textContent`), 'Codex');
  assert.equal(await evaluate(`Boolean(document.querySelector('.sidebar .brand-mark'))`), false);
  assert.equal(await evaluate(`document.querySelectorAll('.thread-modes').length`), 0);
  await evaluate(`document.getElementById('mode-switcher').click()`);
  assert.equal(await evaluate(`document.getElementById('mode-menu').hidden`), false);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#mode-menu .mode-option')).map(e=>e.textContent.trim())`), ['Codex', 'ChatGPT']);
  await evaluate(`document.getElementById('mode-switcher').click()`);
  assert.equal(await evaluate(`document.getElementById('mode-menu').hidden`), true);
  assert.equal(await evaluate(`document.getElementById('chatgpt-tools-wrap').hidden`), false);
  assert.equal(await evaluate(`document.getElementById('chatgpt-plus-goal').hidden`), false);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('#send-button .send-arrow')).display !== 'none'`), true);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('#send-button .send-voice-wave')).display`), 'none');
  assert.ok(await evaluate(`document.getElementById('send-button').getBoundingClientRect().width >= 32`));
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('attach-button')).display`), 'none');
  assert.equal(await evaluate(`Boolean(document.querySelector('#boot-view .boot-spinner'))`), true);
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证' && document.getElementById('model-select').value==='new-model'`));
  await evaluate(`window.__preferenceThreadButton = Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证'))`);
  await evaluate(`(()=>{const s=document.getElementById('model-select');s.value='test';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => evaluate(`document.getElementById('model-select').value==='test' && document.getElementById('thread-title').textContent==='交互验证'`));
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')) !== window.__preferenceThreadButton`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('第二个会话')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='第二个会话' && document.getElementById('model-select').value==='new-model'`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证' && document.getElementById('model-select').value==='test'`));
  await evaluate(`(()=>{const s=document.getElementById('model-select');s.value='new-model';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => evaluate(`document.getElementById('model-select').value==='new-model' && document.getElementById('effort-select').value==='ultra'`));
  console.log(JSON.stringify({ phase: 'per-thread-model-preferences', mobile, isolated: true }));
  const desktopResumesBefore = backend.calls.filter(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1').length;
  backend.resumeDelay = 300;
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('桌面续聊验证')).click()`);
  await until(() => backend.calls.filter(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1').length === desktopResumesBefore + 1);
  assert.equal(await evaluate(`document.getElementById('chat-view-mode').disabled`), true);
  assert.equal(await evaluate(`document.getElementById('new-thread').disabled`), true);
  assert.equal(await evaluate(`document.getElementById('model-select').disabled`), true);
  assert.match(await evaluate(`document.getElementById('composer-guidance').textContent`), /正在继续原会话/);
  await evaluate(`document.getElementById('chat-view-mode').click(); document.getElementById('new-thread').click()`);
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await pause(50);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='桌面续聊验证' && document.getElementById('handoff-banner').hidden && document.getElementById('thread-lock-toggle').getAttribute('aria-checked')==='true'`));
  backend.resumeDelay = 0;
  assert.equal(backend.calls.filter(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1').length, desktopResumesBefore + 1);
  assert.equal(backend.calls.filter(call => call.method === 'thread/fork').length, 0);
  assert.equal(await evaluate(`document.getElementById('thread-lock-toggle').getAttribute('aria-checked')`), 'true');
  console.log(JSON.stringify({ phase: 'auto-continue-on-open', mobile, resumedOriginal: true, forked: false }));
  await click('#thread-lock-toggle');
  await until(() => evaluate(`!document.getElementById('handoff-banner').hidden && document.getElementById('release-banner').hidden`));
  const releasedResumes = backend.calls.filter(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1').length;
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证'`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('桌面续聊验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='桌面续聊验证' && !document.getElementById('handoff-banner').hidden`));
  assert.equal(backend.calls.filter(call => call.method === 'thread/resume' && call.params.threadId === 'desktop-1').length, releasedResumes);
  console.log(JSON.stringify({ phase: 'released-thread-stays-readonly', mobile, autoReacquired: false }));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证'`));
  await assertReadable('main workspace');
  if (mobile) {
    await click('#menu-toggle'); await pause(350);
    await assertReadable('mobile sidebar');
  }
  const openStarted = performance.now();
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证'`));
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), backend.thread.id);
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'codex');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:view-kind')`), 'codex');
  await evaluate(`localStorage.setItem('codex-pocket:selected-thread', 'desktop-1')`);
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.getElementById('connection-text').textContent==='已连接' && document.getElementById('thread-title').textContent==='交互验证'`));
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), backend.thread.id);
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:selected-thread')`), backend.thread.id);
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'codex');
  console.log(JSON.stringify({ phase: 'refresh-selection-isolation', mobile, stayedInTab: true }));
  await evaluate(`document.querySelector('.thread-button.active')?.closest('.thread-row')?.querySelector('.thread-rename').click()`);
  await until(() => evaluate(`!!document.querySelector('.thread-rename-input')`));
  await evaluate(`(()=>{const input=document.querySelector('.thread-rename-input');input.value='交互验证 · 已改名';input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));})()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='交互验证 · 已改名'`));
  assert.equal(backend.calls.find(call => call.method === 'thread/name/set')?.params.name, '交互验证 · 已改名');
  console.log(JSON.stringify({ phase: 'inline-rename', mobile, saved: true }));
  if (performanceCheck) {
    await until(() => evaluate(`document.querySelectorAll('#message-list > *').length>=240`));
    const initialOpenMs = Math.round(performance.now() - openStarted);
    await cdp('HeapProfiler.collectGarbage');
    const metrics = async () => Object.fromEntries((await cdp('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    const initial = await metrics();
    const initialDom = await cdp('Memory.getDOMCounters');
    await evaluate(`window.benchmarkMutations=0;window.benchmarkLongTasks=[];window.benchmarkObserver=new MutationObserver(records=>{for(const r of records) if(r.target.id==='message-list') window.benchmarkMutations+=r.addedNodes.length+r.removedNodes.length});window.benchmarkObserver.observe(document.getElementById('message-list'),{childList:true});window.benchmarkPerformance=new PerformanceObserver(list=>window.benchmarkLongTasks.push(...list.getEntries().map(e=>e.duration)));window.benchmarkPerformance.observe({type:'longtask',buffered:false});`);
    const turn = { id: 'stream-turn', status: 'inProgress', items: [{ id: 'stream-output', type: 'agentMessage', text: '' }] };
    backend.emit('notification', { method: 'turn/started', params: { threadId: backend.thread.id, turn } });
    await until(() => evaluate(`document.querySelectorAll('#message-list > *').length===241`));
    await evaluate(`window.benchmarkMutations=0;window.benchmarkLongTasks=[]`);
    const start = await metrics();
    for (let i = 0; i < 100; i++) {
      backend.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: backend.thread.id, turnId: turn.id, itemId: 'stream-output', delta: `stream-${i} ` } });
      await pause(25);
    }
    await until(() => evaluate(`document.querySelector('#message-list > :last-child').textContent.includes('stream-99')`));
    const end = await metrics();
    // A closed tool must still reveal its complete output when requested.
    await evaluate(`document.querySelector('#message-list details').open=true`);
    await until(() => evaluate(`document.querySelector('#message-list details pre').textContent.includes('sample output')`));
    const logVerified = await evaluate(`document.querySelector('#message-list details pre').textContent.length>100000`);
    await evaluate(`document.querySelector('#message-list details').open=false`);
    await pause(100);
    await cdp('HeapProfiler.collectGarbage');
    const final = await metrics();
    const changes = await evaluate(`({mutations:window.benchmarkMutations,longTasks:window.benchmarkLongTasks.length,maxLongTaskMs:Math.round(Math.max(0,...window.benchmarkLongTasks))})`);
    const report = { mobile, fixtureTurns: 60, initialOpenMs, initialHeapMB: +(initial.JSHeapUsedSize/1048576).toFixed(2), finalHeapMB: +(final.JSHeapUsedSize/1048576).toFixed(2), initialDomNodes: initialDom.nodes, streamTaskMs: Math.round((end.TaskDuration-start.TaskDuration)*1000), streamScriptMs: Math.round((end.ScriptDuration-start.ScriptDuration)*1000), streamLayoutMs: Math.round((end.LayoutDuration-start.LayoutDuration)*1000), streamLayouts: end.LayoutCount-start.LayoutCount, ...changes, logVerified };
    console.log(JSON.stringify(report));
    const name = process.argv.find(a => a.startsWith('--report='))?.slice(9) || 'performance-latest';
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('Invalid report filename');
    await writeFile(path.join(root, '.data', name+'.json'), JSON.stringify(report,null,2));
    assert.equal(logVerified,true);assert.equal(errors.length,0);
    const expectedStream = Array.from({ length: 100 }, (_, i) => `stream-${i} `).join('');
    assert.equal(await evaluate(`document.querySelector('#message-list > :last-child .message-body').textContent.trim()`), expectedStream.trim());
    // Existing selections, scroll position and open records survive structural updates too.
    await evaluate(`(()=>{const e=document.querySelector('#message-list .message-body');window.savedHistoryNode=e;const r=document.createRange();r.selectNodeContents(e);const s=getSelection();s.removeAllRanges();s.addRange(r);document.getElementById('messages').scrollTo({top:200,behavior:'instant'});window.savedScroll=document.getElementById('messages').scrollTop;})()`);
    const selectedText = await evaluate(`getSelection().toString()`);
    backend.emit('notification', { method: 'item/started', params: { threadId: backend.thread.id, turnId: turn.id, item: { id: 'new-command', type: 'commandExecution', command: 'stream command', status: 'inProgress', aggregatedOutput: 'first line' } } });
    await until(() => evaluate(`document.querySelectorAll('#message-list > *').length===242`));
    assert.equal(await evaluate(`document.querySelector('#message-list .message-body')===window.savedHistoryNode`), true);
    assert.equal(await evaluate(`getSelection().toString()`), selectedText);
    assert.ok(await evaluate(`Math.abs(document.getElementById('messages').scrollTop-window.savedScroll)<5`));
    await evaluate(`document.querySelector('#message-list > :last-child').open=true`);
    await until(() => evaluate(`document.querySelector('#message-list > :last-child pre')?.textContent.includes('first line')`));
    backend.emit('notification', { method: 'item/commandExecution/outputDelta', params: { threadId: backend.thread.id, turnId: turn.id, itemId: 'new-command', delta: '\nsecond line' } });
    await until(() => evaluate(`document.querySelector('#message-list > :last-child pre').textContent.includes('second line')`));
    await evaluate(`document.querySelector('#message-list > :last-child').open=false`);
    await until(() => evaluate(`!document.querySelector('#message-list > :last-child pre')`));
    backend.emit('notification', { method: 'item/completed', params: { threadId: backend.thread.id, turnId: turn.id, item: { id: 'new-command', type: 'commandExecution', status: 'completed', command: 'stream command', aggregatedOutput: 'complete output without truncation' } } });
    await until(() => evaluate(`document.querySelector('#message-list > :last-child summary').textContent.includes('已完成')`));
    await evaluate(`document.querySelector('#message-list > :last-child').open=true`);
    await until(() => evaluate(`document.querySelector('#message-list > :last-child pre')?.textContent===${JSON.stringify('stream command\n\ncomplete output without truncation')}`));
    // Simulate the visibility event independently from OS focus in headless CI.
    await evaluate(`Object.defineProperty(document,'hidden',{configurable:true,value:true})`);
    backend.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: backend.thread.id, turnId: turn.id, itemId: 'stream-output', delta: 'background-tail' } });
    await pause(150);
    assert.equal(await evaluate(`document.querySelector('#message-list').textContent.includes('background-tail')`), false);
    await evaluate(`delete document.hidden;document.dispatchEvent(new Event('visibilitychange'))`);
    await until(() => evaluate(`document.querySelector('#message-list').textContent.includes('background-tail')`));
    await evaluate(`getSelection().removeAllRanges();delete window.savedHistoryNode`);
    for (let i=0; i<6; i++) {
      const calls = backend.calls.filter(c => c.method==='thread/read').length;
      await evaluate(`document.querySelector('.thread-button').click()`);
      await until(() => backend.calls.filter(c => c.method==='thread/read').length>calls);
      await until(() => evaluate(`document.querySelectorAll('#message-list > *').length===240`));
    }
    await cdp('HeapProfiler.collectGarbage');
    const reopened = await metrics();
    assert.ok(reopened.JSHeapUsedSize < initial.JSHeapUsedSize*1.35+1024*1024, 'Reopening history must not retain old DOM and logs');
    assert.equal(errors.length,0);
    console.log(JSON.stringify({regression:'streaming-history',mobile,selectedTextPreserved:true,scrollPreserved:true,completeLogs:true,backgroundCaughtUp:true,heapAfterSixReopensMB:+(reopened.JSHeapUsedSize/1048576).toFixed(2)}));
  } else {
  backend.emit('request', { id: 81, method: 'item/tool/requestUserInput', params: { threadId: backend.thread.id, itemId: 'question', turnId: 'turn-question', isBlocking: true, questions: [{ id: 'choice', header: '方案', question: '选择一种测试方案', options: [{ label: '方案 A', description: '第一种方案' }, { label: '方案 B', description: '第二种方案' }] }] } });
  await until(() => evaluate(`document.querySelectorAll('.answer-option').length===2`));
  await click('.answer-option:nth-of-type(2) span');
  console.log(JSON.stringify({ phase: 'selected', mobile, options: await evaluate(`Array.from(document.querySelectorAll('.answer-option input'),e=>({value:e.value,checked:e.checked}))`) }));
  assert.equal(await evaluate(`document.querySelectorAll('.answer-option input')[1].checked`), true, 'Clicking the option label must select it');
  await click('.request-actions button');
  await until(() => backend.answers.length);
  assert.deepEqual(backend.answers[0].result, { answers: { choice: { answers: ['方案 B'] } } });
  backend.emit('request', { id: 82, method: 'item/tool/requestUserInput', params: { threadId: backend.thread.id, itemId: 'async-question', turnId: 'async-turn', isBlocking: false, questions: [{ id: 'async-choice', header: '继续', question: '异步问题在回合完成后仍应可选择', options: [{ label: '继续 A', description: '选项 A' }, { label: '继续 B', description: '选项 B' }] }] } });
  await until(() => evaluate(`document.querySelectorAll('.answer-option').length===2`));
  backend.emit('notification', { method: 'turn/completed', params: { threadId: backend.thread.id, turn: { id: 'async-turn', status: 'completed', items: [] } } });
  await pause(200);
  assert.equal(await evaluate(`document.querySelectorAll('.answer-option').length`), 2, 'An unanswered nonblocking question must remain selectable after turn completion');
  await click('.answer-option:nth-of-type(2) span');
  await click('.request-actions button');
  await until(() => backend.answers.length===2);
  assert.deepEqual(backend.answers[1].result, { answers: { 'async-choice': { answers: ['继续 B'] } } });
  if (mobile) await click('#composer-tools-toggle');
  await evaluate(`(()=>{const s=document.getElementById('permission-select');s.value='danger-full-access';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => backend.calls.some(c => c.method === 'thread/resume' && c.params.sandbox === 'danger-full-access'));
  await until(() => evaluate(`document.getElementById('permission-select').value==='danger-full-access' && !document.querySelector('.composer-footnote')`));
  await until(() => evaluate(`!document.getElementById('chatgpt-plus-button').disabled`));
  await click('#chatgpt-plus-button');
  await until(() => evaluate(`!document.getElementById('chatgpt-plus-menu').hidden`));
  await click('#chatgpt-plus-goal');
  await evaluate(`document.getElementById('goal-input').value='浏览器目标验证'; document.getElementById('goal-budget').value='40000'`);
  await click('#goal-save');
  await until(() => evaluate(`!document.getElementById('goal-dialog').open && !document.getElementById('goal-panel').hidden`));
  assert.equal(backend.goal.objective, '浏览器目标验证');
  assert.equal(backend.goal.tokenBudget, 40000);
  assert.equal(backend.goal.origin, 'user');
  assert.equal(backend.calls.filter(c => c.method === 'turn/start').length, 0);
  if (process.argv.includes('--capture')) {
    const shot = await cdp('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(root, '.data', `controls-check-${mobile ? 'mobile' : 'desktop'}.png`), Buffer.from(shot.data, 'base64'));
  }
  await click('#goal-toggle'); await until(() => backend.goal.status === 'paused');
  await until(() => evaluate(`document.getElementById('goal-toggle').textContent==='继续'`));
  await click('#goal-toggle'); await until(() => backend.goal.status === 'active');
  await until(() => evaluate(`!document.getElementById('goal-clear').disabled`));
  await click('#goal-clear'); await until(() => !backend.goal);
  await evaluate(`(()=>{const e=document.getElementById('message-input');e.value='/goal 通过命令设置目标';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(() => evaluate(`!document.getElementById('send-button').disabled`));
  await click('#send-button'); await until(() => backend.goal?.objective === '通过命令设置目标');
  assert.equal(backend.calls.filter(c => c.method === 'turn/start').length, 0);
  await until(() => evaluate(`document.getElementById('message-input').value === ''`));
  console.log(JSON.stringify({ phase: 'permissions-and-goals', mobile, fullAccessApplied: true, duplicateTurns: 0 }));
  const setComposer = async value => evaluate(`(()=>{const e=document.getElementById('message-input');e.focus();e.value=${JSON.stringify(value)};e.setSelectionRange(e.value.length,e.value.length);e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const pressKey = async key => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key });
  };
  const turnStartsBeforeCommands = backend.calls.filter(call => call.method === 'turn/start').length;
  await setComposer('/');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden && !!document.querySelector('[data-slash-id="skill:summarize"]')`));
  const palette = await evaluate(`Array.from(document.querySelectorAll('#slash-menu .slash-option')).map(option=>({id:option.dataset.slashId,text:option.textContent,disabled:option.disabled}))`);
  assert.ok(
    palette.some(item => item.id === 'compact' && item.text.includes('Compact') && item.text.includes("Compact this chat's context") && !item.disabled),
    JSON.stringify(palette),
  );
  assert.ok(palette.some(item => item.id === 'goal'));
  assert.ok(palette.some(item => item.id === 'skill:summarize' && item.text.includes('资料整理')));
  assert.equal(palette.some(item => item.id === 'skill:disabled-skill'), false);
  assert.equal(palette.some(item => item.text.includes('fixture-skills')), false);
  await pause(300);
  await assertReadable('slash command palette');
  await pressKey('ArrowDown');
  assert.equal(await evaluate(`document.querySelector('#slash-menu .slash-option.active')?.dataset.slashId`), 'goal');
  await pressKey('ArrowUp');
  assert.equal(await evaluate(`document.querySelector('#slash-menu .slash-option.active')?.dataset.slashId`), 'compact');
  await pressKey('Escape');
  assert.equal(await evaluate(`document.getElementById('slash-menu').hidden`), true);
  if (!mobile) {
    await setComposer('/sum');
    await until(() => evaluate(`!document.getElementById('slash-menu').hidden && document.querySelectorAll('#slash-menu .slash-option').length===1`));
    await pressKey('Enter');
    await until(() => evaluate(`document.getElementById('message-input').value==='/summarize '`));
    assert.equal(await evaluate(`document.getElementById('slash-menu').hidden`), true);
  }
  await setComposer('/sum');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden && document.querySelectorAll('#slash-menu .slash-option').length===1`));
  await pressKey('Tab');
  await until(() => evaluate(`document.getElementById('message-input').value==='/summarize '`));
  assert.equal(await evaluate(`document.getElementById('slash-menu').hidden`), true);
  await setComposer('/sum');
  await until(() => evaluate(`!!document.querySelector('[data-slash-id="skill:summarize"]')`));
  await click('[data-slash-id="skill:summarize"]');
  await until(() => evaluate(`document.getElementById('message-input').value==='/summarize '`));
  await setComposer('/summarize 请只总结三点');
  await click('#send-button');
  await until(() => backend.calls.filter(call => call.method === 'turn/start').length === turnStartsBeforeCommands + 1);
  const skillTurn = backend.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.equal(skillTurn.params.input[0].text, '请只总结三点');
  assert.equal(skillTurn.params.input[0].text.includes('/summarize'), false);
  assert.deepEqual(skillTurn.params.input[1], { type: 'skill', name: 'summarize', path: 'C:\\fixture-skills\\summarize\\SKILL.md' });
  await until(() => evaluate(`Array.from(document.querySelectorAll('#message-list .message.user .message-body')).some(e=>e.textContent.includes('[技能] summarize'))`));
  assert.equal(await evaluate(`document.querySelector('#message-list .message.user:last-of-type .message-body')?.textContent.includes('/summarize')`), false);
  console.log(JSON.stringify({ phase: 'slash-skills', mobile, filtered: true, keyboard: true, click: true, structuredSkill: true }));

  await setComposer('/');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden && !document.querySelector('[data-slash-id="compact"]')?.disabled`));
  const compactCallsBefore = backend.calls.filter(call => call.method === 'thread/compact/start').length;
  await click('[data-slash-id="compact"]');
  await until(() => backend.calls.filter(call => call.method === 'thread/compact/start').length === compactCallsBefore + 1);
  assert.deepEqual(backend.calls.filter(call => call.method === 'thread/compact/start').at(-1).params, { threadId: backend.thread.id });
  assert.equal(await evaluate(`document.getElementById('message-input').value`), '');
  assert.equal(backend.calls.filter(call => call.method === 'turn/start').length, turnStartsBeforeCommands + 1);
  await until(() => evaluate(`!document.getElementById('composer-guidance').hidden && document.getElementById('composer-guidance').textContent.includes('正在整理上下文')`));
  await setComposer('/compact');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden`));
  const pendingCompact = await evaluate(`(()=>{const option=document.querySelector('[data-slash-id="compact"]');return {disabled:option.disabled,text:option.textContent};})()`);
  assert.equal(pendingCompact.disabled, true);
  assert.match(pendingCompact.text, /正在整理上下文/);
  await setComposer('');
  const compactTurn = { id: 'browser-compact-turn', status: 'inProgress', items: [] };
  backend.emit('notification', { method: 'turn/started', params: { threadId: backend.thread.id, turn: compactTurn } });
  backend.emit('notification', { method: 'item/started', params: { threadId: backend.thread.id, turnId: compactTurn.id, item: { id: 'browser-compaction', type: 'contextCompaction', startedAtMs: 1 } } });
  backend.emit('notification', { method: 'item/completed', params: { threadId: backend.thread.id, turnId: compactTurn.id, item: { id: 'browser-compaction', type: 'contextCompaction', completedAtMs: 2 } } });
  backend.emit('notification', { method: 'turn/completed', params: { threadId: backend.thread.id, turn: { ...compactTurn, status: 'completed', items: [] } } });
  await until(() => evaluate(`Array.from(document.querySelectorAll('#message-list .tool-item summary')).some(e=>e.textContent.includes('整理上下文'))`));
  await until(() => evaluate(`document.getElementById('activity').hidden`));
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('#message-list .message.user .message-body')).some(e=>e.textContent.trim()==='/compact')`), false);

  backend.compactError = 'Nothing to compact';
  const compactFailuresBefore = backend.calls.filter(call => call.method === 'thread/compact/start').length;
  await setComposer('/compact');
  await click('#send-button');
  await until(() => backend.calls.filter(call => call.method === 'thread/compact/start').length === compactFailuresBefore + 1);
  await until(() => evaluate(`!document.getElementById('toast').hidden && document.getElementById('toast').textContent.includes('无法整理上下文')`));
  assert.match(await evaluate(`document.getElementById('toast').textContent`), /Nothing to compact/);
  assert.equal(await evaluate(`document.getElementById('message-input').value`), '/compact');
  assert.equal(backend.calls.filter(call => call.method === 'turn/start').length, turnStartsBeforeCommands + 1);
  backend.compactError = '';
  await setComposer('/compact extra');
  await click('#send-button');
  await until(() => evaluate(`document.getElementById('toast').textContent.includes('不接受附加文字')`));
  await setComposer('/not-a-command');
  await click('#send-button');
  await until(() => evaluate(`document.getElementById('toast').textContent.includes('不支持的斜杠命令')`));
  assert.equal(backend.calls.filter(call => call.method === 'thread/compact/start').length, compactFailuresBefore + 1);
  assert.equal(backend.calls.filter(call => call.method === 'turn/start').length, turnStartsBeforeCommands + 1);
  await setComposer('');
  console.log(JSON.stringify({ phase: 'native-compact-command', mobile, protocolCalls: 1, fallbackTurns: 0, contextCompactionShown: true, errorsExplicit: true }));
  await evaluate(`document.getElementById('guide-button').click()`);
  await until(() => evaluate(`document.getElementById('guide-dialog').open`));
  await assertReadable('guide dialog');
  await click('#close-guide-action');
  if (mobile) await click('#composer-tools-toggle');
  await evaluate(`document.getElementById('files-button').click()`);
  await until(() => evaluate(`document.getElementById('files-dialog').open`));
  const filesPanel = await evaluate(`(()=>{const d=document.getElementById('files-dialog');const r=d.getBoundingClientRect();const app=document.getElementById('app-view').getBoundingClientRect();return{modal:d.matches(':modal'),sidePanel:d.classList.contains('side-panel'),rightAligned:r.right>=innerWidth-1,appEndsBeforePanel:app.right<=r.left+1,bodyDocked:document.body.classList.contains('files-side-open')};})()`);
  if (mobile) {
    assert.equal(filesPanel.modal, true);
    assert.equal(filesPanel.sidePanel, false);
    assert.equal(filesPanel.bodyDocked, false);
  } else {
    assert.equal(filesPanel.modal, false);
    assert.equal(filesPanel.sidePanel, true);
    assert.equal(filesPanel.rightAligned, true);
    assert.equal(filesPanel.appEndsBeforePanel, true);
    assert.equal(filesPanel.bodyDocked, true);
  }
  await until(() => evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).some(e=>e.textContent.includes('preview'))`));
  await assertReadable('workspace file dialog');
  if (mobile) assert.equal(await evaluate(`getComputedStyle(document.getElementById('files-preview-pane')).display`), 'none');
  await evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).find(e=>e.textContent.includes('preview')).click()`);
  await until(() => evaluate(`document.getElementById('files-path').value==='preview'`));
  await until(() => evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).some(e=>e.textContent.includes('说明.md'))`));
  if (mobile) assert.equal(await evaluate(`document.getElementById('files-dialog').classList.contains('preview-open')`), false);
  await evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).find(e=>e.textContent.includes('说明.md')).click()`);
  await until(() => evaluate(`document.getElementById('files-preview-name').textContent==='说明.md'`));
  await until(() => evaluate(`document.querySelector('#files-preview-content .files-preview-markdown')?.textContent.includes('这一行来自本机测试文件')`));
  assert.equal(await evaluate(`document.getElementById('files-preview-content').textContent.includes('<')`), false);
  if (mobile) assert.equal(await evaluate(`document.getElementById('files-dialog').classList.contains('preview-open')`), true);
  if (await evaluate(`!!document.querySelector('#files-preview-content a[data-preview-path]')`)) {
    await click('#files-preview-content a[data-preview-path]');
    await until(() => evaluate(`document.querySelector('#files-preview-content img')?.naturalWidth > 0 || document.querySelector('#files-preview-content img')?.getAttribute('src')?.includes('/api/files/preview')`));
    if (mobile) await click('#files-preview-back');
  }
  await evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).find(e=>e.textContent.includes('source.js')).click()`);
  await until(() => evaluate(`document.querySelector('#files-preview-content pre')?.textContent.includes('const answer = 42')`));
  assert.equal(await evaluate(`document.getElementById('files-preview-actions').querySelector('a').getAttribute('download')`), 'source.js');
  assert.match(await evaluate(`document.getElementById('files-preview-actions').querySelector('a').getAttribute('href')`), /\/api\/files\/download/);
  if (mobile) await click('#files-preview-back');
  await evaluate(`Array.from(document.querySelectorAll('#files-list .file-name')).find(e=>e.textContent.includes('pixel.png')).click()`);
  await until(() => evaluate(`document.querySelector('#files-preview-content img')?.getAttribute('src')?.includes('/api/files/preview')`));
  await click('#close-files');
  await until(() => evaluate(`!document.body.classList.contains('files-side-open')`));
  console.log(JSON.stringify({ phase: 'workspace-file-preview', mobile, markdownRendered: true, sourceShown: true, imagePreview: true, downloadPreserved: true }));
  await until(() => evaluate(`document.querySelectorAll('#message-list [data-preview-path]').length===2`));
  const replyLinks = await evaluate(`Array.from(document.querySelectorAll('#message-list [data-preview-path]')).map(link=>({text:link.textContent,path:link.dataset.previewPath,href:link.getAttribute('href'),download:link.hasAttribute('download')}))`);
  assert.deepEqual(replyLinks.map(link => link.path), ['preview/说明.md', 'preview/TODO.md']);
  assert.equal(replyLinks.some(link => link.download || link.href !== '#'), false);
  assert.equal(await evaluate(`(()=>{const link=document.querySelector('#message-list a[href="https://example.com/file"]');return link?.target==='_blank'&&link?.rel==='noopener noreferrer';})()`), true);
  await evaluate(`Array.from(document.querySelectorAll('#message-list [data-preview-path]')).find(link=>link.textContent==='TODO.md').click()`);
  await until(() => evaluate(`document.getElementById('files-dialog').open && document.getElementById('files-preview-name').textContent==='TODO.md'`));
  await until(() => evaluate(`document.querySelector('#files-preview-content .files-preview-markdown')?.textContent.includes('TODO.md 显式链接预览成功')`));
  await click('#close-files');
  await until(() => evaluate(`!document.getElementById('files-dialog').open && !document.body.classList.contains('files-side-open')`));
  await evaluate(`document.querySelector('#message-list [data-preview-path]').click()`);
  await until(() => evaluate(`document.getElementById('files-dialog').open && document.getElementById('files-preview-name').textContent==='说明.md'`));
  await until(() => evaluate(`document.querySelector('#files-preview-content .files-preview-markdown')?.textContent.includes('文件预览')`));
  assert.equal(await evaluate(`document.getElementById('files-dialog').matches(':modal')`), false);
  if (!mobile) {
    const inlinePanel = await evaluate(`(()=>{const d=document.getElementById('files-dialog').getBoundingClientRect();const app=document.getElementById('app-view').getBoundingClientRect();return{docked:document.body.classList.contains('files-side-open'),appEndsBeforePanel:app.right<=d.left+1};})()`);
    assert.deepEqual(inlinePanel, { docked: true, appEndsBeforePanel: true });
  }
  await assertReadable('inline file preview');
  console.log(JSON.stringify({ phase: 'chat-code-path-preview', mobile, clickable: true, inline: true, explicitMarkdownLink: true, lineSuffixStripped: true }));
  if (await evaluate(`document.getElementById('files-dialog').open`)) await click('#close-files');
  await until(() => evaluate(`!document.getElementById('files-dialog').open`));

  // Real non-blocking Codex questions arrive as agent messages with string
  // options, without an item/tool/requestUserInput JSON-RPC request.
  const message = { id: 'call_async', type: 'agentMessage', text: '用哪种格式？\n- 文字\n- 表格', questions: [
    { title: '用哪种格式？', options: ['文字', '表格'] }, { title: '还有什么要求？', options: null },
  ] };
  const asyncTurn = { id: 'turn-message', status: 'inProgress', items: [message] };
  const emit = (method, params) => backend.emit('notification', { method, params: { threadId: backend.thread.id, ...params } });
  backend.thread.turns.push(asyncTurn);
  emit('turn/started', { turn: { ...asyncTurn, items: [] } });
  emit('item/completed', { turnId: asyncTurn.id, item: message });
  await until(() => evaluate(`document.querySelectorAll('#requests .question-field').length===2`));
  const turnStartsBeforeAsyncQ = backend.calls.filter(c => c.method==='turn/start').length;
  await click('.answer-option:nth-of-type(2) span');
  asyncTurn.status = 'completed';
  emit('turn/completed', { turn: asyncTurn });
  await until(() => evaluate(`document.getElementById('stop-button').hidden`));
  assert.equal(await evaluate(`document.querySelector('#requests input:checked')?.value`), '表格');
  await evaluate(`(()=>{const el = document.querySelector('.question-field:last-child input[type=text]');el.value='补充文字';el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await click('#requests button[type=submit]');
  await until(() => backend.calls.filter(c => c.method==='turn/start').length > turnStartsBeforeAsyncQ);
  const followups = backend.calls.filter(c => c.method==='turn/start').slice(turnStartsBeforeAsyncQ);
  assert.equal(followups.length, 1);
  const reply = followups[0].params.input[0].text;
  assert.deepEqual(JSON.parse(reply.split('\n')[1]).map(row => row.answer), ['表格', '补充文字']);
  await until(() => evaluate(`document.getElementById('requests').hidden`));
  emit('item/completed', { turnId: 'test-turn', item: { id: 'answer', type: 'userMessage', content: [{ type: 'text', text: reply }] } });
  await until(() => evaluate(`document.getElementById('message-list').textContent.includes('补充文字')`));
  assert.equal(await evaluate(`document.getElementById('message-list').textContent.includes('send_user_message_question_reply')`), false);
  console.log(JSON.stringify({ phase: 'async-questions', mobile, selectionSurvivedCompletion: true, followups: followups.length }));

  await click('#close-files');
  const pasteResult = await evaluate(`(()=>{
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/iQAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const file = new File([bytes], '', { type: 'image/png' });
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
    Object.defineProperty(event.clipboardData, 'items', { value: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] });
    document.getElementById('composer').dispatchEvent(event);
    return event.defaultPrevented;
  })()`);
  assert.equal(pasteResult, true);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.attachment-chip')).some(e=>e.textContent.includes('pasted-image'))`));
  console.log(JSON.stringify({ phase: 'clipboard-image-paste', mobile, uploaded: true }));
  await until(() => evaluate(`!document.getElementById('thread-lock-toggle').hidden && document.getElementById('thread-lock-toggle').getAttribute('aria-checked')==='true'`));
  console.log(JSON.stringify({ phase: 'thread-lock-switch', mobile, visibleForPocketThread: true, checked: true }));
  const activeTurn = { id: 'browser-steer-turn', status: 'inProgress', items: [] };
  backend.thread.turns.push(activeTurn);
  backend.emit('notification', { method: 'turn/started', params: { threadId: backend.thread.id, turn: activeTurn } });
  await until(() => evaluate(`!document.getElementById('composer-guidance').hidden && !document.getElementById('stop-button').hidden`));
  assert.equal(await evaluate(`document.getElementById('model-select').disabled`), false);
  const activeModelBefore = await evaluate(`document.getElementById('model-select').value`);
  const activeModelNext = await evaluate(`Array.from(document.getElementById('model-select').options).find(o => o.value !== document.getElementById('model-select').value)?.value`);
  const settingsBefore = backend.calls.filter(call => call.method === 'thread/settings/update').length;
  await evaluate(`(()=>{const s=document.getElementById('model-select');s.value=${JSON.stringify(activeModelNext)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => backend.calls.filter(call => call.method === 'thread/settings/update').length > settingsBefore);
  assert.equal(backend.calls.filter(call => call.method === 'thread/settings/update').at(-1).params.model, activeModelNext);
  await until(() => evaluate(`document.getElementById('toast').textContent.includes('下一回合生效')`));
  const settingsBeforeRestore = backend.calls.filter(call => call.method === 'thread/settings/update').length;
  await evaluate(`(()=>{const s=document.getElementById('model-select');s.value=${JSON.stringify(activeModelBefore)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => backend.calls.filter(call => call.method === 'thread/settings/update').length > settingsBeforeRestore);
  await setComposer('/');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden`));
  const activeCompact = await evaluate(`(()=>{const option=document.querySelector('[data-slash-id="compact"]');return {disabled:option.disabled,text:option.textContent};})()`);
  assert.equal(activeCompact.disabled, true);
  assert.match(activeCompact.text, /当前对话进行中/);
  await setComposer('');
  await assertReadable('steering composer');
  await evaluate(`(()=>{const e=document.getElementById('message-input');e.value='调整当前任务方向';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  assert.equal(await evaluate(`document.getElementById('send-button').disabled`), false);
  await click('#send-button');
  await until(() => backend.calls.some(call => call.method === 'turn/steer'));
  const steer = backend.calls.find(call => call.method === 'turn/steer');
  assert.equal(steer.params.expectedTurnId, activeTurn.id);
  assert.equal(steer.params.clientUserMessageId.length > 0, true);
  assert.match(steer.params.input[0].text, /^调整当前任务方向/);
  assert.match(steer.params.input[0].text, /pasted-image/);
  await until(() => evaluate(`document.querySelector('.pending-message .message-label')?.textContent.includes('已排队，等待引导')`));
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.querySelector('.pending-message .message-label')?.textContent.includes('已排队，等待引导') && document.getElementById('messages').textContent.includes('调整当前任务方向')`), { timeout: 10000 });
  await until(() => evaluate(`!document.getElementById('stop-button').hidden`));
  assert.equal(backend.calls.some(call => call.method === 'thread/fork'), false, 'refreshing a pending steer must not fork the conversation');
  backend.emit('notification', { method: 'item/started', params: { threadId: backend.thread.id, turnId: activeTurn.id, item: { id: 'browser-steer-user', type: 'userMessage', content: [{ type: 'text', text: steer.params.input[0].text }] } } });
  await until(() => evaluate(`!document.querySelector('.pending-message')`));
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await pause(80);
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await until(() => backend.calls.some(call => call.method === 'turn/interrupt' && call.params.turnId === activeTurn.id));
  backend.emit('notification', { method: 'turn/completed', params: { threadId: backend.thread.id, turn: { ...activeTurn, status: 'interrupted', items: [] } } });
  await until(() => evaluate(`document.getElementById('stop-button').hidden`));
  console.log(JSON.stringify({ phase: 'steer-and-double-escape', mobile, steered: true, stopped: true }));
  const diffTurnId = 'browser-diff-turn';
  const diffItem = { id: 'browser-diff-item', type: 'fileChange', status: 'completed', changes: [
    { path: `${process.cwd().replaceAll('/', '\\')}\\src\\demo.js`, kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2; // <script>alert(1)</script>\n' },
    { path: `${process.cwd().replaceAll('/', '\\')}\\docs\\new.md`, kind: { type: 'add' }, diff: '# 新增标题\n\n正文内容\n' },
  ] };
  backend.emit('notification', { method: 'turn/started', params: { threadId: backend.thread.id, turn: { id: diffTurnId, status: 'inProgress', items: [] } } });
  backend.emit('notification', { method: 'item/completed', params: { threadId: backend.thread.id, turnId: diffTurnId, item: diffItem } });
  backend.emit('notification', { method: 'turn/diff/updated', params: { threadId: backend.thread.id, turnId: diffTurnId, diff: [
    'diff --git a/src/demo.js b/src/demo.js', '--- a/src/demo.js', '+++ b/src/demo.js', '@@ -1 +1 @@', '-const a = 1;', '+const a = 2;', '',
  ].join('\n') } });
  backend.emit('notification', { method: 'turn/completed', params: { threadId: backend.thread.id, turn: { id: diffTurnId, status: 'completed', items: [diffItem] } } });
  await until(() => evaluate(`Array.from(document.querySelectorAll('#message-list .tool-item summary')).some(s=>s.textContent.includes('文件更改 · 2 个文件'))`));
  await evaluate(`Array.from(document.querySelectorAll('#message-list .tool-item')).find(d=>d.querySelector('summary').textContent.includes('文件更改 · 2 个文件')).open=true`);
  await until(() => evaluate(`(()=>{const d=Array.from(document.querySelectorAll('#message-list .tool-item')).find(d=>d.querySelector('summary').textContent.includes('文件更改 · 2 个文件'));return d.querySelectorAll('.d2h-diff-table').length>=1;})()`));
  const diffCheck = await evaluate(`(()=>{const d=Array.from(document.querySelectorAll('#message-list .tool-item')).find(d=>d.querySelector('summary').textContent.includes('文件更改 · 2 个文件'));return {hasDel:d.querySelectorAll('.d2h-del').length,hasIns:d.querySelectorAll('.d2h-ins').length,files:d.querySelectorAll('.diff-file-block').length,rawScript:d.innerHTML.includes('<script>'),inlineStyle:d.innerHTML.includes('style='),turnDiffShown:Array.from(document.querySelectorAll('#message-list .turn-diff-item summary')).some(s=>s.textContent.includes('本回合文件变更'))};})()`);
  assert.ok(diffCheck.files >= 2, JSON.stringify(diffCheck));
  assert.ok(diffCheck.hasDel > 0 && diffCheck.hasIns > 0, JSON.stringify(diffCheck));
  assert.equal(diffCheck.rawScript, false);
  assert.equal(diffCheck.inlineStyle, false);
  assert.equal(diffCheck.turnDiffShown, true);

  backend.emit('notification', { method: 'item/completed', params: { threadId: backend.thread.id, turnId: diffTurnId, item: { id: 'browser-hl-msg', type: 'agentMessage', text: '```js\nconst answer = 42;\n// comment\n```\n' } } });
  await until(() => evaluate(`Array.from(document.querySelectorAll('#message-list pre > code[data-lang="js"]')).some(c=>c.dataset.highlighted==='true'&&c.querySelector('.hljs-keyword'))`));
  const hlCheck = await evaluate(`(()=>{const c=Array.from(document.querySelectorAll('#message-list pre > code[data-lang="js"]')).find(c=>c.dataset.highlighted==='true'&&c.textContent.includes('const answer = 42;'));const kw=c.querySelector('.hljs-keyword');return {hasKw:!!kw,kwColor:kw?getComputedStyle(kw).color:null,inlineStyle:c.innerHTML.includes('style=')};})()`);
  assert.equal(hlCheck.hasKw, true);
  assert.ok(hlCheck.kwColor && hlCheck.kwColor !== 'rgb(26, 26, 26)', JSON.stringify(hlCheck));
  assert.equal(hlCheck.inlineStyle, false);
  await assertReadable('diff and code highlight');
  console.log(JSON.stringify({ phase: 'diff-and-code-highlight', mobile, files: diffCheck.files, highlighted: true, inlineStyle: false }));
  await until(() => evaluate(`!document.getElementById('thread-lock-toggle').hidden && !document.getElementById('thread-lock-toggle').disabled`));
  await click('#thread-lock-toggle');
  await until(() => backend.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === backend.thread.id));
  await until(() => evaluate(`document.getElementById('thread-lock-toggle').getAttribute('aria-checked')==='false' && !document.getElementById('handoff-banner').hidden`));
  assert.equal(await evaluate(`document.getElementById('thread-lock-text').textContent`), '已让给本机');
  console.log(JSON.stringify({ phase: 'thread-lock-release', mobile, released: true, backendUnsubscribed: true }));
  await click('#thread-lock-toggle');
  await until(() => evaluate(`document.getElementById('thread-lock-toggle').getAttribute('aria-checked')==='true' && document.getElementById('thread-lock-text').textContent==='Pocket 占用中'`));
  await click('#thread-lock-toggle');
  await until(() => evaluate(`document.getElementById('thread-lock-toggle').getAttribute('aria-checked')==='false'`));
  await click('#continue-desktop');
  await until(() => evaluate(`document.getElementById('continue-dialog').open`));
  assert.equal(await evaluate(`document.getElementById('force-takeover').textContent`), '强制切到 Pocket');
  assert.equal(await evaluate(`document.querySelector('#continue-dialog').innerText.includes('绝不自动创建分支')`), true);
  await click('#close-continue');
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-row')).some(row=>row.textContent.includes('交互验证'))`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-row')).find(row=>row.textContent.includes('交互验证')).querySelector('.thread-archive').click()`);
  await until(() => evaluate(`!Array.from(document.querySelectorAll('.thread-button')).some(button=>button.textContent.includes('交互验证'))`));
  await evaluate(`(()=>{const select=document.getElementById('history-filter');select.value='archived';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-row')).some(row=>row.textContent.includes('交互验证')&&row.querySelector('.thread-archive').textContent==='还原')`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-row')).find(row=>row.textContent.includes('交互验证')).querySelector('.thread-archive').click()`);
  await evaluate(`(()=>{const select=document.getElementById('history-filter');select.value='all';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(button=>button.textContent.includes('交互验证'))`));
  console.log(JSON.stringify({ phase: 'archive-ui', mobile, archived: true, restored: true }));
  if (mobile && await evaluate(`!document.body.classList.contains('sidebar-open')`)) {
    await click('#menu-toggle');
    await pause(350);
  }
  const ownershipToggle = label => `Array.from(document.querySelectorAll('.thread-row')).find(row=>row.textContent.includes(${JSON.stringify(label)})).querySelector('.ownership-toggle')`;
  await until(() => evaluate(`${ownershipToggle('第二个会话')}.classList.contains('held')`));
  const handoffCallsBeforeDirect = handoffCalls.length;
  backend.blockedThreadIds.add('second-thread');
  backend.blockedThreadIds.add('desktop-1');
  await evaluate(`${ownershipToggle('第二个会话')}.click()`); // release held green -> off
  await until(() => evaluate(`${ownershipToggle('第二个会话')}.classList.contains('off')`));
  await evaluate(`${ownershipToggle('第二个会话')}.click()`); // direct takeover fails -> amber pending
  await until(() => evaluate(`${ownershipToggle('第二个会话')}.classList.contains('pending') && !document.getElementById('ownership-switch-button').hidden && document.getElementById('ownership-switch-button').textContent.includes('重启 Desktop')`));
  assert.equal(handoffCalls.length, handoffCallsBeforeDirect);
  assert.match(await evaluate(`getComputedStyle((${ownershipToggle('第二个会话')}).querySelector('.ownership-track')).backgroundColor`), /rgb\(212, 168, 83\)/);

  // A thread that CAN be resumed directly turns green without touching restart.
  await evaluate(`${ownershipToggle('交互验证')}.click()`); // direct resume -> green
  await until(() => evaluate(`${ownershipToggle('交互验证')}.classList.contains('held')`));
  assert.equal(handoffCalls.length, handoffCallsBeforeDirect);

  // Restart button only handles pending items, never auto-adding already-held threads.
  await evaluate(`window.confirm = () => true`);
  await evaluate(`document.getElementById('ownership-switch-button').click()`);
  await until(async () => handoffCalls.length === handoffCallsBeforeDirect + 1);
  assert.deepEqual(handoffCalls[handoffCallsBeforeDirect].selectedThreadIds, ['second-thread']);
  await until(() => evaluate(`${ownershipToggle('第二个会话')}.classList.contains('held')`));
  assert.equal(backend.calls.filter(call => call.method === 'thread/fork').length, 0);
  await until(() => evaluate(`document.getElementById('ownership-switch-button').hidden`));

  // Verify Claude skill tokens and avatar rendering (terracotta disc + native light icon, not a black square).
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证'))?.click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent.includes('交互验证') && document.querySelector('.message:not(.user) .message-avatar')`));
  assert.equal(await evaluate(`document.documentElement.dataset.uiStyle`), 'codex');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:ui-style')`), null);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.message:not(.user) .message-avatar')).display`), 'none');
  const setUiStyle = (style) => evaluate(`(() => {
    const select = document.getElementById('ui-style-select');
    select.value = ${JSON.stringify(style)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await setUiStyle('claude');
  const claudeStyle = await evaluate(`(()=>{
    const avatar = document.querySelector('.message:not(.user) .message-avatar');
    const mark = avatar.querySelector('.chatgpt-mark');
    return {
      bodyBg: getComputedStyle(document.body).backgroundColor,
      sendBg: (()=>{const input=document.getElementById('message-input');const before=input.value;input.value='style probe';input.dispatchEvent(new Event('input',{bubbles:true}));const bg=getComputedStyle(document.getElementById('send-button')).backgroundColor;input.value=before;input.dispatchEvent(new Event('input',{bubbles:true}));return bg;})(),
      avatarBg: getComputedStyle(avatar).backgroundColor,
      markFilter: getComputedStyle(mark).filter,
      focus: getComputedStyle(document.documentElement).getPropertyValue('--claude-primary').trim(),
    };
  })()`);
  assert.equal(claudeStyle.bodyBg, 'rgb(250, 248, 245)');
  assert.equal(claudeStyle.sendBg, 'rgb(184, 80, 45)');
  assert.equal(claudeStyle.avatarBg, 'rgb(217, 119, 87)');
  assert.equal(claudeStyle.markFilter, 'none');
  assert.equal(claudeStyle.focus, '#D97757');
  const readClaudeSidebar = () => evaluate(`(() => {
    const sidebar = getComputedStyle(document.querySelector('.sidebar'));
    const active = getComputedStyle(document.querySelector('.thread-button.active'));
    const activeBefore = getComputedStyle(document.querySelector('.thread-button.active'), '::before');
    return { radius: sidebar.borderRadius, shadow: sidebar.boxShadow, activeRadius: active.borderRadius, activeBg: active.backgroundColor, marker: activeBefore.display };
  })()`);
  assert.deepEqual(await readClaudeSidebar(), { radius: '0px', shadow: 'none', activeRadius: '10px', activeBg: 'rgb(245, 230, 211)', marker: 'none' });

  await evaluate(`${ownershipToggle('第二个会话')}.click()`);
  await until(() => evaluate(`${ownershipToggle('第二个会话')}.classList.contains('off') && document.getElementById('ownership-summary').textContent==='Pocket 1'`));
  assert.ok(backend.calls.some(call => call.method === 'thread/unsubscribe' && call.params.threadId === 'second-thread'));
  await assertReadable('ownership controls');
  console.log(JSON.stringify({ phase: 'direct-first-ownership-and-claude-style', mobile, directResumed: true, pendingRestartOnly: true, avatarVisible: true, forked: false }));

  await evaluate(`document.getElementById('theme-toggle').blur(); localStorage.removeItem('codex-pocket:theme'); document.getElementById('theme-toggle').click()`);
  await pause(100);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'dark' && document.getElementById('theme-toggle').textContent === '浅色'`));
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:theme')`), 'dark');
  assert.deepEqual(await readClaudeSidebar(), { radius: '0px', shadow: 'none', activeRadius: '10px', activeBg: 'rgb(51, 45, 39)', marker: 'none' });
  await assertReadable('Claude dark workspace');
  await setUiStyle('codex');
  assert.deepEqual(await evaluate(`[document.documentElement.dataset.uiStyle, document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor]`), ['codex', 'dark', 'rgb(0, 0, 0)']);
  await assertReadable('Codex dark workspace');
  await setComposer('/');
  await until(() => evaluate(`!document.getElementById('slash-menu').hidden`));
  await assertReadable('Codex dark slash menu');
  await evaluate(`(()=>{const e=document.getElementById('message-input');e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await setUiStyle('claude');
  await cdp('Page.reload');
  await until(() => evaluate(`document.getElementById('connection-text')?.textContent==='已连接' && document.documentElement.dataset.theme === 'dark' && document.getElementById('ui-style-select')?.value === 'claude'`));
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:ui-style')`), 'claude');
  await assertReadable('Claude dark after reload');
  await evaluate(`document.getElementById('theme-toggle').click()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'light' && localStorage.getItem('codex-pocket:theme') === 'light'`));
  assert.equal(await evaluate(`document.documentElement.dataset.uiStyle`), 'claude');
  await assertReadable('Claude light restored');
  await setUiStyle('codex');
  await assertReadable('Codex light restored');
  console.log(JSON.stringify({ phase: 'appearance-matrix', mobile, styles: ['codex', 'claude'], schemes: ['light', 'dark'], persisted: true, contrastClean: true }));

  // ChatGPT web history bridge regression (isolated bridge, never touches Codex backend for chat turns).
  const codexTurnStartBeforeChat = backend.calls.filter((c) => c.method === 'turn/start').length;
  for (let index = 0; index < 543; index++) {
    const id = `cg-sidebar-${index}`;
    chatGptBridge.threads.set(id, {
      meta: { id, title: index === 43 ? '这是一个非常长的聊天侧栏标题用来验证两行显示不会被隐藏按钮挤成短短的省略号' : `侧栏历史 ${index}`, kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: 1500 - index, gizmoId: index < 43 ? 'g-p-codes' : null },
      turns: [],
    });
  }
  await evaluate(`document.getElementById('codex-view-mode').click(); document.getElementById('chat-view-mode').click()`);
  await until(() => evaluate(`document.querySelectorAll('.chat-project-section').length === 2`));
  assert.equal(await evaluate(`document.getElementById('thread-count').textContent`), '545');
  assert.equal(await evaluate(`document.querySelectorAll('#thread-list .thread-row').length`), 30);
  const longTitle = await evaluate(`(() => { const row = document.querySelector('#thread-list .thread-row'); const name = row.querySelector('.thread-name'); const style = getComputedStyle(name); return { text: name.textContent, height: Math.round(name.getBoundingClientRect().height), lineClamp: style.webkitLineClamp || style.lineClamp, title: name.title }; })()`);
  assert.match(longTitle.text, /^这是一个非常长的聊天侧栏标题/);
  assert.ok(longTitle.height >= 28, `chat sidebar title should use two lines, got ${longTitle.height}px`);
  assert.equal(longTitle.lineClamp, '2');
  assert.equal(longTitle.title, longTitle.text);
  await evaluate(`document.querySelector('#thread-list .thread-row .chat-thread-more').click()`);
  await until(() => evaluate(`!!document.querySelector('#thread-list .chat-thread-actions:popover-open')`));
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#thread-list .chat-thread-actions:popover-open button')).map(b=>b.textContent)`), ['改名', '归档']);
  const popoverRect = await evaluate(`(() => { const r = document.querySelector('#thread-list .chat-thread-actions:popover-open').getBoundingClientRect(); return { width: r.width, left: r.left, top: r.top }; })()`);
  assert.ok(popoverRect.width > 0 && popoverRect.left >= 0 && popoverRect.top >= 0, 'chat action popover must be visible within the viewport');
  await evaluate(`document.getElementById('thread-list').scrollTop = 10`);
  await until(() => evaluate(`!document.querySelector('#thread-list .chat-thread-actions:popover-open')`));
  await evaluate(`document.getElementById('thread-list').scrollTop = 0`);
  await evaluate(`document.querySelector('#thread-list .thread-row .chat-thread-more').click()`);
  await until(() => evaluate(`!!document.querySelector('#thread-list .chat-thread-actions:popover-open')`));
  await evaluate(`document.querySelector('#thread-list .chat-thread-actions:popover-open .thread-rename').click()`);
  await until(() => evaluate(`!!document.querySelector('#thread-list .thread-rename-input')`));
  await evaluate(`(() => { const input = document.querySelector('#thread-list .thread-rename-input'); input.value = '侧栏历史 0 · 已改名'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await until(() => chatGptBridge.calls.some((c) => Array.isArray(c) && c[0] === 'rename' && c[1] === 'cg-sidebar-43' && c[2] === '侧栏历史 0 · 已改名'));
  console.log(JSON.stringify({ phase: 'chat-sidebar-title-actions', mobile, twoLineTitle: true, popover: true, renameViaMenu: true }));
  const listsBeforeScroll = chatGptBridge.calls.filter(call => call === 'listThreads').length;
  if (mobile && await evaluate(`document.getElementById('menu-toggle').getAttribute('aria-expanded') !== 'true'`)) {
    await click('#menu-toggle');
  }
  await evaluate(`(() => { const list = document.getElementById('thread-list'); list.scrollTop = list.scrollHeight; })()`);
  await until(() => evaluate(`document.querySelectorAll('#thread-list .thread-row').length === 60`));
  assert.equal(chatGptBridge.calls.filter(call => call === 'listThreads').length, listsBeforeScroll);
  await evaluate(`(() => { const search = document.getElementById('thread-search'); search.value = '侧栏历史 542'; search.dispatchEvent(new Event('input')); })()`);
  assert.equal(await evaluate(`document.querySelector('#thread-list .thread-name')?.textContent`), '侧栏历史 542');
  assert.equal(await evaluate(`document.getElementById('thread-count').textContent`), '1');
  await evaluate(`(() => { const search = document.getElementById('thread-search'); search.value = ''; search.dispatchEvent(new Event('input')); })()`);
  assert.equal(await evaluate(`document.querySelectorAll('#thread-list .thread-row').length`), 60);
  console.log(JSON.stringify({ phase: 'chat-sidebar-batches', mobile, total: 545, initialRows: 30, afterScroll: 60, fullTitleSearch: true, extraListRequests: 0 }));
  assert.equal(await evaluate(`document.querySelectorAll('.chat-project-icon').length`), 0);
  assert.equal(await evaluate(`document.getElementById('history-filter').value`), 'chat-all');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.chat-project-name')).map(e=>e.textContent)`), ['自我提问', 'Codes']);
  // Projects start collapsed like the official sidebar, so every group name stays visible.
  assert.equal(await evaluate(`document.querySelectorAll('.chat-project-body').length`), 0);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.chat-project-toggle')).every(e=>e.getAttribute('aria-expanded') === 'false')`), true);
  await evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle').click()`);
  await until(() => evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle').getAttribute('aria-expanded') === 'true' && document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-body')?.textContent.includes('ChatGPT历史甲')`));
  await evaluate(`document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-toggle').click()`);
  await until(() => evaluate(`document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-body')?.textContent.includes('超长会话')`));
  assert.equal(await evaluate(`document.querySelectorAll('[data-chat-project-id="g-p-codes"] .thread-row').length`), 30);
  await evaluate(`document.querySelector('[data-chat-project-id="g-p-codes"] .chat-threads-more').click()`);
  assert.equal(await evaluate(`document.querySelectorAll('[data-chat-project-id="g-p-codes"] .thread-row').length`), 44);
  assert.equal(await evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-body').textContent.includes('ChatGPT历史甲')`), true);
  assert.equal(await evaluate(`document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-body').textContent.includes('超长会话')`), true);
  assert.equal(await evaluate(`document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-body').textContent.includes('已归档的 ChatGPT 对话')`), false);
  // Project groups are collapsible without removing their conversations from their project.
  await evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle').click()`);
  await until(() => evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle').getAttribute('aria-expanded') === 'false' && !document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-body')`));
  await evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle').click()`);
  await until(() => evaluate(`document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-body')?.textContent.includes('ChatGPT历史甲')`));
  // Search matches project names as well as conversation titles.
  await evaluate(`(()=>{const s=document.getElementById('thread-search');s.value='Codes';s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(() => evaluate(`document.querySelectorAll('.chat-project-section').length === 1 && document.querySelector('.chat-project-name')?.textContent === 'Codes' && document.querySelector('.chat-project-body')?.textContent.includes('超长会话')`));
  await evaluate(`(()=>{const s=document.getElementById('thread-search');s.value='';s.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(() => evaluate(`document.querySelectorAll('.chat-project-section').length === 2`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('ChatGPT历史甲')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='ChatGPT历史甲' && document.getElementById('messages').textContent.includes('这是来自 ChatGPT 网页的真实回答。')`));
  assert.equal(await evaluate(`document.querySelectorAll('#message-list .code-block').length`), 0);
  assert.equal(await evaluate(`document.querySelector('#message-list [data-cg-sandbox]')?.dataset.cgSandbox`), '/mnt/data/2612290931_v1_A_request.md');
  assert.match(await evaluate(`document.querySelector('#message-list [data-cg-sandbox]')?.getAttribute('aria-label')`), /^打开 2612290931_v1_A_request\.md$/);
  await evaluate(`document.querySelector('#message-list [data-cg-sandbox]').click()`);
  await until(() => evaluate(`document.getElementById('files-dialog').open && document.getElementById('files-preview-content').textContent.includes('第一项')`), { timeout: 15000 });
  assert.equal(await evaluate(`document.getElementById('files-preview-name').textContent`), '2612290931_v1_A_request.md');
  assert.match(await evaluate(`document.getElementById('files-preview-actions').textContent`), /下载/);
  assert.equal(await evaluate(`!!document.querySelector('#files-preview-content .files-preview-frontmatter')`), true);
  assert.equal(await evaluate(`document.querySelector('#files-preview-content .files-preview-frontmatter').textContent.includes('project: Heart-VLM')`), true);
  assert.equal(await evaluate(`document.querySelector('#files-preview-content .files-preview-markdown-body h1')?.textContent`), '任务清单');
  assert.equal(await evaluate(`document.body.classList.contains('files-side-open')`), !mobile);
  assert.ok(chatGptBridge.calls.some((c) => Array.isArray(c) && c[0] === 'resolveSandboxFile' && c[1] === 'cg-1' && c[2] === 'a1'));
  await evaluate(`document.getElementById('close-files').click()`);
  await until(() => evaluate(`!document.getElementById('files-dialog').open`));
  console.log(JSON.stringify({ phase: 'chatgpt-sandbox-attachment', mobile, renderedAsFileLink: true, rightPanelPreview: true }));
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), 'cg-1');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:selected-thread')`), 'cg-1');
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:view-kind')`), 'chat');
  await evaluate(`sessionStorage.removeItem('codex-pocket:view-kind'); localStorage.removeItem('codex-pocket:view-kind')`);
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.getElementById('connection-text')?.textContent==='已连接' && document.getElementById('chat-view-mode')?.getAttribute('aria-pressed')==='true' && document.getElementById('thread-title')?.textContent==='ChatGPT历史甲'`), { timeout: 30000 });
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:view-kind')`), 'chat');
  console.log(JSON.stringify({ phase: 'chat-selection-migration', mobile, restoredMode: 'chat', restoredThread: true }));
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.getElementById('connection-text')?.textContent==='已连接' && document.getElementById('chat-view-mode')?.getAttribute('aria-pressed')==='true' && document.getElementById('thread-title')?.textContent==='ChatGPT历史甲' && document.getElementById('messages')?.textContent.includes('这是来自 ChatGPT 网页的真实回答。')`), { timeout: 30000 });
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), 'cg-1');
  console.log(JSON.stringify({ phase: 'chat-mode-hard-refresh-restore', mobile, restoredMode: 'chat', restoredThread: true }));
  assert.equal(await evaluate(`document.getElementById('model-select').value`), 'auto');
  assert.equal(await evaluate(`Array.from(document.getElementById('model-select').options).some(o=>o.value==='new-model')`), false);
  assert.match(await evaluate(`document.getElementById('thread-subtitle').textContent`), /ChatGPT 网页版/);
  assert.equal(await evaluate(`document.getElementById('chatgpt-model-picker').hidden`), false);
  assert.equal(await evaluate(`document.getElementById('native-model-control').hidden`), true);
  assert.equal(await evaluate(`document.getElementById('chatgpt-model-label').textContent`), '即时');
  assert.equal(await evaluate(`document.getElementById('message-input').placeholder`), '询问 ChatGPT');
  assert.equal(await evaluate(`document.querySelector('.composer-footnote')===null`), true);
  assert.equal(await evaluate(`document.getElementById('chatgpt-plus-button').getBoundingClientRect().width > 0`), true);
  assert.equal(await evaluate(`document.getElementById('chatgpt-mic-button').getBoundingClientRect().width > 0`), true);
  assert.equal(await evaluate(`document.getElementById('send-button').classList.contains('voice-ready')`), true);
  // Single-line official composer: plus, input, model pill, mic and blue circle vertically aligned
  const rowCenters = await evaluate(`['chatgpt-plus-button','message-input','chatgpt-model-button','chatgpt-mic-button','send-button'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.top + r.height / 2); })`);
  assert.ok(Math.max(...rowCenters) - Math.min(...rowCenters) <= 10, `composer row must be single-line, centers=${JSON.stringify(rowCenters)}`);
  const composerOrder = await evaluate(`['chatgpt-plus-button','message-input','chatgpt-model-button','chatgpt-mic-button','send-button'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().left))`);
  assert.ok(composerOrder.every((x, i) => i === 0 || x > composerOrder[i - 1]), `composer controls must read +, input, model, mic, send left-to-right; got ${JSON.stringify(composerOrder)}`);
  // Popover opens on the power slider card (simple view) and the pill reads 选择模型 while open
  await click('#chatgpt-model-button');
  await until(() => evaluate(`!document.getElementById('chatgpt-model-menu').hidden`));
  assert.equal(await evaluate(`document.getElementById('chatgpt-model-label').textContent`), '选择模型');
  assert.equal(await evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-power-header .chatgpt-power-header-model').textContent`), '6.2 Sol');
  assert.equal(await evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-power-header .chatgpt-power-header-power').textContent`), '即时');
  assert.equal(await evaluate(`document.querySelectorAll('#chatgpt-model-menu .chatgpt-power-slider .chatgpt-power-dot').length`), 5);
  await evaluate(`(() => { const s = document.querySelector('#chatgpt-model-menu .chatgpt-power-slider'); s.focus(); s.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); })()`);
  await until(() => evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-power-slider').getAttribute('aria-valuenow') === '1' && document.querySelector('#chatgpt-model-menu .chatgpt-power-header-power').textContent === '标准'`));
  await evaluate(`(() => { const s = document.querySelector('#chatgpt-model-menu .chatgpt-power-slider'); s.focus(); s.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); })()`);
  await until(() => evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-power-slider').getAttribute('aria-valuenow') === '0'`));
  // Click header to open the model list
  await evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-power-header').click()`);
  await until(() => evaluate(`document.querySelectorAll('#chatgpt-model-menu .chatgpt-model-list-body .chatgpt-model-option-label').length >= 5`));
  assert.equal(await evaluate(`document.getElementById('chatgpt-model-label').textContent`), '即时');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#chatgpt-model-menu .chatgpt-model-list-body .chatgpt-model-option-label')).map(e=>e.textContent)`), ['默认', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna']);
  // Older models flyout opens on hover and lists legacy models
  await evaluate(`document.querySelector('#chatgpt-model-menu .chatgpt-older-wrap').dispatchEvent(new PointerEvent('pointerenter'))`);
  await until(() => evaluate(`!document.querySelector('#chatgpt-model-menu .chatgpt-older-flyout').hidden`));
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('#chatgpt-model-menu .chatgpt-older-flyout .chatgpt-model-option-label')).map(e=>e.textContent)`), ['GPT-6.2 Astra', 'GPT-6.2 Sol Work', 'GPT-6.1 Sol', 'GPT-6 Astra', 'GPT-6 Sol', 'GPT-6', 'GPT-5.6 Luna']);
  await evaluate(`Array.from(document.querySelectorAll('#chatgpt-model-menu .chatgpt-model-option')).find(e=>e.dataset.modelValue==='gpt-6.3-astra').click()`);
  await until(() => evaluate(`document.getElementById('model-select').value === 'gpt-6.3-astra' && document.getElementById('chatgpt-model-label').textContent === '6.3 Astra 轻量' && document.getElementById('chatgpt-model-menu').hidden`));
  // Re-open then Escape: closing must restore the real pill label instead of leaving '选择模型'
  await click('#chatgpt-model-button');
  await until(() => evaluate(`!document.getElementById('chatgpt-model-menu').hidden && document.getElementById('chatgpt-model-label').textContent === '选择模型'`));
  await pressKey('Escape');
  await until(() => evaluate(`document.getElementById('chatgpt-model-menu').hidden && document.getElementById('chatgpt-model-label').textContent === '6.3 Astra 轻量'`));
  await assertReadable('chatgpt conversation light');
  // Send a message with the selected model and observe streaming.
  await setComposer('从 Pocket 发给 ChatGPT 的消息');
  await click('#send-button');
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('流式第一句')`));
  assert.equal(await evaluate(`document.getElementById('messages').textContent.includes('从 Pocket 发给 ChatGPT 的消息')`), true);
  const chatSendCall = chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').slice(-1)[0][1];
  assert.equal(chatSendCall.model, 'gpt-6.3-astra');
  assert.equal(chatSendCall.powerIndex, 0);
  assert.equal(await evaluate(`Boolean(document.getElementById('stop-button').hidden)`), false);
  await assertReadable('chatgpt streaming dark ready');
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('流式第一句 完整回答') && document.getElementById('stop-button').hidden`), { timeout: 10000 }).catch(() => {});
  for (let i = 0; i < 50 && !(await evaluate(`document.getElementById('stop-button').hidden && document.getElementById('messages').textContent.includes('流式第一句 完整回答')`)); i++) await pause(100);
  assert.equal(await evaluate(`document.getElementById('stop-button').hidden`), true);
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.message:not(.user) .chat-message-actions')).map(bar => bar.querySelectorAll('.chat-action-btn').length)`), [6, 6]);
  assert.equal(await evaluate(`document.querySelector('.chat-more-menu') !== null`), true);
  assert.equal(backend.calls.filter((c) => c.method === 'turn/start').length, codexTurnStartBeforeChat);

  // Stop path on an active ChatGPT reply
  chatGptBridge.running.set('cg-1', { id: 'cg-manual-turn', status: 'inProgress', items: [{ id: 'u-man', type: 'userMessage', content: [{ type: 'text', text: '长问题' }] }] });
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('ChatGPT历史甲')).click()`);
  await until(() => evaluate(`!document.getElementById('stop-button').hidden`));
  await click('#stop-button');
  await until(() => chatGptBridge.calls.some((c) => Array.isArray(c) && c[0] === 'stop' && c[1] === 'cg-1'));

  // Brand-new chat draft -> first send creates real conversation id, streams under it, completes without stuck 'sending'.
  await evaluate(`document.getElementById('new-thread').click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent === 'ChatGPT' && !document.getElementById('welcome').hidden`));
  await setComposer('草稿首条消息测试');
  const startsBeforeDraft = chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length;
  await click('#send-button');
  await until(() => chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length > startsBeforeDraft, { timeout: 8000 });
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('流式第一句 完整回答') && document.getElementById('stop-button').hidden`), { timeout: 12000 });
  // After chat/thread/refreshed arrives, turn becomes canonical (no duplicate optimistic items stuck in 'sending').
  await until(() => evaluate(`Array.from(document.querySelectorAll('#messages, #message-list')).some(el => el.textContent.includes('流式第一句 完整回答')) && document.getElementById('model-select').value !== 'new-model'`));
  assert.equal(await evaluate(`document.getElementById('stop-button').hidden`), true);
  assert.equal(backend.calls.filter((c) => c.method === 'turn/start').length, codexTurnStartBeforeChat);
  // Strengthen: after draft completion, no optimistic 'sending' badge remains, and canonical title arrives.
  await until(() => evaluate(`!document.getElementById('messages').textContent.includes('发送中')`), { timeout: 5000 });
  const draftHandoffState = await evaluate(`({ title: document.getElementById('thread-title').textContent, hasSending: document.getElementById('messages').textContent.includes('发送中'), hasReply: document.getElementById('messages').textContent.includes('流式第一句 完整回答') })`);
  assert.equal(draftHandoffState.hasSending, false);
  assert.equal(draftHandoffState.hasReply, true);
  const draftCounts = await evaluate(`(() => { const msgs = [...document.querySelectorAll('#message-list .message')]; return { user: msgs.filter(m => m.textContent.includes('草稿首条消息测试')).length, reply: msgs.filter(m => m.textContent.includes('流式第一句 完整回答')).length }; })()`);
  assert.deepEqual(draftCounts, { user: 1, reply: 1 }, 'canonical ChatGPT turn must replace the temporary turn instead of duplicating it');

  // ChatGPT follow-up while an answer is running: visible queue, survives refresh, auto-sends after completion.
  chatGptBridge.holdNext = true;
  const startsBeforeQueue = chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length;
  await setComposer('先发一条需要等待的回答');
  await click('#send-button');
  await until(() => chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length > startsBeforeQueue, { timeout: 8000 });
  await until(() => evaluate(`!document.getElementById('stop-button').hidden && document.getElementById('message-input').placeholder.includes('回答结束后自动发送')`));
  await setComposer('排队追问：回答完成后再发');
  assert.equal(await evaluate(`document.getElementById('send-button').disabled`), false);
  assert.equal(await evaluate(`document.getElementById('send-button').classList.contains('queue-ready')`), true);
  await click('#send-button');
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('排队追问：回答完成后再发') && document.querySelector('.pending-message .message-label')?.textContent.includes('已排队，当前回答结束后发送')`));
  const startsWhileHeld = chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length;
  assert.equal(startsWhileHeld, startsBeforeQueue + 1, 'queued follow-up must wait for the active answer');
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.getElementById('messages')?.textContent.includes('排队追问：回答完成后再发') && document.querySelector('.pending-message .message-label')?.textContent.includes('已排队，当前回答结束后发送') && document.getElementById('stop-button') && !document.getElementById('stop-button').hidden`), { timeout: 10000 });
  await chatGptBridge.finishHeld('首答完成');
  await until(() => chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').length > startsWhileHeld, { timeout: 8000 });
  const autoQueuedCall = chatGptBridge.calls.filter((c) => Array.isArray(c) && c[0] === 'startTurn').at(-1)[1];
  assert.match(autoQueuedCall.text, /排队追问：回答完成后再发/);
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('流式第一句 完整回答') && document.getElementById('stop-button').hidden`), { timeout: 12000 });
  await until(() => evaluate(`!document.querySelector('.pending-message')`), { timeout: 5000 });
  console.log(JSON.stringify({ phase: 'chatgpt-active-queue', mobile, queued: true, refreshRestored: true, autoSent: true }));

  // Return to codex view is still clean; also test failure toast restores input in chat view without stuck activeTurnId.
  await evaluate(`document.getElementById('chat-view-mode').click()`);
  await evaluate(`(() => { const button = document.querySelector('[data-chat-project-id="g-p-self"] .chat-project-toggle'); if (button?.getAttribute('aria-expanded') === 'false') button.click(); })()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e => e.textContent.includes('ChatGPT历史甲'))`));
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('ChatGPT历史甲')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent==='ChatGPT历史甲'`));

  // Filter archived, unarchive via archive button
  await evaluate(`(()=>{const f=document.getElementById('history-filter');f.value='archived';f.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e=>e.textContent.includes('已归档的 ChatGPT 对话'))`));
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e=>e.textContent.includes('ChatGPT历史甲'))`), false);
  await evaluate(`(() => { const row = Array.from(document.querySelectorAll('.thread-row')).find(r => r.textContent.includes('已归档的 ChatGPT 对话')); row.querySelector('.chat-thread-more').click(); })()`);
  await until(() => evaluate(`!!document.querySelector('.chat-thread-actions:popover-open .thread-archive')`));
  await evaluate(`document.querySelector('.chat-thread-actions:popover-open .thread-archive').click()`);
  await until(() => chatGptBridge.calls.some((c) => Array.isArray(c) && c[0] === 'archive' && c[1] === 'cg-2' && c[2] === false));

  // Switch back to Codex restores Codex list and filters cleanly
  await evaluate(`document.getElementById('codex-view-mode').click()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e=>e.textContent.includes('交互验证'))`));
  assert.equal(await evaluate(`document.getElementById('history-filter').value`), 'all');
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e=>e.textContent.includes('ChatGPT'))`), false);
  assert.deepEqual(errors, [], 'ChatGPT chat view must not throw client errors');
  console.log(JSON.stringify({ phase: 'chatgpt-web-bridge', mobile, historyListed: true, streamed: true, stopped: true, archivedFiltered: true, codexIsolated: true }));

  // Long ChatGPT history: one turn first, then auto-load 5 older turns when scrolling up.
  await evaluate(`document.getElementById('chat-view-mode').click()`);
  await until(() => evaluate(`document.querySelectorAll('.chat-project-section').length === 2`));
  await evaluate(`(() => { const button = document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-toggle'); if (button?.getAttribute('aria-expanded') === 'false') button.click(); })()`);
  await until(() => evaluate(`document.getElementById('history-filter').value === 'chat-all' && Array.from(document.querySelectorAll('.thread-button')).some(e => e.textContent.includes('超长会话'))`));
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`localStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), null);
  await cdp('Page.reload', { ignoreCache: true });
  await until(() => evaluate(`document.getElementById('connection-text')?.textContent==='已连接' && document.getElementById('chat-view-mode')?.getAttribute('aria-pressed')==='true' && document.getElementById('history-filter')?.value === 'chat-all' && document.querySelectorAll('.chat-project-section').length === 2`), { timeout: 30000 });
  await evaluate(`(() => { const button = document.querySelector('[data-chat-project-id="g-p-codes"] .chat-project-toggle'); if (button?.getAttribute('aria-expanded') === 'false') button.click(); })()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e => e.textContent.includes('超长会话'))`));
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:view-kind')`), 'chat');
  assert.equal(await evaluate(`sessionStorage.getItem('codex-pocket:selected-thread')`), null);
  console.log(JSON.stringify({ phase: 'chat-mode-empty-hard-refresh-restore', mobile, restoredMode: 'chat' }));
  chatGptBridge.getThreadDelay = 500;
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e => e.textContent.includes('超长会话')).click()`);
  await until(() => evaluate(`document.getElementById('welcome-title').textContent === '正在读取会话…' && document.getElementById('welcome').classList.contains('loading')`));
  await until(() => evaluate(`document.getElementById('thread-title').textContent === '超长会话' && document.getElementById('messages').textContent.includes('长对话第 44 轮回答')`), { timeout: 10000 });
  chatGptBridge.getThreadDelay = 0;
  assert.equal(await evaluate(`document.getElementById('welcome').classList.contains('loading')`), false);
  assert.equal(await evaluate(`document.getElementById('load-older').hidden`), false);
  assert.match(await evaluate(`document.getElementById('load-older').textContent`), /还有 44 轮/);
  const renderedMessages = () => evaluate(`document.querySelectorAll('#message-list .message').length`);
  assert.equal(await renderedMessages(), 2);
  assert.equal(await evaluate(`document.getElementById('messages').textContent.includes('长对话第 39 轮回答')`), false);
  assert.equal(await evaluate(`document.querySelectorAll('.cg-writing-artifact').length`), 1);
  assert.equal(await evaluate(`document.querySelectorAll('.cg-writing-card').length`), 1);
  assert.equal(await evaluate(`document.getElementById('messages').textContent.includes('MemoryCite') || document.getElementById('messages').textContent.includes('<WritingBlock')`), false);
  assert.match(await evaluate(`document.querySelector('.cg-writing-card').textContent`), /折叠写作卡片/);
  await assertReadable('ChatGPT official layout light');
  await evaluate(`document.getElementById('theme-toggle').click()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'dark'`));
  await assertReadable('ChatGPT official layout dark');
  await evaluate(`document.getElementById('theme-toggle').click()`);
  await until(() => evaluate(`document.documentElement.dataset.theme === 'light'`));

  // WritingBlock opens as a right-side artifact panel on desktop (bottom sheet on mobile).
  await click('.cg-writing-card');
  await until(() => evaluate(`document.getElementById('files-dialog').open && document.getElementById('files-preview-content').textContent.includes('卡片正文')`));
  assert.equal(await evaluate(`document.getElementById('files-preview-name').textContent`), '折叠写作卡片');
  if (mobile) {
    assert.equal(await evaluate(`document.body.classList.contains('files-side-open')`), false);
  } else {
    const artifactPanel = await evaluate(`(()=>{const d=document.getElementById('files-dialog').getBoundingClientRect();const app=document.getElementById('app-view').getBoundingClientRect();return{docked:document.body.classList.contains('files-side-open'),rightAligned:d.right>=innerWidth-1,appEndsBeforePanel:app.right<=d.left+1};})()`);
    assert.deepEqual(artifactPanel, { docked: true, rightAligned: true, appEndsBeforePanel: true });
  }
  await click('#close-files');
  await until(() => evaluate(`!document.getElementById('files-dialog').open && !document.body.classList.contains('files-side-open')`));

  await evaluate(`(()=>{const v=document.getElementById('messages');v.scrollTop=0;v.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true}));v.dispatchEvent(new Event('scroll'));})()`);
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('长对话第 39 轮回答') && !document.getElementById('load-older').disabled`));
  assert.equal(await renderedMessages(), 12);
  assert.match(await evaluate(`document.getElementById('load-older').textContent`), /还有 39 轮/);
  for (let page = 0; page < 12 && !(await evaluate(`document.getElementById('load-older').hidden`)); page++) {
    const before = await renderedMessages();
    await evaluate(`document.getElementById('load-older').click()`);
    await until(() => evaluate(`document.querySelectorAll('#message-list .message').length > ${before} && !document.getElementById('load-older').disabled`));
  }
  await until(() => evaluate(`document.getElementById('messages').textContent.includes('长对话第 0 轮回答') && document.getElementById('load-older').hidden`));
  assert.equal(await renderedMessages(), 90);
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('messages')).contain`), 'strict');
  assert.equal(await evaluate(`getComputedStyle(document.getElementById('message-input')).fieldSizing`), 'content');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('#message-list .message')).contentVisibility`), 'auto');
  assert.notEqual(await evaluate(`getComputedStyle(Array.from(document.querySelectorAll('#message-list .message')).at(-1)).contentVisibility`), 'auto');
  await evaluate(`document.getElementById('codex-view-mode').click()`);
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e => e.textContent.includes('交互验证'))`));
  console.log(JSON.stringify({ phase: 'chatgpt-long-history', mobile, loadingState: true, initialMessages: 2, autoScrollLoad: true, pages: 10, messages: 90, richBlock: true, artifactPanel: true }));

  // Codex native session sections: grouping, move, collapse, rename, reorder, delete and contrast across themes.
  await until(() => evaluate(`!document.getElementById('new-section-button').hidden`));
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.thread-section')).some(s=>s.dataset.sectionId==='sec-existing' && s.textContent.includes('C-本机优化'))`), true);
  await assertReadable('existing sections light');
  if (mobile && !(await evaluate(`document.body.classList.contains('sidebar-open')`))) {
    await click('#menu-toggle');
    await pause(350);
  }
  await click('#new-section-button');
  await until(() => evaluate(`document.getElementById('section-dialog').open`));
  await evaluate(`(()=>{const input=document.getElementById('section-name');input.value='B-API管理';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await assertReadable('create section dialog');
  await click('#section-save');
  await until(() => evaluate(`!document.getElementById('section-dialog').open && Array.from(document.querySelectorAll('.thread-section')).some(s=>s.textContent.includes('B-API管理'))`));

  const targetRow = `Array.from(document.querySelectorAll('.thread-row')).find(r=>r.textContent.includes('第二个会话'))`;
  await until(() => evaluate(`Boolean((${targetRow})?.querySelector('.thread-action.thread-section-move'))`));
  await evaluate(`(${targetRow}).querySelector('.thread-action.thread-section-move').click()`);
  await until(() => evaluate(`document.getElementById('section-picker-dialog').open`));
  await evaluate(`(()=>{const radio=Array.from(document.querySelectorAll('#section-picker-list input[name="section-target"]')).find(i=>i.nextElementSibling?.textContent==='B-API管理');radio.checked=true;radio.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await assertReadable('section picker dialog');
  await click('#section-picker-save');
  await until(() => evaluate(`(()=>{const sec=Array.from(document.querySelectorAll('.thread-section')).find(s=>s.textContent.includes('B-API管理'));return Boolean(sec?.querySelector('.thread-button')?.textContent.includes('第二个会话'));})()`));
  const movedBackend = backend.calls.findLast(call => call.method === 'thread/section/move' && call.params.threadId === 'second-thread');
  assert.ok(movedBackend && movedBackend.params.sectionId === backend.sections.find(s => s.name === 'B-API管理').id);

  // Moving a thread into a section inside "未分区" moves it out of 未分区.
  assert.equal(await evaluate(`(()=>{const un=Array.from(document.querySelectorAll('.thread-section')).find(s=>s.dataset.sectionId==='__unsectioned__');return !un || !un.textContent.includes('第二个会话');})()`), true);

  // Collapse and expand the section via its header.
  const targetSection = `Array.from(document.querySelectorAll('.thread-section')).find(s=>s.textContent.includes('B-API管理'))`;
  await evaluate(`(${targetSection}).querySelector('.thread-section-toggle').click()`);
  await until(() => evaluate(`(()=>{const s=${targetSection};return s.querySelector('.thread-section-toggle').getAttribute('aria-expanded')==='false' && !s.querySelector('.thread-section-body');})()`));
  await evaluate(`(${targetSection}).querySelector('.thread-section-toggle').click()`);
  await until(() => evaluate(`(${targetSection}).querySelector('.thread-section-toggle').getAttribute('aria-expanded')==='true'`));

  // Open the section more menu for contrast, rename via dialog, then reorder.
  await evaluate(`(${targetSection}).querySelector('.section-more').click()`);
  await until(() => evaluate(`Boolean((${targetSection}).querySelector('.section-menu'))`));
  await assertReadable('section menu light');
  await click('#theme-toggle');
  await until(() => evaluate(`document.documentElement.dataset.theme === 'dark'`));
  await assertReadable('section menu dark');
  await evaluate(`(${targetSection}).querySelector('.section-menu-rename').click()`);
  await until(() => evaluate(`document.getElementById('section-dialog').open`));
  await evaluate(`(()=>{const input=document.getElementById('section-name');input.value='B-API管理（重命名）';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await assertReadable('rename section dark dialog');
  await click('#section-save');
  await until(() => evaluate(`!document.getElementById('section-dialog').open && Array.from(document.querySelectorAll('.thread-section')).some(s=>s.textContent.includes('B-API管理（重命名）'))`));
  await click('#theme-toggle');
  await until(() => evaluate(`document.documentElement.dataset.theme === 'light'`));

  // Picker "new section" flow creates a section and immediately moves the selected thread into it.
  await evaluate(`(${targetRow}).querySelector('.thread-action.thread-section-move').click()`);
  await until(() => evaluate(`document.getElementById('section-picker-dialog').open`));
  await click('#section-picker-create');
  await until(() => evaluate(`!document.getElementById('section-picker-dialog').open && document.getElementById('section-dialog').open`));
  await evaluate(`(()=>{document.getElementById('section-name').value='新建即移入分区';})()`);
  await click('#section-save');
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-section')).some(s=>s.textContent.includes('新建即移入分区') && s.querySelector('.thread-button')?.textContent.includes('第二个会话'))`));

  // Delete both temporary sections and confirm thread returns to unsectioned list.
  await evaluate(`window.confirm = () => true`);
  for (const name of ['B-API管理（重命名）', '新建即移入分区']) {
    const secExpr = `Array.from(document.querySelectorAll('.thread-section')).find(s=>s.textContent.includes(${JSON.stringify(name)}))`;
    await evaluate(`(${secExpr}).querySelector('.section-more').click()`);
    await until(() => evaluate(`Boolean((${secExpr}).querySelector('.section-menu-delete'))`));
    await evaluate(`(${secExpr}).querySelector('.section-menu-delete').click()`);
    await until(() => evaluate(`!Array.from(document.querySelectorAll('.thread-section')).some(s=>s.textContent.includes(${JSON.stringify(name)}))`));
  }
  await until(() => evaluate(`Array.from(document.querySelectorAll('.thread-button')).some(e=>e.textContent.includes('第二个会话'))`));
  await assertReadable('sections after cleanup');
  assert.deepEqual(errors, [], 'Session sections must not throw client errors');
  console.log(JSON.stringify({ phase: 'codex-session-sections', mobile, created: true, moved: true, collapsed: true, renamed: true, deleted: true, contrastClean: true }));

  // Desktop Codex localImage messages render as real thumbnails, with the generated file header hidden.
  await evaluate(`Array.from(document.querySelectorAll('.thread-button')).find(e=>e.textContent.includes('交互验证')).click()`);
  await until(() => evaluate(`document.getElementById('thread-title').textContent.includes('交互验证')`));
  const imageTurn = {
    id: 'image-turn',
    status: 'completed',
    items: [{
      id: 'image-user-message',
      type: 'userMessage',
      content: [
        { type: 'text', text: '# Files mentioned by the user:\n\n## codex-clipboard-test.png: C:/tmp/test.png\nImage attachment: true\n\n## My request:\n请看这张图' },
        { type: 'localImage', path: userImagePath },
      ],
    }],
  };
  backend.thread.turns.push(imageTurn);
  backend.emit('notification', { method: 'turn/started', params: { threadId: backend.thread.id, turn: imageTurn } });
  await until(() => evaluate(`Boolean(document.querySelector('#message-list .user-message-image'))`));
  const imageMessage = `Array.from(document.querySelectorAll('#message-list .message.user')).find(m=>m.querySelector('.user-message-image'))`;
  assert.equal(await evaluate(`(${imageMessage})?.querySelector('.user-message-text')?.textContent`), '请看这张图');
  assert.equal(await evaluate(`(${imageMessage})?.textContent.includes('# Files mentioned by the user:')`), false);
  await evaluate(`document.querySelector('#message-list .user-message-image').scrollIntoView({ block: 'center' })`);
  await until(() => evaluate(`document.querySelector('#message-list .user-message-image')?.naturalWidth > 0`));
  assert.match(await evaluate(`document.querySelector('#message-list .user-message-image').getAttribute('src')`), /\/api\/thread-image\?/);
  console.log(JSON.stringify({ phase: 'desktop-user-images', mobile, rendered: true, headerHidden: true }));
  console.log(JSON.stringify({ phase: 'submitted', mobile, errors: errors.map(e => e.text) }));
  assert.equal(errors.length, 0);
  }
  await cdp('Browser.close');
} finally {
  socket?.terminate();
  if (edge && edge.exitCode === null) { edge.kill(); await Promise.race([once(edge, 'exit'), pause(2000)]); }
  await gateway.close();
  if (path.dirname(path.resolve(scratch)) !== path.resolve(tmpdir()) || !path.basename(scratch).startsWith('pocket-browser-check-')) throw new Error('Unexpected cleanup path');
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
}
