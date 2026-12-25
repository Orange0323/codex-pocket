import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatGptBridge, parseConversationSse, slugFromModelLabel } from '../lib/chatgpt-bridge.mjs';

function sseLines(lines) {
  return lines.map((obj) => 'data: ' + JSON.stringify(obj) + '\n\n').join('');
}

function makeMockBridge({ convId = 'conv-real-0001-aaaa-bbbb-cccccccccccc', sseChunks = [], status = 200, urlAfterSend = null } = {}) {
  const b = new ChatGptBridge();
  const events = [];
  const calls = [];
  const state = {
    path: '/',
    ceText: '',
    clickedSend: false,
    pollCount: 0,
  };
  b.ensurePage = async () => ({
    send: async (method, params) => {
      calls.push(['cdp', method, params]);
      return {};
    },
  });
  b.cdpMouseClickPoint = async (x, y) => {
    calls.push(['mouseClick', x, y]);
    state.clickedSend = true;
    if (urlAfterSend) state.path = `/c/${urlAfterSend}`;
    else if (convId) state.path = `/c/${convId}`;
  };
  b.cdpPressKey = async (key) => { calls.push(['key', key]); };
  b.cdpClickElementByJs = async (findExpr) => {
    calls.push(['clickJs', findExpr]);
    if (findExpr.includes('contenteditable')) return true;
    if (findExpr.includes('Switch mode')) return true;
    return true;
  };
  b.ensureChatGptMode = async () => { calls.push(['ensureChatGptMode']); return true; };
  b.selectChatModel = async (model) => { calls.push(['selectChatModel', model]); return true; };
  b.getThread = async (id) => ({
    thread: { id, turns: [{ id: 't-final', status: 'completed', items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'hi' }] }, { id: 'a1', type: 'agentMessage', text: b._lastEmittedForTest || '模拟回答全文' }] }] },
    meta: { id, title: '模拟会话', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
  });

  b.callInPage = async (body) => {
    calls.push(['eval', body.slice(0, 60)]);
    if (body.includes('__pocketCaptureInstalled')) return true;
    if (body.includes('const targetPath =') && body.includes('const isHere')) {
      const m = body.match(/const targetPath = (".*?");/);
      if (m) state.path = JSON.parse(m[1]);
      return state.path;
    }
    if (body.includes('ready: Boolean(el)') && body.includes('path: location.pathname')) {
      return { ready: true, path: threadPath(state) };
    }
    if (body.includes('ceText') && body.includes('send-button')) {
      return { ceText: state.ceText, found: true, disabled: false, x: 100, y: 200 };
    }
    if (body.includes('window.__pocketChatRun =')) {
      state.clickedSend = false;
      state.pollCount = 0;
      state.sentAt = Date.now();
      return true;
    }
    if (body.includes('earlyText: cap?.streamText')) {
      return { url: 'https://chatgpt.com' + state.path, status: state.clickedSend ? status : null, error: status !== 200 ? '{"detail":"rate limit"}' : '', matched: state.clickedSend ? 1 : 0, done: false, earlyText: '' };
    }
    if (body.includes('const cap = window.__pocketChatRun;') && body.includes('seenBlocks: cap.seenBlocks')) {
      // simulate composer cleared after send
      state.ceText = '';
      const idx = Math.min(state.pollCount, sseChunks.length - 1);
      const piece = sseChunks[idx] || '';
      state.pollCount++;
      return { status, error: '', done: idx === sseChunks.length - 1, seenBlocks: 2, text: piece };
    }
    if (body.includes('const el = [...document.querySelectorAll(\'[contenteditable="true"]\')].find(e => e.getBoundingClientRect().width > 0);\n          el.focus()')) {
      return true;
    }
    return {};
  };
  // Record inserted text via cdp Input.insertText
  const origEnsure = b.ensurePage;
  b.ensurePage = async () => {
    const c = await origEnsure();
    const origSend = c.send;
    c.send = async (method, params) => {
      if (method === 'Input.insertText') state.ceText = params.text;
      return origSend(method, params);
    };
    return c;
  };
  b._state = state;
  b._events = events;
  return b;
}

function threadPath(state) {
  return state.path.startsWith('/c/') ? state.path : state.path;
}

test('slugFromModelLabel converts visible model labels to stable slugs', () => {
  assert.equal(slugFromModelLabel('GPT-6.3 Astra'), 'gpt-6.3-astra');
  assert.equal(slugFromModelLabel('GPT-6.2 Sol'), 'gpt-6.2-sol');
  assert.equal(slugFromModelLabel('Default'), 'default');
});

function makeModelMenuBridge({ expanded = false, labels = ['Default', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'] } = {}) {
  let isOpen = expanded;
  let triggerClicks = 0;
  let itemClicks = 0;
  const button = {
    innerText: 'Select model',
    textContent: 'Select model',
    getBoundingClientRect: () => ({ width: 200 }),
    getAttribute: (name) => name === 'aria-expanded' ? String(isOpen) : null,
  };
  const items = labels.map((label) => ({
    innerText: label,
    textContent: label,
    getBoundingClientRect: () => ({ width: 200 }),
    getAttribute: () => null,
  }));
  const fakeDocument = {
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector.includes('Select ChatGPT model')) return [button];
      if (selector.includes('menuitemradio')) return isOpen ? items : [];
      return [];
    },
  };
  const b = new ChatGptBridge();
  b.cdpClickElementByJs = async (expression) => {
    if (expression.includes('Select ChatGPT model')) {
      triggerClicks++;
      isOpen = !isOpen;
      return true;
    }
    if (expression.includes('menuitemradio')) {
      itemClicks++;
      isOpen = false;
      return true;
    }
    return false;
  };
  b.ensurePage = async () => ({
    evaluate: async (expression) => await new Function('document', 'return ' + expression)(fakeDocument),
  });
  return {
    b,
    get isOpen() { return isOpen; },
    get triggerClicks() { return triggerClicks; },
    get itemClicks() { return itemClicks; },
  };
}

test('getModels whitespace regex survives page-script string compilation and keeps GPT-6.3 Astra intact', async () => {
  const menu = makeModelMenuBridge();
  const models = await menu.b.getModels();
  assert.deepEqual(models.map(item => item.menuLabel), ['Default', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna']);
  assert.equal(models[1].model, 'gpt-6.3-astra');
  assert.ok(models.every(item => !item.menuLabel.includes('  ')));
  assert.equal(models.some(item => item.displayName.includes('A tra')), false);
  assert.equal(menu.triggerClicks, 2);
  assert.equal(menu.isOpen, false);
});

test('getModels reads an already-open menu without toggling it closed', async () => {
  const menu = makeModelMenuBridge({ expanded: true });
  const models = await menu.b.getModels();
  assert.deepEqual(models.map(item => item.menuLabel), ['Default', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna']);
  assert.equal(menu.triggerClicks, 0);
  assert.equal(menu.isOpen, true);
});

test('selectChatModel does not reopen the menu after the item click auto-closes it', async () => {
  const menu = makeModelMenuBridge();
  assert.equal(await menu.b.selectChatModel('auto'), true);
  assert.equal(menu.triggerClicks, 1);
  assert.equal(menu.itemClicks, 1);
  assert.equal(menu.isOpen, false);
});

test('draft turn emits real conversation id on every stream/completion event and never on draft id', async () => {
  const convId = '11111111-2222-3333-4444-555555555555';
  const chunks = [
    sseLines([
      { p: '', o: 'add', v: { message: { id: 'a-1', conversation_id: convId, author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['口袋'] }, status: 'in_progress' } } },
    ]),
    sseLines([
      { p: '/message/content/parts/0', o: 'append', v: '桥已' },
    ]),
    sseLines([
      { o: 'patch', v: [{ p: '/message/content/parts/0', o: 'append', v: '通' }] },
      { type: 'message_stream_complete', conversation_id: convId },
    ]),
  ];
  const b = makeMockBridge({ convId, sseChunks: chunks });
  const events = [];
  const run = b.startTurn({ threadId: null, draftId: 'draft-ABC', text: '测试草稿', displayText: '测试草稿', model: 'auto', onEvent: (m, p) => events.push([m, p]) });
  const started = await run.readyPromise;
  assert.equal(started.conversationId, convId);
  await run.promise;

  const startedEv = events.find(([m]) => m === 'chat/thread/started');
  assert.ok(startedEv, 'must emit chat/thread/started');
  assert.equal(startedEv[1].threadId, convId);
  assert.equal(startedEv[1].draftId, 'draft-ABC');

  const streamEvents = events.filter(([m]) => m === 'item/agentMessage/delta' || m === 'item/snapshot' || m === 'item/completed' || m === 'turn/completed');
  assert.ok(streamEvents.length >= 3);
  for (const [, p] of streamEvents) assert.equal(p.threadId, convId, 'all stream/completion events must use real conversationId');
  const completed = events.find(([m]) => m === 'turn/completed');
  assert.equal(completed[1].turn.status, 'completed');
});

test('startTurn rejects readyPromise explicitly and emits error (never fake success with null id) when no conversation id arrives', async () => {
  const b = makeMockBridge({ convId: null, sseChunks: [] });
  // Override URL check so location stays '/' after clicking Send
  const baseCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('earlyText: cap?.streamText')) return { url: 'https://chatgpt.com/', status: null, error: '', matched: 0, done: false, earlyText: '' };
    if (body.includes('const cap = window.__pocketChatRun;')) return { status: null, error: '', done: false, seenBlocks: 0, text: '' };
    return baseCall(body);
  };
  // Speed up the 35s deadline check by monkeypatching Date.now progression
  const realNow = Date.now;
  let fakeOffset = 0;
  Date.now = () => realNow() + fakeOffset;
  // Step fakeOffset after first few polls via wrap of callInPage
  let pollCount = 0;
  const wrapped = b.callInPage;
  b.callInPage = async (body) => {
    const r = await wrapped(body);
    if (body.includes('earlyText: cap?.streamText')) {
      pollCount++;
      fakeOffset = pollCount * 8000;
    }
    return r;
  };
  const events = [];
  try {
    const run = b.startTurn({ threadId: null, draftId: 'draft-stuck', text: '不会发出', onEvent: (m, p) => events.push([m, p]) });
    await assert.rejects(run.readyPromise, (err) => {
      assert.equal(err.code, 'CHATGPT_NO_CONVERSATION_ID');
      return true;
    });
    await run.promise;
  } finally {
    Date.now = realNow;
  }
  assert.ok(events.some(([m]) => m === 'error'));
  assert.equal(events.some(([m]) => m === 'turn/completed'), false);
  assert.equal(b.isRunning('draft-stuck'), false);
});

test('startTurn rejects immediately with explicit HTTP status when ChatGPT returns 403 on f/conversation', async () => {
  const b = makeMockBridge({ convId: null, status: 403 });
  const origCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('earlyText: cap?.streamText')) {
      return { url: 'https://chatgpt.com/', status: 403, error: '{"detail":"Unusual activity has been detected from your device."}', matched: 1, done: true, earlyText: '' };
    }
    return origCall(body);
  };
  const events = [];
  const run = b.startTurn({ threadId: null, draftId: 'draft-403', text: '测试403', onEvent: (m, p) => events.push([m, p]) });
  await assert.rejects(run.readyPromise, (err) => {
    assert.equal(err.code, 'CHATGPT_SEND_FAILED');
    assert.match(err.message, /403/);
    assert.match(err.message, /Unusual activity/);
    return true;
  });
  await run.promise;
  assert.ok(events.some(([m]) => m === 'error'));
  assert.equal(b.isRunning('draft-403'), false);
});


test('new chat never piggybacks on an already-open /c/<other> conversation page', async () => {
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const chunks = [sseLines([
    { p: '', o: 'add', v: { message: { id: 'a-9', conversation_id: convId, author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['新会话已建立'] }, status: 'finished_successfully' } } },
    { type: 'message_stream_complete', conversation_id: convId },
  ])];
  const b = makeMockBridge({ convId, sseChunks: chunks });
  // Simulate container page currently parked on a DIFFERENT existing conversation
  b._state.path = '/c/99999999-8888-7777-6666-555555555555';
  const navigations = [];
  const origCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('const targetPath =') && body.includes('const isHere')) {
      const m = body.match(/const targetPath = (".*?");/);
      const target = JSON.parse(m[1]);
      navigations.push({ from: b._state.path, to: target });
      b._state.path = target;
      return b._state.path;
    }
    return origCall(body);
  };
  const events = [];
  const run = b.startTurn({ threadId: null, draftId: 'draft-fresh-1', text: '必须是新会话', model: 'auto', onEvent: (m, p) => events.push([m, p]) });
  const started = await run.readyPromise;
  await run.promise;
  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].from, '/c/99999999-8888-7777-6666-555555555555');
  assert.equal(navigations[0].to, '/');
  assert.equal(started.conversationId, convId);
  assert.ok(events.some(([m, p]) => m === 'chat/thread/started' && p.threadId === convId));
});

test('withUiLock serializes concurrent UI operations without deadlock on rejection', async () => {
  const b = new ChatGptBridge();
  const order = [];
  await Promise.all([
    b.withUiLock(async () => { order.push('A-start'); await new Promise((r) => setTimeout(r, 40)); order.push('A-end'); throw new Error('boom'); }).catch((e) => assert.equal(e.message, 'boom')),
    b.withUiLock(async () => { order.push('B-start'); order.push('B-end'); }),
  ]);
  assert.deepEqual(order, ['A-start', 'A-end', 'B-start', 'B-end']);
});

test('getThread caches parsed history in memory and on disk, invalidates on list version change and reuses after rename', async t => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pocket-chat-cache-'));
  t.after(async () => { await rm(cacheDir, { recursive: true, force: true }); });
  const conversationId = 'cache-conv-1';
  const detail = {
    title: '缓存测试会话',
    update_time: 1700000000,
    is_archived: false,
    current_node: 'node-2',
    mapping: {
      'node-1': { id: 'node-1', parent: null, children: ['node-2'], message: { id: 'node-1', author: { role: 'user' }, create_time: 1, content: { content_type: 'text', parts: ['你好'] } } },
      'node-2': { id: 'node-2', parent: 'node-1', children: [], message: { id: 'node-2', author: { role: 'assistant' }, channel: 'final', create_time: 2, content: { content_type: 'text', parts: ['世界'] } } },
    },
  };
  let fetches = 0;
  const makeBridge = () => {
    const bridge = new ChatGptBridge({ cacheDir });
    bridge.threadsCache.set(conversationId, { id: conversationId, title: '缓存测试会话', kind: 'chat', chatSource: 'chatgpt', source: 'chatgpt', archived: false, updatedAt: 1700000000000 });
    bridge.callInPage = async (body) => { if (!body.includes("method: 'PATCH'")) fetches++; return structuredClone(detail); };
    return bridge;
  };
  const first = makeBridge();
  const opened = await first.getThread(conversationId);
  assert.equal(fetches, 1);
  assert.equal(opened.thread.turns.length, 1);
  assert.equal(opened.thread.turns[0].items[1].text, '世界');
  await first.getThread(conversationId);
  assert.equal(fetches, 1, 'memory cache must avoid a second 6MB fetch');
  for (let i = 0; i < 50; i++) {
    try { await readFile(join(cacheDir, conversationId + '.json'), 'utf8'); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  const second = makeBridge();
  const diskHit = await second.getThread(conversationId);
  assert.equal(fetches, 1, 'new bridge instance must reuse disk cache while list version is unchanged');
  assert.equal(diskHit.thread.turns[0].items[1].text, '世界');
  second.threadsCache.set(conversationId, { ...second.threadsCache.get(conversationId), updatedAt: 1700000000186 });
  await second.getThread(conversationId);
  assert.equal(fetches, 1, 'list and detail timestamps within 2 seconds must not cause a false cache miss');
  second.threadsCache.set(conversationId, { ...second.threadsCache.get(conversationId), updatedAt: 1700000005000 });
  await second.getThread(conversationId);
  assert.equal(fetches, 2, 'a newer list version must invalidate stale history cache');
  second.threadsCache.set(conversationId, { ...second.threadsCache.get(conversationId), updatedAt: Date.now() });
  await second.renameThread(conversationId, '改名后仍命中');
  const beforeRenameFetch = fetches;
  const renamed = await second.getThread(conversationId);
  assert.equal(fetches, beforeRenameFetch, 'rename must keep the cached turns valid');
  assert.equal(renamed.meta.title, '改名后仍命中');
  second.invalidateThreadDetail(conversationId);
  await second.getThread(conversationId);
  assert.equal(fetches, beforeRenameFetch + 1);
  await first.flushThreadDetailCache();
  await second.flushThreadDetailCache();
});
