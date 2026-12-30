import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChatGptBridge,
  COMPOSER_EDITOR_SELECTOR,
  buildTurns,
  chatSendEvidence,
  chatConversationTargetPath,
  conversationIdFromChatPath,
  parseConversationSse,
  pickMainComposer,
  pickMainSendButton,
  slugFromModelLabel,
} from '../lib/chatgpt-bridge.mjs';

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
    navigations: [],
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
  b._applyChatModelAndPowerUnlocked = async (model, powerIndex) => { calls.push(['applyModelPower', model, powerIndex]); return { powerIndex: powerIndex ?? 0, powerLabel: 'Instant', label: '即时', pill: '即时', effort: 'none' }; };
  b.getThread = async (id) => {
    const sentText = state.sentText || '';
    const turn = state.clickedSend
      ? { id: 't-final', status: 'completed', items: [
          { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: sentText || 'hi' }] },
          { id: 'a1', type: 'agentMessage', text: b._lastEmittedForTest || '模拟回答全文' },
        ] }
      : { id: 't-baseline', status: 'completed', items: [
          { id: 'u0', type: 'userMessage', content: [{ type: 'text', text: '上一轮' }] },
          { id: 'a0', type: 'agentMessage', text: '上一轮回答' },
        ] };
    return {
      thread: { id, turns: [turn] },
      meta: { id, title: '模拟会话', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
    };
  };

  b.callInPage = async (body) => {
    calls.push(['eval', body.slice(0, 60)]);
    if (body.includes('__pocketCaptureInstalled')) return true;
    if (body.includes('const targetPath =') && body.includes('const isHere')) {
      const m = body.match(/const targetPath = (".*?");/);
      if (m) {
        const target = JSON.parse(m[1]);
        const targetId = conversationIdFromChatPath(target);
        const currentId = conversationIdFromChatPath(state.path);
        const isHere = targetId
          ? currentId === targetId
          : (String(state.path || '').replace(/\/+$/, '') || '/') === '/';
        if (!isHere) {
          state.navigations.push({ from: state.path, to: target });
          state.path = target;
        }
      }
      return state.path;
    }
    if (body.includes('ready: Boolean(el)') && body.includes('path: location.pathname')) {
      return { ready: true, path: threadPath(state) };
    }
    if (body.includes('ceText') && body.includes('pickMainSendButton')) {
      return { ceText: state.ceText, composerFound: true, found: true, disabled: false, x: 100, y: 200 };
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
    if (body.includes('el.focus()') && body.includes('pickMainComposer(document)')) {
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
      if (method === 'Input.insertText') {
        state.ceText = params.text;
        state.sentText = params.text;
      }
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

function makeComposerDom({ composerMarkers = true } = {}) {
  const rect = { width: 200, height: 40, left: 10, top: 10, right: 210, bottom: 50 };
  function splitSelectorChain(selector) {
    const parts = [];
    let current = '';
    let depth = 0;
    let quote = '';
    for (const ch of selector.trim()) {
      if (quote) {
        current += ch;
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '[') depth++;
      if (ch === ']') depth--;
      if (/\s/.test(ch) && depth === 0) {
        if (current) { parts.push(current); current = ''; }
      } else {
        current += ch;
      }
    }
    if (current) parts.push(current);
    return parts;
  }
  function matchesSimple(el, selector) {
    const tag = (selector.match(/^([a-zA-Z]+)/) || [])[1];
    if (tag && el.tagName.toUpperCase() !== tag.toUpperCase()) return false;
    const classes = [...selector.matchAll(/\.([A-Za-z0-9_-]+)/g)].map((match) => match[1]);
    const elClasses = String(el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
    if (classes.some((cls) => !elClasses.includes(cls))) return false;
    for (const [, name, value] of selector.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
      if (value === undefined ? !el.hasAttribute(name) : el.getAttribute(name) !== value) return false;
    }
    return true;
  }
  function matches(el, selector) {
    return selector.split(',').some((part) => {
      const chain = splitSelectorChain(part);
      if (!chain.length || !matchesSimple(el, chain[chain.length - 1])) return false;
      let cursor = el.parentElement;
      for (let i = chain.length - 2; i >= 0; i--) {
        while (cursor && !matchesSimple(cursor, chain[i])) cursor = cursor.parentElement;
        if (!cursor) return false;
        cursor = cursor.parentElement;
      }
      return true;
    });
  }
  function makeEl(tagName, attrs = {}, parent = null) {
    const el = {
      tagName,
      attrs,
      parentElement: parent,
      children: [],
      innerText: '',
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
      getBoundingClientRect() { return rect; },
      closest(selector) {
        let cursor = this;
        while (cursor) {
          if (matches(cursor, selector)) return cursor;
          cursor = cursor.parentElement;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (matches(child, selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    };
    if (parent) parent.children.push(el);
    return el;
  }
  const root = makeEl('DIV');
  const readingWrap = makeEl('DIV', { class: 'lPlIeYV0 writing-block-editor' }, root);
  const writingEditor = makeEl('DIV', {
    contenteditable: 'true',
    'aria-label': 'Start writing',
  }, readingWrap);
  const form = makeEl('FORM', { 'data-chatgpt-composer': '' }, root);
  const composerAttrs = { contenteditable: 'true' };
  if (composerMarkers) {
    composerAttrs['data-composer-markdown'] = '';
    composerAttrs['aria-label'] = 'Ask ChatGPT';
  }
  const mainEditor = makeEl('DIV', composerAttrs, form);
  const voiceButton = makeEl('BUTTON', { 'aria-label': 'Start Voice' }, form);
  const sendAttrs = composerMarkers
    ? { 'data-testid': 'send-button', 'aria-label': 'Send message' }
    : { 'aria-label': 'Send' };
  const sendButton = makeEl('BUTTON', sendAttrs, form);
  const doc = {
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    querySelector: (selector) => root.querySelector(selector),
  };
  return { doc, writingEditor, mainEditor, voiceButton, sendButton };
}

test('main composer lookup ignores a preceding visible WritingBlock editor', () => {
  const dom = makeComposerDom();
  assert.equal(dom.doc.querySelectorAll('[contenteditable="true"]')[0], dom.writingEditor);
  assert.equal(pickMainComposer(dom.doc), dom.mainEditor);
  assert.equal(pickMainSendButton(dom.doc), dom.sendButton);
  assert.ok(COMPOSER_EDITOR_SELECTOR.includes('[data-composer-markdown]'));
  assert.ok(COMPOSER_EDITOR_SELECTOR.includes('form[data-chatgpt-composer]'));
  assert.ok(COMPOSER_EDITOR_SELECTOR.includes('Ask ChatGPT'));
});

test('main composer fallback skips reading editors and prefers the form composer', () => {
  const dom = makeComposerDom({ composerMarkers: false });
  assert.equal(pickMainComposer(dom.doc), dom.mainEditor);
  assert.equal(pickMainSendButton(dom.doc), dom.sendButton);
});

test('slugFromModelLabel converts visible model labels to stable slugs', () => {
  assert.equal(slugFromModelLabel('GPT-6.3 Astra'), 'gpt-6.3-astra');
  assert.equal(slugFromModelLabel('GPT-6.2 Sol'), 'gpt-6.2-sol');
  assert.equal(slugFromModelLabel('Default'), 'default');
});

test('chatSendEvidence never mistakes a pre-existing thread id for proof that a new message was sent', () => {
  const existing = '11111111-2222-3333-4444-555555555555';
  const baseline = { composerText: '草稿', userCount: 2, lastUserText: '旧问题' };
  assert.equal(chatSendEvidence({
    path: `/c/${existing}`,
    matched: 0,
    dom: { composerText: '新的两万字草稿', userCount: 2, lastUserText: '旧问题', stopVisible: false },
  }, { existingThread: true, baseline, sentText: '新的两万字草稿' }), '');
  assert.equal(chatSendEvidence({ path: `/c/${existing}`, matched: 1 }, { existingThread: true }), 'request');
  assert.equal(chatSendEvidence({ path: `/c/${existing}`, matched: 0, earlyText: 'data: {}' }, { existingThread: true }), 'stream');
  assert.equal(chatSendEvidence({ path: `/c/${existing}`, matched: 0, dom: { userCount: 3, lastUserText: '新的两万字草稿' } }, {
    existingThread: true, baseline, sentText: '新的两万字草稿',
  }), 'user-message');
  assert.equal(chatSendEvidence({ path: `/c/${existing}`, matched: 0, dom: { composerText: '', stopVisible: true } }, {
    existingThread: true, baseline, sentText: '新的两万字草稿',
  }), 'stop-button');
  assert.equal(chatSendEvidence({ path: `/c/${existing}`, matched: 0 }, { existingThread: false }), 'route');
});

test('ChatGPT conversation path helpers support project routes, regular routes and query suffixes', () => {
  assert.equal(conversationIdFromChatPath('/c/conv-plain'), 'conv-plain');
  assert.equal(conversationIdFromChatPath('/g/g-p-test-work/c/conv-project/'), 'conv-project');
  assert.equal(conversationIdFromChatPath('/g/g-p-test-work/c/conv-query?model=auto#turn'), 'conv-query');
  assert.equal(conversationIdFromChatPath('/g/g-p-test-work'), null);

  assert.equal(chatConversationTargetPath('conv-project', 'g-p-test-work'), '/g/g-p-test-work/c/conv-project');
  assert.equal(chatConversationTargetPath('conv-project', '/g/g-p-test-work/'), '/g/g-p-test-work/c/conv-project');
  assert.equal(chatConversationTargetPath('conv-project', 'https://chatgpt.com/g/g-p-test-work'), '/g/g-p-test-work/c/conv-project');
  assert.equal(chatConversationTargetPath('conv-project', '../escape'), '/c/conv-project');
  assert.equal(chatConversationTargetPath('conv-project', 'g-p-test-work/c/old'), '/c/conv-project');
  assert.equal(chatConversationTargetPath('conv-plain'), '/c/conv-plain');
  assert.equal(chatConversationTargetPath(null, 'g-p-test-work'), '/');
});

test('listProjects paginates the ChatGPT project sidebar and strips private metadata', async () => {
  const bridge = new ChatGptBridge();
  const calls = [];
  const pages = {
    '': {
      items: [{
        gizmo: {
          gizmo: {
            id: 'g-p-self',
            display: {
              name: '自我提问',
              description: '持续探索问题',
              emoji: '🧠',
              theme: '#2f8df4',
              short_url: 'self-questions',
              is_archived: false,
              updated_at: 1700000000,
            },
            author: { email: 'private@example.com', id: 'private-user' },
          },
          is_starred: true,
          internal_notes: 'must-not-leak',
        },
      }],
      cursor: 'page-2',
    },
    'page-2': {
      items: [{
        gizmo: {
          id: 'g-p-codes',
          name: 'Codes',
          description: '编程项目',
          emoji: 'terminal',
          updated_at: 1800000000,
        },
      }],
    },
  };
  bridge.callInPage = async (body) => {
    assert.match(body, /\/backend-api\/gizmos\/snorlax\/sidebar/);
    const api = async (url) => {
      calls.push(url);
      const cursor = new URL(url, 'https://chatgpt.com').searchParams.get('cursor') || '';
      assert.equal(new URL(url, 'https://chatgpt.com').searchParams.get('owned_only'), 'false');
      assert.equal(new URL(url, 'https://chatgpt.com').searchParams.get('conversations_per_gizmo'), '0');
      return { ok: true, json: async () => pages[cursor] };
    };
    return await new Function('api', `return (${body})()`)(api);
  };

  const projects = await bridge.listProjects();
  assert.equal(calls.length, 2);
  assert.deepEqual(projects.map((project) => project.id), ['g-p-codes', 'g-p-self']);
  assert.deepEqual(projects[0], {
    id: 'g-p-codes',
    name: 'Codes',
    description: '编程项目',
    emoji: '>_',
    theme: '',
    shortUrl: '',
    archived: false,
    starred: false,
    updatedAt: 1800000000000,
  });
  assert.equal(projects[1].name, '自我提问');
  assert.equal(projects[1].emoji, '🧠');
  assert.equal(projects[1].starred, true);
  assert.equal(projects[1].updatedAt, 1700000000000);
  assert.equal(JSON.stringify(projects).includes('private@example.com'), false);
  assert.equal(JSON.stringify(projects).includes('must-not-leak'), false);
});

test('conversation metadata preserves project ownership without confusing built-in templates', async () => {
  const bridge = new ChatGptBridge();
  const projectMeta = bridge.toMeta({ id: 'conv-project', title: '项目会话', gizmo_id: 'g-p-self', create_time: 1, update_time: 2 });
  assert.equal(projectMeta.gizmoId, 'g-p-self');
  assert.equal(bridge.toMeta({ id: 'conv-template', conversation_template_id: 'g-p-code' }).gizmoId, 'g-p-code');
  assert.equal(bridge.toMeta({ id: 'conv-built-in', conversation_template_id: 'g-builtin' }).gizmoId, null);

  bridge.callInPage = async () => ({
    title: '项目详情会话',
    update_time: 3,
    is_archived: false,
    gizmo_id: 'g-p-detail',
    current_node: 'node-1',
    mapping: {
      'node-1': { id: 'node-1', parent: null, children: [], message: { id: 'node-1', author: { role: 'user' }, content: { content_type: 'text', parts: ['你好'] } } },
    },
  });
  const fetched = await bridge.fetchThread('conv-detail');
  assert.equal(fetched.meta.gizmoId, 'g-p-detail');
});

function makeModelMenuBridge({ expanded = false, labels = ['Default', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'] } = {}) {
  // Minimal DOM simulator that executes the REAL modelMenuState() page script (regexes + ancestor-hidden checks).
  const sim = {
    expanded,
    view: 'simple',
    checkedLabel: 'Default',
    olderOpen: false,
    powerPos: 0,
    powerLabels: ['Instant', 'Medium', 'High', 'Light', 'Medium'],
    powerHeader: '6.2 Sol',
  };
  const mkEl = (tag, attrs = {}, text = '', parent = null, children = []) => {
    const el = {
      nodeType: 1,
      tagName: tag,
      innerText: text,
      textContent: text,
      parentElement: parent,
      children,
      attrs,
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
      getBoundingClientRect() { return this._hiddenRect ? { width: 0, height: 0, left: 0, top: 0 } : { width: 200, height: 32, left: 100, top: 100 }; },
      querySelectorAll(selector) { return queryAll(this, selector); },
      querySelector(selector) { return queryAll(this, selector)[0] || null; },
    };
    for (const c of children) c.parentElement = el;
    return el;
  };
  function queryAll(root, selector) {
    const out = [];
    const visit = (node) => {
      for (const c of node.children || []) {
        if (matchesSelector(c, selector)) out.push(c);
        visit(c);
      }
    };
    visit(root);
    return out;
  }
  function matchesSelector(el, selector) {
    return selector.split(',').some(part => {
      const s = part.trim();
      const role = (s.match(/\[role="([^"]+)"\]/) || [])[1];
      const view = (s.match(/\[data-model-picker-view="([^"]+)"\]/) || [])[1];
      const tag = s.match(/^([a-zA-Z]+)/)?.[1];
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      if (role && el.getAttribute('role') !== role) return false;
      if (s.includes('data-model-picker-view="') && el.getAttribute('data-model-picker-view') !== view) return false;
      if (s.includes('[data-model-picker-view]') && !s.includes('="') && el.getAttribute('data-model-picker-view') === null) return false;
      if (s.includes('data-model-selection-label') && el.getAttribute('data-model-selection-label') === null) return false;
      if (s.includes('button[aria-label="Select ChatGPT model"]') && (el.tagName !== 'BUTTON' || el.getAttribute('aria-label') !== 'Select ChatGPT model')) return false;
      return true;
    });
  }

  function buildDom() {
    const root = mkEl('DIV', {});
    const button = mkEl('BUTTON', { 'aria-label': 'Select ChatGPT model', 'aria-expanded': String(sim.expanded) }, sim.expanded ? 'Select model' : 'Instant', root, []);
    root.children.push(button);

    const menu = mkEl('DIV', { role: 'menu' });
    root.children.push(menu);
    const simpleGroup = mkEl('DIV', { 'data-model-picker-view': 'simple' }, '', menu);
    const simpleVis = mkEl('DIV', { 'aria-hidden': sim.view === 'simple' ? 'false' : 'true' }, '', simpleGroup);
    const simpleHiddenInner = mkEl('DIV', {}, '', simpleVis);
    simpleGroup.children.push(simpleVis);
    if (sim.expanded && sim.view === 'simple') {
      const toggleBtn = mkEl('DIV', { role: 'menuitem', 'data-model-picker-view-toggle': 'true' }, sim.powerHeader + ' Instant', simpleVis);
      const labelSpan = mkEl('SPAN', { 'data-model-selection-label': 'gpt-6-2' }, sim.powerHeader, toggleBtn);
      toggleBtn.children.push(labelSpan);
      const status = mkEl('SPAN', { role: 'status' }, `${sim.powerLabels[sim.powerPos]}, ${sim.powerPos + 1} of ${sim.powerLabels.length}.`, simpleVis);
      const sliderWrap = mkEl('DIV', { role: 'menuitem', 'data-reasoning-slider': 'true', 'aria-label': 'Power' }, '', simpleVis);
      const slider = mkEl('SPAN', { role: 'slider', 'aria-hidden': 'true', 'aria-valuenow': String(sim.powerPos), 'aria-valuemin': '0', 'aria-valuemax': String(sim.powerLabels.length - 1) }, '', sliderWrap);
      sliderWrap.children.push(slider);
      simpleVis.children.push(toggleBtn, status, sliderWrap);
    }
    menu.children.push(simpleGroup);

    const advGroup = mkEl('DIV', { 'data-model-picker-view': 'advanced' }, '', menu);
    const advVis = mkEl('DIV', { 'aria-hidden': sim.view === 'advanced' ? 'false' : 'true' }, '', advGroup);
    advGroup.children.push(advVis);
    menu.children.push(advGroup);
    if (sim.expanded && sim.view === 'advanced') {
      for (const label of labels) {
        const item = mkEl('DIV', { role: 'menuitemradio', 'aria-checked': label === sim.checkedLabel ? 'true' : 'false' }, label, advVis);
        advVis.children.push(item);
      }
      const olderBtn = mkEl('DIV', { role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': String(sim.olderOpen) }, 'Older models', advVis);
      advVis.children.push(olderBtn);
      if (sim.olderOpen) {
        const subMenu = mkEl('DIV', { role: 'menu' }, '', root);
        root.children.push(subMenu);
        for (const label of ['GPT-6.2 Astra', 'GPT-6.2 Sol Work', 'GPT-6.1 Sol', 'GPT-6 Astra', 'GPT-6 Sol', 'GPT-6', 'GPT-5.6 Luna']) {
          const item = mkEl('DIV', { role: 'menuitemradio', 'aria-checked': label === sim.checkedLabel ? 'true' : 'false' }, label, subMenu);
          subMenu.children.push(item);
        }
      }
    }
    return root;
  }

  const b = new ChatGptBridge();
  let triggerClicks = 0;
  let focusedEl = null;
  let itemClicks = 0;
  b.ensureChatGptMode = async () => true;
  b.callInPage = async (body) => {
    const doc = {
      querySelectorAll: (selector) => queryAll(buildDom(), selector),
      querySelector: (selector) => queryAll(buildDom(), selector)[0] || null,
    };
    Object.defineProperty(doc, 'activeElement', { get: () => focusedEl });
    return await new Function('document', 'return (' + body + ')()')(doc);
  };
  b.cdpPressKey = async (key) => {
    if (key === 'Escape') {
      if (sim.olderOpen) sim.olderOpen = false;
      else sim.expanded = false;
      return;
    }
    const dom = buildDom();
    // Find focused element in current rebuilt DOM by matching text/role
    if (focusedEl && (key === 'ArrowRight' || key === 'ArrowLeft') && sim.expanded && sim.view === 'simple') {
      // Slider arrows are intercepted before menuitem navigation when focused on data-reasoning-slider
      focusedEl = queryAll(dom, '[data-model-picker-view]').find(e => e.getAttribute('data-model-picker-view') === 'simple')
        ? queryAll(queryAll(dom, '[data-model-picker-view]').find(e => e.getAttribute('data-model-picker-view') === 'simple'), '[data-reasoning-slider]')[0] : focusedEl;
      const maxPos = sim.powerLabels.length - 1;
      sim.powerPos = Math.max(0, Math.min(maxPos, sim.powerPos + (key === 'ArrowRight' ? 1 : -1)));
      return;
    }
    if (focusedEl && key === 'ArrowRight' && (focusedEl.innerText || '').trim() === 'Older models') {
      sim.olderOpen = true;
      focusedEl = null;
      return;
    }
    if (focusedEl && key === 'Enter') {
      const text = (focusedEl.innerText || '').trim();
      if (focusedEl.getAttribute('role') === 'menuitemradio' || focusedEl.tagName === 'DIV') {
        // Only menuitemradio picks a model
        if (focusedEl.getAttribute('role') === 'menuitemradio') {
          sim.checkedLabel = text;
          itemClicks++;
          sim.olderOpen = false;
          sim.view = 'simple';
          // Model default power profiles (matching real ChatGPT behavior)
          if (/Astra/i.test(text) && !/Light/.test(text)) { sim.powerLabels = ['Light', 'Medium', 'High', 'Extra High']; sim.powerPos = 0; sim.powerHeader = text.replace(/^GPT-/, ''); }
          else if (/Luna/i.test(text)) { sim.powerLabels = ['Light', 'Medium', 'High', 'Extra High']; sim.powerPos = 0; sim.powerHeader = text.replace(/^GPT-/, ''); }
          else if (/Sol/i.test(text)) { sim.powerLabels = ['Instant', 'Medium', 'High', 'Extra High']; sim.powerPos = 0; sim.powerHeader = text.replace(/^GPT-/, ''); }
          else { sim.powerLabels = ['Instant', 'Medium', 'High', 'Light', 'Medium']; sim.powerPos = 0; sim.powerHeader = '6.2 Sol'; }
        }
      }
      focusedEl = null;
    }
  };
  b.cdpClickElementByJs = async (expression) => {
    const dom = buildDom();
    const allRadios = queryAll(dom, '[role="menuitemradio"]');
    if (expression.includes('Select ChatGPT model')) {
      triggerClicks++;
      sim.expanded = !sim.expanded;
      focusedEl = null;
      return true;
    }
    if (expression.includes('data-model-picker-view-toggle')) {
      // Only click visible toggle (in non-hidden branch)
      const groups = queryAll(dom, '[data-model-picker-view]');
      for (const g of groups) {
        const hidden = (() => { let p = g.parentElement; while (p) { if (p.getAttribute && p.getAttribute('aria-hidden') === 'true') return true; p = p.parentElement; } return false; })();
        if (hidden) continue;
        const t = queryAll(g, '[data-model-picker-view-toggle]').find(el => {
          let p = el.parentElement;
          while (p && p !== g) { if (p.getAttribute('aria-hidden') === 'true') return false; p = p.parentElement; }
          return true;
        });
        if (t) {
          sim.view = sim.view === 'simple' ? 'advanced' : 'simple';
          return true;
        }
      }
      return false;
    }
    return false;
  };
  // Track focus from real page script by wrapping Element.prototype.focus via proxy on buildDom is unnecessary:
  // Instead patch Function execution to record focus calls on elements by attaching a marker.
  b.focusTracker = focusedEl;
  const origCallInPage = b.callInPage;
  b.callInPage = async (body) => {
    const res = await origCallInPage(body);
    return res;
  };
  // Record focused element by inspecting DOM nodes for a global activeElement pointer via custom focus method.
  return {
    b,
    sim,
    get isOpen() { return sim.expanded; },
    get triggerClicks() { return triggerClicks; },
    get itemClicks() { return itemClicks; },
    _setFocusedGetter(fn) { /* unused */ },
  };
}

test('modelMenuState page script compiles cleanly and never reads items from the aria-hidden sibling panel', async () => {
  const menu = makeModelMenuBridge({ expanded: true });
  // Force bridge to build DOM with activeElement tracking for .focus() by replacing querySelectorAll root.
  // Test modelMenuState directly via a simpler DOM fixture where hidden panel items share positions.
  const b = menu.b;
  const hiddenItems = ['Default', 'GPT-6.3 Astra'];
  const fakeDoc = {
    querySelectorAll(sel) {
      if (sel === '[role="menu"]') {
        const makeMenu = (left, isMain) => {
          const m = { nodeType: 1, getBoundingClientRect: () => ({ width: 280, height: 200, left, top: 200, right: left + 280, bottom: 400 }), querySelectorAll: (s) => s.includes('menuitemradio') ? m._items : (s.includes('menuitem') ? m._menuItems || [] : []) };
          if (isMain) {
            m._items = [
              { innerText: 'Default', textContent: 'Default', parentElement: null, getAttribute: (n) => n === 'aria-checked' ? 'true' : null, getBoundingClientRect: () => ({ width: 272, height: 36, left, top: 200 }), hasAttribute: () => false },
              { innerText: 'GPT-6.3 Astra', textContent: 'GPT-6.3 Astra', parentElement: null, getAttribute: (n) => n === 'aria-checked' ? 'false' : null, getBoundingClientRect: () => ({ width: 272, height: 36, left, top: 240 }), hasAttribute: () => false },
            ];
          }
          return m;
        };
        const main = makeMenu(100, true);
        // Hidden items have aria-hidden="true" ancestor
        const hiddenPanel = { nodeType: 1, getAttribute: (n) => n === 'aria-hidden' ? 'true' : null, hasAttribute: () => false };
        const hiddenItem = { nodeType: 1, innerText: 'GhostModel', parentElement: hiddenPanel, getAttribute: () => null, hasAttribute: () => false, getBoundingClientRect: () => ({ width: 200, height: 30, left: 100, top: 200 }) };
        main._items.push(hiddenItem);
        return [main];
      }
      if (sel === '[role="slider"]') {
        return [{
          parentElement: null, getAttribute: (n) => ({ 'aria-valuenow': '2', 'aria-valuemin': '0', 'aria-valuemax': '4' })[n] ?? null,
          getBoundingClientRect: () => ({ width: 28, height: 28, left: 100, top: 220 }), hasAttribute: () => false,
        }];
      }
      if (sel === '[role="status"]') {
        return [{ textContent: 'High, 3 of 5.', parentElement: null, getAttribute: () => null, hasAttribute: () => false, getBoundingClientRect: () => ({ width: 1, height: 1, left: 100, top: 220 }) }];
      }
      if (sel === '[data-model-selection-label]') {
        return [{ textContent: '6.2 Sol', parentElement: null, getAttribute: () => null, hasAttribute: () => false, getBoundingClientRect: () => ({ width: 50, height: 20, left: 110, top: 205 }) }];
      }
      return [];
    },
    querySelector(sel) {
      if (sel === 'button[aria-label="Select ChatGPT model"]') {
        return { innerText: '6.2 Sol High', getAttribute: (n) => n === 'aria-expanded' ? 'true' : (n === 'data-selected-reasoning-effort' ? 'high' : null) };
      }
      return null;
    },
  };
  const st = await new Function('document', 'return (' + (b.modelMenuState.toString().match(/this\.callInPage\(`([\s\S]*?)`, 10000\)/)[1]).replace('${ChatGptBridge.menuPageHelpers()}', ChatGptBridge.menuPageHelpers()) + ')()')(fakeDoc);
  assert.equal(st.view, 'simple');
  assert.equal(st.power.position, 2);
  assert.equal(st.power.count, 5);
  assert.equal(st.power.label, 'High');
  assert.equal(st.power.headerModel, '6.2 Sol');
  assert.deepEqual(st.labels, ['Default', 'GPT-6.3 Astra'], 'must exclude items inside aria-hidden="true"');
  assert.equal(st.checked[0], 'Default');
});

test('reasoning slider lookup ignores unrelated page sliders and accepts localized status text', async () => {
  const rect = (width = 28, height = 28) => ({ width, height, left: 100, top: 200, right: 128, bottom: 228 });
  const attrs = (values) => (name) => values[name] ?? null;
  const makeEl = (tag, attributes, parent = null, box = rect()) => ({
    nodeType: 1, tagName: tag, parentElement: parent,
    getAttribute: attrs(attributes), hasAttribute: () => false,
    getBoundingClientRect: () => box,
  });
  const innerSlider = makeEl('SPAN', { role: 'slider', 'aria-hidden': 'true', 'aria-valuenow': '1', 'aria-valuemin': '0', 'aria-valuemax': '4' });
  const wrap = makeEl('DIV', { role: 'menuitem', 'data-reasoning-slider': 'true', 'aria-label': 'Power' });
  wrap.querySelector = (selector) => selector === '[role="slider"]' ? innerSlider : null;
  const unrelated = makeEl('SPAN', { role: 'slider', 'aria-valuenow': '70', 'aria-valuemin': '22', 'aria-valuemax': '100' });
  const status = makeEl('SPAN', { role: 'status' });
  status.textContent = '即时，第 1 档，共 5 档';
  const fakeDoc = {
    querySelectorAll(selector) {
      if (selector === '[data-reasoning-slider="true"]') return [wrap];
      if (selector === '[role="slider"]') return [unrelated, innerSlider];
      if (selector === '[role="status"]') return [status];
      return [];
    },
  };
  const helpers = new Function('document', `${ChatGptBridge.menuPageHelpers()}
    const slider = __sliders()[0];
    const statusText = __statusEl()?.textContent || '';
    return {
      value: Number(slider?.getAttribute('aria-valuenow')),
      min: Number(slider?.getAttribute('aria-valuemin')),
      max: Number(slider?.getAttribute('aria-valuemax')),
      count: __countFromStatus(statusText),
      label: __labelFromStatus(statusText),
    };`)(fakeDoc);
  assert.deepEqual(helpers, { value: 1, min: 0, max: 4, count: 5, label: '即时' });
});

test('applyChatModelAndPower switches model + power, picks older models via hover, and fails explicitly on unavailable model', async () => {
  // Simulate Radix model menu state machine at the method seam (unit-testing orchestration, not DOM).
  const b = new ChatGptBridge();
  const mainLabels = ['Default', 'GPT-6.3 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna'];
  const olderLabels = ['GPT-6.2 Astra', 'GPT-6.2 Sol Work', 'GPT-6.1 Sol', 'GPT-6 Astra', 'GPT-6 Sol', 'GPT-6', 'GPT-5.6 Luna'];
  const sim = { open: false, view: 'simple', model: 'auto', power: 0, olderOpen: false };
  const profile = (m) => {
    if (m === 'auto') return { words: ['Instant', 'Medium', 'High', 'Light', 'Medium'], header: ['6.2 Sol', '6.2 Sol', '6.2 Sol', '6.3 Astra', '6.3 Astra'] };
    const short = m.replace(/^GPT-/i, '');
    if (/Astra/i.test(short) || /Luna/i.test(short)) return { words: ['Light', 'Medium', 'High', 'Extra High'], header: [short, short, short, short] };
    return { words: ['Instant', 'Medium', 'High', 'Extra High'], header: [short, short, short, short] };
  };
  b.ensureChatGptMode = async () => true;
  b.callInPage = async (body) => {
    if (body.includes('value: sl ? Number(sl.getAttribute')) {
      const pr = profile(sim.model);
      const lbl = pr.words[sim.power];
      return { value: sim.power, min: 0, max: pr.words.length - 1, count: pr.words.length, label: lbl, status: `${lbl}, ${sim.power + 1} of ${pr.words.length}.` };
    }
    if (body.includes('data-reasoning-slider')) return true;
    return null;
  };
  b.modelMenuState = async () => {
    if (!sim.open) return { expanded: false, view: 'closed', pill: 'Instant', effort: 'none', labels: [], checked: [], hasOlder: false, olderLabels: [], power: null, modelKey: null };
    if (sim.view === 'simple') {
      const pr = profile(sim.model);
      const lbl = pr.words[sim.power];
      return { expanded: true, view: 'simple', pill: 'Select model', effort: '', labels: [], checked: [], hasOlder: false, olderLabels: [], modelKey: pr.header[sim.power], power: { position: sim.power, min: 0, max: pr.words.length - 1, count: pr.words.length, label: lbl, status: `${lbl}, ${sim.power + 1} of ${pr.words.length}.`, headerModel: pr.header[sim.power], headerText: `${pr.header[sim.power]} ${lbl}` } };
    }
    const menuLabels = mainLabels.map(l => l === 'Default' ? 'Default' : l);
    const checkedLabel = sim.model === 'auto' ? 'Default' : (mainLabels.includes(sim.model) ? sim.model : (olderLabels.includes(sim.model) ? sim.model : null));
    return { expanded: true, view: 'advanced', pill: 'Instant', effort: 'none', labels: menuLabels, checked: checkedLabel ? [checkedLabel] : [], hasOlder: true, olderLabels: sim.olderOpen ? olderLabels : [], power: null, modelKey: null };
  };
  b.cdpClickElementByJs = async (expr) => {
    if (expr.includes('Select ChatGPT model')) { sim.open = !sim.open; sim.olderOpen = false; return true; }
    if (expr.includes('__toggle()')) { sim.view = sim.view === 'simple' ? 'advanced' : 'simple'; sim.olderOpen = false; return true; }
    return false;
  };
  b.hoverVisibleOlderEntry = async () => { sim.olderOpen = true; return true; };
  b.clickVisibleModelOption = async (labels) => {
    const found = labels.find(l => mainLabels.includes(l));
    if (!found || sim.view !== 'advanced') return false;
    sim.model = found === 'Default' ? 'auto' : found;
    sim.power = 0;
    sim.view = 'simple';
    sim.olderOpen = false;
    return true;
  };
  b.clickVisibleOlderEntry = async () => { sim.olderOpen = true; return true; };
  b.clickVisibleOlderOption = async (label) => {
    if (!sim.olderOpen || !olderLabels.includes(label)) return false;
    sim.model = label;
    sim.power = 0;
    sim.view = 'simple';
    sim.olderOpen = false;
    return true;
  };
  b.cdpPressKey = async (key) => {
    if (key === 'Escape') {
      if (sim.olderOpen) sim.olderOpen = false;
      else sim.open = false;
      return;
    }
    if (sim.view === 'simple') {
      const max = profile(sim.model).words.length - 1;
      if (key === 'ArrowRight') sim.power = Math.min(max, sim.power + 1);
      if (key === 'ArrowLeft') sim.power = Math.max(0, sim.power - 1);
    }
  };

  const r1 = await b.applyChatModelAndPower('gpt-6.3-astra', 1);
  assert.equal(r1.label, '6.3 Astra 标准');
  assert.equal(r1.powerIndex, 1);
  assert.equal(r1.effort, 'medium');
  assert.equal(sim.open, false);

  const r2 = await b.applyChatModelAndPower('gpt-5.6-luna', 0);
  assert.equal(r2.label, '5.6 Luna 轻量');
  assert.equal(r2.powerLabel, 'Light');

  const r3 = await b.applyChatModelAndPower('auto', 0);
  assert.equal(r3.label, '即时');
  assert.equal(r3.effort, 'none');

  await assert.rejects(b.applyChatModelAndPower('gpt-9-nonexistent', 0), (err) => err.code === 'CHATGPT_MODEL_SELECT_FAILED');
  assert.equal(sim.open, false);

  // Select without explicit power keeps the model default
  assert.equal(await b.selectChatModel('gpt-6.2-sol'), true);
  assert.equal(sim.model, 'GPT-6.2 Sol');
  assert.equal(sim.power, 0);
  assert.equal(b.modelMatchesHeader('gpt-6.2-sol', 'GPT-6.2 Sol', 5), true);
  assert.equal(b.modelMatchesHeader('gpt-6.2-sol', '6.2 Sol', 5), true);
  assert.equal(b.modelMatchesHeader('gpt-6.2-sol', 'GPT-6.3 Astra', 5), false);
});

test('openModelMenu waits for the model button while the ChatGPT page is still loading', async () => {
  const b = new ChatGptBridge({ modelOpenRetries: 3, modelOpenRetryMs: 5 });
  b.ensureChatGptMode = async () => true;
  let clicks = 0;
  b.modelMenuState = async () => clicks >= 3
    ? { expanded: true, view: 'simple', pill: 'Instant' }
    : { expanded: false, view: 'closed', pill: '' };
  b.cdpClickElementByJs = async (expr) => {
    if (!expr.includes('Select ChatGPT model')) return false;
    clicks++;
    return clicks >= 3;
  };
  const state = await b.openModelMenu();
  assert.equal(state.expanded, true);
  assert.equal(clicks, 3);
});

test('startTurn calls unlocked model+power helper inside its existing UI lock (no nested-lock deadlock)', async () => {
  const b = makeMockBridge({ convId: '22222222-3333-4444-5555-666666666666', sseChunks: [] });
  let unlockedCalledWith = null;
  let lockedCalled = false;
  b.applyChatModelAndPower = async () => { lockedCalled = true; throw new Error('must not acquire nested UI lock'); };
  b._applyChatModelAndPowerUnlocked = async (model, powerIndex) => {
    unlockedCalledWith = [model, powerIndex];
    return { powerIndex, powerLabel: 'Medium', label: '6.2 Sol 标准', pill: '6.2 Sol 标准', effort: 'medium' };
  };
  const chunks = [sseLines([{ type: 'message_stream_complete', conversation_id: '22222222-3333-4444-5555-666666666666' }])];
  b._lastEmittedForTest = '收到';
  // Provide stream text via mock
  const origCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('const cap = window.__pocketChatRun;') && body.includes('seenBlocks: cap.seenBlocks')) {
      return { status: 200, error: '', done: true, seenBlocks: 2, text: sseLines([
        { p: '', o: 'add', v: { message: { id: 'a-ok', conversation_id: '22222222-3333-4444-5555-666666666666', author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['收到'] }, status: 'finished_successfully' } } },
        { type: 'message_stream_complete', conversation_id: '22222222-3333-4444-5555-666666666666' },
      ]) };
    }
    return origCall(body);
  };
  const run = b.startTurn({ threadId: null, draftId: 'draft-lock-test', text: '测试', displayText: '测试', model: 'gpt-6.2-sol', powerIndex: 1, onEvent: () => {} });
  const started = await run.readyPromise;
  await run.promise;
  assert.deepEqual(unlockedCalledWith, ['gpt-6.2-sol', 1]);
  assert.equal(lockedCalled, false);
  assert.equal(started.meta.powerLabel, '6.2 Sol 标准');
  assert.equal(started.meta.powerIndex, 1);
});

test('startTurn resolves the Ask ChatGPT composer instead of the first visible contenteditable', async () => {
  const convId = '66666666-7777-8888-9999-aaaaaaaaaaaa';
  const b = makeMockBridge({
    convId,
    sseChunks: [sseLines([{ type: 'message_stream_complete', conversation_id: convId }])],
  });
  const bodies = [];
  const clickExpressions = [];
  const origCall = b.callInPage;
  const origClick = b.cdpClickElementByJs;
  b.callInPage = async (body) => {
    bodies.push(body);
    return await origCall(body);
  };
  b.cdpClickElementByJs = async (expression) => {
    clickExpressions.push(expression);
    return await origClick(expression);
  };
  const run = b.startTurn({
    threadId: null,
    draftId: 'draft-composer-guard',
    text: '测试',
    displayText: '测试',
    model: 'auto',
    powerIndex: 0,
    onEvent: () => {},
  });
  await run.readyPromise;
  await run.promise;
  const composerLookups = bodies.filter((body) => body.includes('pickMainComposer(document)'));
  assert.ok(composerLookups.length >= 4, `expected main composer lookups, got ${composerLookups.length}`);
  assert.equal(bodies.some((body) => body.includes("querySelectorAll('[contenteditable=\"true\"]')].find")), false);
  assert.ok(clickExpressions.includes('() => pickMainComposer(document)'));
});

test('buildTurns keeps asynchronous tasks inProgress until a final assistant reply exists', () => {
  const conversation = {
    current_node: 'm4',
    mapping: {
      m1: { id: 'm1', parent: null, children: ['m2'], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['整理文件并发 Gmail'] } } },
      m2: { id: 'm2', parent: 'm1', children: ['m3'], message: { id: 'm2', author: { role: 'assistant' }, channel: 'commentary', content: { content_type: 'text', parts: ['正在整理文档'] } } },
      m3: { id: 'm3', parent: 'm2', children: ['m4'], message: { id: 'm3', author: { role: 'assistant' }, channel: 'commentary', content: { content_type: 'text', parts: ['正在发送附件'] } } },
      m4: { id: 'm4', parent: 'm3', children: [], message: { id: 'm4', author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['已完成并发送'] } } },
    },
  };
  const pending = buildTurns({ ...conversation, current_node: 'm3' });
  assert.equal(pending.turns.length, 1);
  assert.equal(pending.turns[0].status, 'inProgress');
  assert.equal(pending.turns[0].items.length, 1, 'commentary progress must not be shown as a final bubble');
  const finished = buildTurns(conversation);
  assert.equal(finished.turns[0].status, 'completed');
  assert.equal(finished.turns[0].items.at(-1).text, '已完成并发送');
});

test('startTurn waits through metadata-only async tasks and emits the final reply', async () => {
  const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const asyncChunk = sseLines([{ type: 'conversation_detail_metadata', conversation_id: convId }]) + 'data: [DONE]\n\n';
  const b = makeMockBridge({ convId, sseChunks: [asyncChunk] });
  b.asyncPollMs = 10;
  b.asyncIdleGraceMs = 1500;
  let postSendPolls = 0;
  b.getThread = async (id) => {
    if (!b._state.clickedSend) {
      return {
        thread: { id, turns: [{ id: 't-baseline', status: 'completed', items: [
          { id: 'u0', type: 'userMessage', content: [{ type: 'text', text: '上一轮' }] },
          { id: 'a0', type: 'agentMessage', text: '上一轮回答' },
        ] }] },
        meta: { id, title: '异步任务', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
      };
    }
    postSendPolls++;
    const items = [{ id: 'u-new', type: 'userMessage', content: [{ type: 'text', text: b._state.sentText || '异步任务消息' }] }];
    if (postSendPolls >= 3) items.push({ id: 'a-final', type: 'agentMessage', text: '已整理完成并通过 Gmail 发出' });
    return {
      thread: { id, turns: [{ id: 't-new', status: 'completed', items }] },
      meta: { id, title: '异步任务', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
    };
  };
  const events = [];
  const run = b.startTurn({ threadId: convId, text: '异步任务消息', displayText: '异步任务消息', model: 'auto', powerIndex: 0, onEvent: (method, params) => events.push([method, params]) });
  const started = await run.readyPromise;
  assert.equal(started.conversationId, convId);
  await run.promise;
  assert.ok(postSendPolls >= 3, `expected history polling until the async reply, got ${postSendPolls}`);
  const completed = events.filter(([method]) => method === 'turn/completed');
  assert.equal(completed.length, 1);
  assert.equal(completed[0][1].turn.status, 'completed');
  const finalItem = completed[0][1].turn.items.find((item) => item.type === 'agentMessage');
  assert.match(finalItem?.text || '', /Gmail/);
  const refreshed = events.findIndex(([method]) => method === 'chat/thread/refreshed');
  const completedIndex = events.findIndex(([method]) => method === 'turn/completed');
  assert.ok(refreshed >= 0 && completedIndex > refreshed);
  assert.equal(events[refreshed][1].turns, undefined);
  assert.equal(events[refreshed][1].turn?.status, 'completed');
  assert.equal(events[refreshed][1].previousTurnId, run.turnId);
  assert.equal(events[completedIndex][1].previousTurnId, run.turnId);
});

test('startTurn reports active generation clearly instead of send button unavailable', async () => {
  const convId = '88888888-9999-aaaa-bbbb-cccccccccccc';
  const b = makeMockBridge({ convId, sseChunks: [] });
  b._state.path = `/c/${convId}`;
  b.pageGeneratingState = async () => ({ generating: true, path: `/c/${convId}`, stopLabel: 'Stop streaming' });
  const run = b.startTurn({ threadId: convId, text: '稍后发送', displayText: '稍后发送', model: 'auto', onEvent: () => {} });
  await assert.rejects(run.readyPromise, (error) => {
    assert.equal(error.code, 'CHATGPT_GENERATING');
    assert.match(error.message, /正在回复/);
    return true;
  });
  await run.promise;
  assert.equal(b._state.ceText || '', '', 'must not overwrite the composer while ChatGPT is generating');
  assert.equal(b._state.clickedSend, false);
});

test('isThreadGenerating checks visible Stop on the active page and history status elsewhere', async () => {
  const b = new ChatGptBridge();
  b.pageGeneratingState = async () => ({ generating: true, path: '/c/conv-a', stopLabel: 'Stop streaming' });
  const freshReads = [];
  b.getThread = async (id, options = {}) => {
    freshReads.push([id, options]);
    return { thread: { id, turns: [{ id: 't', status: id === 'conv-b' ? 'inProgress' : 'completed', items: [] }] }, meta: {} };
  };
  assert.equal(await b.isThreadGenerating('conv-a'), true);
  assert.equal(await b.isThreadGenerating('conv-b'), true);
  assert.deepEqual(freshReads, [['conv-b', { fresh: true }]], 'non-active threads must bypass cached generation state');
  b.pageGeneratingState = async () => ({ generating: false, path: '/c/conv-a' });
  b.getThread = async (id) => ({ thread: { id, turns: [{ id: 't', status: 'completed', items: [] }] }, meta: {} });
  assert.equal(await b.isThreadGenerating('conv-a'), false);
});

test('normalizeOfficialModelSlug maps backend model slugs to picker slugs', () => {
  const b = new ChatGptBridge();
  assert.equal(b.normalizeOfficialModelSlug('auto'), 'auto');
  assert.equal(b.normalizeOfficialModelSlug('gpt-6-2-thinking-wm'), 'auto');
  assert.equal(b.normalizeOfficialModelSlug('gpt-6-2'), 'gpt-6.2-sol');
  assert.equal(b.normalizeOfficialModelSlug('gpt-6-3'), 'gpt-6.3-astra');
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

test('stream refresh is emitted before terminal completion so queued turns cannot be overwritten', async () => {
  const convId = '22222222-3333-4444-5555-666666666666';
  const b = makeMockBridge({
    convId,
    sseChunks: [sseLines([{ type: 'message_stream_complete', conversation_id: convId }])],
  });
  b.refreshAttempts = 2;
  b.refreshDelayMs = 5;
  const events = [];
  const run = b.startTurn({
    threadId: null,
    draftId: 'draft-order',
    text: '顺序测试',
    displayText: '顺序测试',
    onEvent: (method, params) => events.push([method, params]),
  });
  await run.readyPromise;
  await run.promise;
  const refreshed = events.findIndex(([method]) => method === 'chat/thread/refreshed');
  const completed = events.findIndex(([method]) => method === 'turn/completed');
  assert.ok(refreshed >= 0, 'must publish authoritative refreshed history');
  assert.ok(completed > refreshed, 'turn completion must follow refreshed history');
});

test('startTurn never reports success when the final history is still in progress and completion is unconfirmed', async () => {
  const convId = '33333333-4444-5555-6666-777777777777';
  const b = makeMockBridge({
    convId,
    sseChunks: [sseLines([
      { message: { id: 'a-progress', conversation_id: convId, author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['还在生成'] }, status: 'in_progress' } },
    ])],
  });
  b.refreshAttempts = 2;
  b.refreshDelayMs = 5;
  b.getThread = async (id) => ({
    thread: { id, turns: [{ id: 'turn-progress', status: 'inProgress', items: [{ id: 'a-progress', type: 'agentMessage', text: '还在生成' }] }] },
    meta: { id, title: '进行中', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
  });
  const events = [];
  const run = b.startTurn({
    threadId: null,
    draftId: 'draft-unconfirmed',
    text: '未确认完成',
    displayText: '未确认完成',
    onEvent: (method, params) => events.push([method, params]),
  });
  await run.readyPromise;
  await run.promise;
  const error = events.find(([method]) => method === 'error');
  assert.match(error?.[1]?.error?.message || '', /最终历史仍显示进行中/);
  const completed = events.find(([method]) => method === 'turn/completed');
  assert.equal(completed?.[1]?.turn?.status, 'failed');
  assert.equal(events.some(([method]) => method === 'chat/thread/refreshed'), false);
});

test('startTurn accepts a stream-confirmed answer when final history briefly lags in progress', async () => {
  const convId = '44444444-5555-6666-7777-888888888888';
  const b = makeMockBridge({
    convId,
    sseChunks: [
      sseLines([
        { p: '', o: 'add', v: { message: { id: 'a-stream-done', conversation_id: convId, author: { role: 'assistant' }, channel: 'final', content: { content_type: 'text', parts: ['流式回答'] }, status: 'in_progress' } } },
      ]),
      sseLines([
        { p: '/message/content/parts/0', o: 'append', v: '已完成' },
        { type: 'message_stream_complete', conversation_id: convId },
      ]),
    ],
  });
  b.refreshAttempts = 2;
  b.refreshDelayMs = 5;
  b.getThread = async (id) => ({
    thread: { id, turns: [{ id: 'turn-stream-done', status: 'inProgress', items: [{ id: 'a-stream-done', type: 'agentMessage', text: '流式回答已完成' }] }] },
    meta: { id, title: '历史状态延迟', kind: 'chat', chatSource: 'chatgpt', archived: false, updatedAt: Date.now() },
  });
  const events = [];
  const run = b.startTurn({
    threadId: null,
    draftId: 'draft-stream-done',
    text: '流式完成但历史延迟',
    displayText: '流式完成但历史延迟',
    onEvent: (method, params) => events.push([method, params]),
  });
  await run.readyPromise;
  await run.promise;
  const error = events.find(([method]) => method === 'error');
  assert.equal(error, undefined, 'stream-confirmed completion must not surface a refresh error');
  const completed = events.find(([method]) => method === 'turn/completed');
  assert.equal(completed?.[1]?.turn?.status, 'completed');
  assert.match(completed?.[1]?.turn?.items?.map((item) => item.text || '').join(''), /流式回答已完成/);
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

test('startTurn on an existing conversation fails explicitly when the click produces no send evidence', async () => {
  const existing = '33333333-4444-5555-6666-777777777777';
  const b = makeMockBridge({ convId: existing, sseChunks: [] });
  b._state.path = `/c/${existing}`;
  b.sendClickGraceMs = 20;
  b.sendConfirmTimeoutMs = 90;
  let clicks = 0;
  b.cdpMouseClickPoint = async () => { clicks++; };
  const events = [];
  const run = b.startTurn({
    threadId: existing,
    text: '这条消息不应被误判成已经发送',
    displayText: '这条消息不应被误判成已经发送',
    model: 'auto',
    onEvent: (method, params) => events.push([method, params]),
  });
  await assert.rejects(run.readyPromise, (error) => {
    assert.equal(error.code, 'CHATGPT_SEND_NOT_CONFIRMED');
    assert.match(error.message, /原文仍保留在输入框/);
    return true;
  });
  await run.promise;
  assert.equal(clicks, 1, 'must click Send once before deciding it failed');
  assert.equal(events.some(([method]) => method === 'chat/thread/started'), false);
  assert.equal(events.some(([method]) => method === 'turn/completed'), false);
  assert.equal(b.isRunning(existing), false);
});

test('startTurn presses Enter at most once when the Send click has no request evidence', async () => {
  const existing = '44444444-5555-6666-7777-888888888888';
  const b = makeMockBridge({ convId: existing, sseChunks: [] });
  b._state.path = `/c/${existing}`;
  b.sendClickGraceMs = 0;
  b.sendConfirmTimeoutMs = 180;
  let clicks = 0;
  let enters = 0;
  b.cdpMouseClickPoint = async () => { clicks++; };
  const baseCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('canPressEnter')) return { canPressEnter: true };
    return await baseCall(body);
  };
  const basePress = b.cdpPressKey;
  b.cdpPressKey = async (key, code, vk) => {
    if (key === 'Enter') {
      enters++;
      b._state.clickedSend = true;
    }
    return await basePress(key, code, vk);
  };
  const events = [];
  const run = b.startTurn({
    threadId: existing,
    text: '用 Enter 兜底发送',
    displayText: '用 Enter 兜底发送',
    model: 'auto',
    onEvent: (method, params) => events.push([method, params]),
  });
  const started = await run.readyPromise;
  await run.promise;
  assert.equal(started.conversationId, existing);
  assert.equal(clicks, 1);
  assert.equal(enters, 1);
  assert.ok(events.some(([method, params]) => method === 'turn/completed' && params.turn.status === 'completed'));
});

test('a confirmed ChatGPT request with no stream times out with an explicit failed terminal event', async () => {
  const existing = '55555555-6666-7777-8888-999999999999';
  const b = makeMockBridge({ convId: existing, sseChunks: [] });
  b._state.path = `/c/${existing}`;
  b.sendClickGraceMs = 10;
  b.sendConfirmTimeoutMs = 150;
  b.noStreamTimeoutMs = 10;
  b.streamTimeoutMs = 600;
  let clicks = 0;
  b.cdpMouseClickPoint = async () => { clicks++; b._state.clickedSend = true; b._state.path = `/c/${existing}`; };
  const baseCall = b.callInPage;
  b.callInPage = async (body) => {
    if (body.includes('seenBlocks: cap.seenBlocks')) {
      return { status: 200, error: '', done: false, seenBlocks: 0, text: '' };
    }
    return await baseCall(body);
  };
  const events = [];
  const run = b.startTurn({
    threadId: existing,
    text: '请求已发出但没有回复流',
    displayText: '请求已发出但没有回复流',
    model: 'auto',
    onEvent: (method, params) => events.push([method, params]),
  });
  await run.readyPromise;
  await run.promise;
  assert.equal(clicks, 1);
  const failure = events.find(([method, params]) => method === 'error' && /没有开始回复/.test(params.error.message));
  assert.ok(failure, 'must emit a visible error event');
  const completed = events.find(([method]) => method === 'turn/completed');
  assert.equal(completed?.[1]?.turn?.status, 'failed');
  assert.equal(b.isRunning(existing), false);
});

test('cdpClickElementByJs picks a visible hit-tested point for an editor taller than the viewport', async () => {
  const b = new ChatGptBridge();
  const editor = {
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 500, top: -4100, width: 600, height: 8996, right: 1100, bottom: 4896 }; },
    contains(node) { return node === editor || node?._insideEditor === true; },
  };
  const hitChild = { _insideEditor: true };
  const doc = {
    querySelectorAll() { return [editor]; },
    elementFromPoint() { return hitChild; },
  };
  let clicked = null;
  b.callInPage = async (body) => await new Function('document', 'innerWidth', 'innerHeight', `return (${body})();`)(doc, 1706, 642);
  b.cdpMouseClickPoint = async (x, y) => { clicked = { x, y }; };
  assert.equal(await b.cdpClickElementByJs(`() => document.querySelectorAll('[contenteditable="true"]')[0]`), true);
  assert.ok(clicked.x >= 1 && clicked.x <= 1705);
  assert.ok(clicked.y >= 1 && clicked.y <= 641);
  assert.equal(clicked.x, 800);
  assert.equal(clicked.y, 321);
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

test('startTurn navigates to the canonical project conversation route and accepts an already-open project route', async () => {
  const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const projectRoute = 'g-p-694a0dc618948191926443e9bba4e043-gong-zuo';
  const chunks = [sseLines([{ type: 'message_stream_complete', conversation_id: convId }])];

  const fromHome = makeMockBridge({ convId, sseChunks: chunks });
  fromHome.threadsCache.set(convId, { id: convId, projectRoute: 'g-p-stale-route' });
  const run1 = fromHome.startTurn({
    threadId: convId, text: '继续', displayText: '继续', model: 'auto', powerIndex: 0, projectRoute, onEvent: () => {},
  });
  const started1 = await run1.readyPromise;
  await run1.promise;
  assert.equal(started1.conversationId, convId);
  assert.deepEqual(fromHome._state.navigations, [{
    from: '/',
    to: `/g/${projectRoute}/c/${convId}`,
  }]);
  assert.equal(started1.meta.projectRoute, projectRoute, 'current route must override a stale cached route');

  const alreadyThere = makeMockBridge({ convId, sseChunks: chunks });
  alreadyThere._state.path = `/g/${projectRoute}/c/${convId}`;
  const run2 = alreadyThere.startTurn({
    threadId: convId, text: '继续', displayText: '继续', model: 'auto', powerIndex: 0, projectRoute, onEvent: () => {},
  });
  await run2.readyPromise;
  await run2.promise;
  assert.deepEqual(alreadyThere._state.navigations, [], 'must not navigate away from an equivalent project conversation URL');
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

test('resolveSandboxFile validates paths, scopes to the referenced message, and decodes attachment bytes', async () => {
  const bridge = new ChatGptBridge();
  let captured = '';
  bridge.callInPage = async (body) => {
    captured = body;
    return { name: '2612290931_v1_A_request.md', mime: 'text/markdown', size: 9, base64: Buffer.from('附件内容').toString('base64') };
  };
  for (const bad of ['/mnt/data/../secret.txt', '/mnt/data/a\\b.txt', '/etc/passwd', '/mnt/data/', '']) {
    await assert.rejects(bridge.resolveSandboxFile('c1', 'm1', bad), { code: 'CHATGPT_SANDBOX_INVALID' });
  }
  assert.equal(captured, '', 'invalid paths must be rejected before touching the browser page');

  const file = await bridge.resolveSandboxFile('c1', 'm1', '/mnt/data/2612290931_v1_A_request.md');
  assert.equal(file.name, '2612290931_v1_A_request.md');
  assert.equal(file.mime, 'text/markdown');
  assert.equal(file.size, 12);
  assert.equal(file.bytes.toString('utf8'), '附件内容');
  assert.match(captured, /POCKET_SANDBOX_NOT_REFERENCED/);
  assert.match(captured, /\/backend-api\/conversation\/.*\/interpreter\/download\?download_intent=false&sandbox_path=/);
  assert.match(captured, /const node = detail && detail\.mapping && detail\.mapping\[mid\]/);

  const chinese = await bridge.resolveSandboxFile('c1', 'm1', '/mnt/data/Heart-VLM-项目与实验介绍-2026-12-28.md');
  assert.equal(chinese.bytes.toString('utf8'), '附件内容');
  assert.match(captured, /Heart-VLM-项目与实验介绍-2026-12-28\.md/);

  bridge.callInPage = async () => { throw new Error('POCKET_SANDBOX_NOT_REFERENCED'); };
  await assert.rejects(bridge.resolveSandboxFile('c1', 'm1', '/mnt/data/a.md'), { code: 'CHATGPT_SANDBOX_NOT_REFERENCED', status: 403 });
});
