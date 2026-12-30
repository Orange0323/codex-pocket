'use strict';

const { renderReply, latestQuestions, replyText, readReply, enhanceCodeBlocks, loadDiffRenderer, highlightCodeText } = await import('/markdown.bundle.js?v=chatgpt-native-parity-20261226-1').catch(() => ({}));
(() => {
  const $ = (id) => document.getElementById(id);
  const mobileLayout = matchMedia('(max-width:680px)');
  const selectedThreadKey = 'codex-pocket:selected-thread';
  const viewKindKey = 'codex-pocket:view-kind';
  const chatSidebarPageSize = 30;
  const automaticNode = 'CODEX-Pocket-Auto';
  const nodeLabel = name => name === automaticNode ? '自动优选' : name;
  const themeKey = 'codex-pocket:theme';
  const uiStyleKey = 'codex-pocket:ui-style';
  const appearance = document.documentElement.dataset;
  function renderAppearance() {
    const dark = appearance.theme === 'dark';
    const claude = appearance.uiStyle === 'claude';
    $('ui-style-select').value = appearance.uiStyle;
    const button = $('theme-toggle');
    button.textContent = dark ? '浅色' : '深色';
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? '切换到浅色模式' : '切换到深色模式';
    document.querySelector('meta[name="theme-color"]').content = dark
      ? (claude ? '#1E1B18' : '#191B22')
      : (claude ? '#FAF8F5' : '#F6F7FB');
  }
  const pendingWorkspaceKey = 'codex-pocket:pending-workspace';
  const collapsedSectionsKey = 'codex-pocket:collapsed-sections';
  const postRequestHeaders = { 'X-Pocket-Request': '1' };
  function readCollapsedSections() {
    try {
      const saved = JSON.parse(localStorage.getItem(collapsedSectionsKey) || '[]');
      return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && id.length <= 200) : []);
    } catch { return new Set(); }
  }
  function saveCollapsedSections() {
    try { localStorage.setItem(collapsedSectionsKey, JSON.stringify([...state.collapsedSections])); } catch {}
  }
  function readSavedThreadId() {
    let id = null;
    try { id = sessionStorage.getItem(selectedThreadKey); } catch { /* Fall back to the shared initial choice. */ }
    if (!id) try { id = localStorage.getItem(selectedThreadKey); } catch { /* Storage may be unavailable. */ }
    if (!id || id.length >= 256) return null;
    try { sessionStorage.setItem(selectedThreadKey, id); } catch { /* The current tab can still use the in-memory id. */ }
    return id;
  }
  function rememberSelectedThread(id) {
    try { if (id) sessionStorage.setItem(selectedThreadKey, id); else sessionStorage.removeItem(selectedThreadKey); }
    catch { /* The current tab still keeps its selection in memory. */ }
    try { if (id) localStorage.setItem(selectedThreadKey, id); else localStorage.removeItem(selectedThreadKey); }
    catch { /* Storage may be disabled in a restricted browser. */ }
  }
  function normalizeViewKind(kind) {
    return kind === 'chat' ? 'chat' : kind === 'codex' ? 'codex' : null;
  }
  function readSavedViewKind() {
    let kind = null;
    try { kind = sessionStorage.getItem(viewKindKey); } catch { /* Fall back to the shared choice. */ }
    if (!kind) try { kind = localStorage.getItem(viewKindKey); } catch { /* Storage may be unavailable. */ }
    const normalized = normalizeViewKind(kind);
    if (normalized) try { sessionStorage.setItem(viewKindKey, normalized); } catch { /* The current tab can still use the in-memory kind. */ }
    return { kind: normalized || 'codex', restored: Boolean(normalized) };
  }
  function rememberViewKind(kind) {
    const normalized = normalizeViewKind(kind);
    try { if (normalized) sessionStorage.setItem(viewKindKey, normalized); else sessionStorage.removeItem(viewKindKey); }
    catch { /* The current tab still keeps its view in memory. */ }
    try { if (normalized) localStorage.setItem(viewKindKey, normalized); else localStorage.removeItem(viewKindKey); }
    catch { /* Storage may be disabled in a restricted browser. */ }
  }
  function readPendingWorkspace() {
    try {
      const request = JSON.parse(sessionStorage.getItem(pendingWorkspaceKey) || 'null');
      if (request && typeof request.name === 'string' && request.name.length <= 80 && /^[0-9a-f-]{36}$/i.test(request.requestId)) return { name: request.name, requestId: request.requestId, uncertain: true };
    } catch { /* An interrupted create can still be recovered within this page. */ }
    return null;
  }
  function rememberPendingWorkspace(request) {
    try {
      if (request) sessionStorage.setItem(pendingWorkspaceKey, JSON.stringify({ name: request.name, requestId: request.requestId }));
      else sessionStorage.removeItem(pendingWorkspaceKey);
    } catch { /* Keep the request in memory if browser storage is unavailable. */ }
  }
  const initialViewKind = readSavedViewKind();
  const state = {
    socket: null, authenticated: false, ready: false, backend: { connected: false },
    workspaces: [], threads: [], models: [], requests: new Map(), pending: new Map(),
    chatThreads: [], chatModels: [], chatProjects: [], expandedChatProjects: new Set(), chatLoading: false, chatError: '', chatLoadedAt: 0,
    chatSidebarLimits: new Map(), chatSearchLimits: new Map(),
    thread: null, meta: null, viewKind: initialViewKind.kind, selectedId: readSavedThreadId(), optimistic: [], activeTurnId: null,
    requestSequence: 0, openSequence: 0, reconnectAttempt: 0, reconnectTimer: null,
    loggingOut: false, sending: false, stopBusy: false, creating: false, compacting: new Set(), readOnly: true, account: null,
    defaultPermission: 'read-only', permissionChoice: null, permissionSaving: false, goals: new Map(), goalBusy: false, goalVersions: new Map(),
    skills: [], skillsThreadId: null, skillsLoading: false, skillsError: '', skillsSequence: 0, skillsPromise: null,
    slashItems: [], slashActiveId: '', slashDismissedValue: null,
    weeklyUsage: null, usageLoading: false, usageError: false,
    renderTimer: null, renderAll: false, dirtyItems: new Map(), nodes: new Map(), drafts: new Map(), requestDrafts: new Map(),
    filePreview: false, messageQuestions: false, responding: new Set(), answered: new Set(),
    clash: null, clashFresh: false, clashLoading: false, clashSwitching: false,
    clashSelection: '', clashError: '', clashLoadSequence: 0,
    workspaceManagement: { canCreate: false, creationRoot: '', lastSyncedAt: null },
    workspaceChoice: '', workspacesLoading: false, workspaceLoadMode: 'list', workspaceLoadSequence: 0,
    workspaceError: '', workspaceCreating: false, workspaceCreateError: '',
    workspaceCreatePending: readPendingWorkspace(), workspacesReturnToNew: false,
    attachments: new Map(), uploading: false, filesPath: '', filesThread: null, filesSequence: 0,
    previewSequence: 0, previewFile: null,
    threadLockBusy: false, renamingThreadId: null, ownershipPending: new Set(), ownershipBusy: false,
    sections: [], sectionsSupported: false, collapsedSections: readCollapsedSections(),
    sectionMenuId: '', sectionEditing: null, sectionPickerThread: null, pendingSectionThreadId: null,
    history: { enabled: false }, historySyncing: false, needsHandoff: false, nextHistoryCursor: null, loadingOlder: false, continuing: false, autoContinuing: false,
    sharedBackend: false, openingChatId: null,
    chatPickerView: 'simple', chatPickerOpen: false, chatPowerIndex: 0, chatDraftPowerIndex: 0, chatModelPowerLabels: {},
    chatPlusMenuOpen: false, recognizingVoice: false,
  };
  const quotaTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const quotaPercent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
  let toastTimer;
  let composing = false;
  let lastEscapeAt = 0;
  let olderScrollArmed = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function errorMessage(error, fallback = '暂时无法完成，请稍后再试。') {
    return typeof error?.message === 'string' && error.message ? error.message : fallback;
  }
  function toast(message, isError = false) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').className = `toast${isError ? ' error' : ''}`;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, isError ? 9000 : 4500);
  }
  async function api(path, options = {}) {
    const response = await fetch(path, { mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', ...options,
      headers: { 'Content-Type': 'application/json', ...(options.method === 'POST' ? postRequestHeaders : {}), ...options.headers } });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error?.message || (typeof result.error === 'string' ? result.error : '') || result.message || (response.status === 401 ? '密码不正确，或登录已过期。' : `请求未完成（${response.status}）`));
      error.status = response.status;
      throw error;
    }
    return result;
  }
  function showLogin(message = '') {
    state.authenticated = false;
    state.ready = false;
    clearTimeout(state.reconnectTimer);
    if (state.socket) state.socket.close();
    $('boot-view').hidden = true;
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    $('login-error').textContent = message;
    $('login-error').hidden = !message;
    closeSidebar();
    setComposerTools(false);
    if ($('new-thread-dialog').open) $('new-thread-dialog').close();
    if ($('network-dialog').open) $('network-dialog').close();
    if ($('workspaces-dialog').open) $('workspaces-dialog').close();
    if ($('files-dialog').open) $('files-dialog').close();
    if ($('continue-dialog').open) $('continue-dialog').close();
    if ($('usage-dialog').open) $('usage-dialog').close();
    if ($('goal-dialog').open) $('goal-dialog').close();
    if (!mobileLayout.matches) $('password').focus();
  }
  function showApp() {
    state.authenticated = true;
    $('boot-view').hidden = true;
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    connect();
  }
  function rpc(method, params = {}, timeout = 45000) {
    if (state.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('连接尚未恢复，请稍后再试。'));
    const id = `p-${++state.requestSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        const error = new Error('等待结果超时。任务可能已经开始，请先检查会话；不会自动重发。');
        error.uncertain = true;
        reject(error);
      }, timeout);
      state.pending.set(id, { resolve, reject, timer });
      try { state.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); state.pending.delete(id); reject(error); }
    });
  }
  function rejectPending() {
    for (const request of state.pending.values()) {
      clearTimeout(request.timer);
      const error = new Error('连接中断，请在重连后检查任务状态。消息没有自动重发。');
      error.uncertain = true;
      request.reject(error);
    }
    state.pending.clear();
  }
  function connect() {
    if (!state.authenticated || state.loggingOut || [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.socket?.readyState)) return;
    clearTimeout(state.reconnectTimer);
    state.ready = false;
    state.weeklyUsage = null;
    state.usageLoading = false;
    state.usageError = false;
    updateStatus();
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
    state.socket = socket;
    socket.addEventListener('open', async () => {
      try {
        const data = await rpc('bootstrap');
        if (state.socket !== socket) return;
        applyWorkspaceData(data);
        state.threads = Array.isArray(data.threads) ? data.threads : [];
        state.history = data.history || { enabled: false };
        reconcileSelection({ beforeChatList: true });
        state.models = Array.isArray(data.models) ? data.models : [];
        state.backend = data.backend || { connected: true };
        state.account = data.account || null;
        state.readOnly = data.readOnly !== false;
        state.defaultPermission = data.defaultPermission || (state.readOnly ? 'read-only' : 'workspace-write');
        state.messageQuestions = data.messageQuestions === true;
        state.filePreview = data.filePreview === true;
        state.sharedBackend = data.sharedBackend === true;
        state.requests = new Map((data.pendingRequests || []).map((r) => [String(r.id), r]));
        state.ready = true;
        state.reconnectAttempt = 0;
        renderModels();
        renderThreads();
        renderRequests();
        updateStatus();
        loadWeeklyUsage();
        loadClashStatus();
        if (state.viewKind === 'chat') void loadChatGptThreads({ silent: true });
        if (state.selectedId && state.backend.connected) {
          const savedId = state.selectedId;
          if (!initialViewKind.restored && state.viewKind === 'codex' && !state.threads.some((thread) => thread.id === savedId)) {
            await loadChatGptThreads({ silent: true });
            if (state.socket !== socket || state.selectedId !== savedId || state.viewKind !== 'codex') return;
            if (state.chatThreads.some((thread) => thread.id === savedId)) {
              state.viewKind = 'chat';
              rememberViewKind('chat');
            }
            reconcileSelection();
          }
          if (state.selectedId) openThread(state.selectedId, { reconnect: true });
        }
      } catch (error) {
        if (state.socket !== socket) return;
        state.backend = { connected: false, error: errorMessage(error) };
        updateStatus();
        toast(errorMessage(error), true);
        socket.close();
      }
    });
    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (Object.prototype.hasOwnProperty.call(message, 'id') && !message.method) {
        const request = state.pending.get(message.id);
        if (!request) return;
        state.pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error) {
          const error = new Error(message.error.message || '操作未完成。');
          error.code = message.error.code;
          request.reject(error);
        } else request.resolve(message.result);
        return;
      }
      if (message.method === 'codex/event') handleEvent(message.params?.method, message.params?.params || {});
      else if (message.method === 'codex/request') {
        const request = message.params;
        if (!request || request.id === undefined) return;
        state.requests.set(String(request.id), request);
        renderRequests(); renderThreads(); updateComposer();
        if (request.params?.threadId !== state.selectedId) toast('有一个会话在等待你确认。');
      } else if (message.method === 'request/resolved') {
        const id = String(message.params?.id ?? message.params?.requestId);
        state.requests.delete(id); state.requestDrafts.delete(id);
        renderRequests(); renderThreads(); updateComposer();
      } else if (message.method === 'gateway/status') {
        const wasConnected = state.backend.connected;
        const prevShared = state.sharedBackend;
        state.backend = message.params || { connected: false };
        if (typeof message.params?.sharedBackend === 'boolean') {
          state.sharedBackend = message.params.sharedBackend;
          if (state.sharedBackend && state.needsHandoff) state.needsHandoff = false;
          renderThreads(); updateComposer();
          if (state.sharedBackend !== prevShared && state.selectedId && state.viewKind !== 'chat') openThread(state.selectedId, { reconnect: true });
        }
        if (!state.backend.connected) { state.compacting.clear(); state.requests.clear(); state.requestDrafts.clear(); renderRequests(); renderThreads(); }
        updateStatus();
        if (!wasConnected && state.backend.connected && state.ready) refreshState();
      } else if (message.method === 'threads/changed') {
        state.threads = message.params?.threads || [];
        if (state.viewKind === 'chat') return;
        state.meta = state.threads.find(t => t.id === state.selectedId) || state.meta;
        if (state.sharedBackend && state.selectedId && state.thread?.id === state.selectedId) {
          const authActive = state.meta && 'activeTurnId' in state.meta ? state.meta.activeTurnId : undefined;
          if (authActive !== undefined && authActive !== state.activeTurnId) {
            const localHasPendingSend = state.sending && state.activeTurnId;
            if (!(authActive === null && localHasPendingSend)) {
              state.activeTurnId = authActive;
              if (authActive && !state.thread.turns.some(t => t.id === authActive)) {
                openThread(state.selectedId, { reconnect: true });
                return;
              }
              updateComposer(); scheduleRender();
            }
          }
        }
        if (state.meta?.model && state.meta.id === state.selectedId) {
          const currentModel = $('model-select').value;
          const currentEffort = $('effort-select').value || '';
          const savedModel = state.meta.model || '';
          const savedEffort = state.meta.effort || '';
          if (savedModel !== currentModel || (savedEffort && savedEffort !== currentEffort)) {
            ++preferenceSaveSequence;
            applyThreadPreferences(state.meta);
          }
        }
        renderThreads(); updateTitle(); updateComposer();
      } else if (message.method === 'chat/threads/changed') {
        if (Array.isArray(message.params?.threads)) {
          const incoming = message.params.threads;
          const localDrafts = state.chatThreads.filter((t) => t.draft && !incoming.some((i) => i.id === t.id));
          state.chatThreads = [...incoming, ...localDrafts].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        } else {
          const byId = new Map(state.chatThreads.map((thread) => [thread.id, thread]));
          for (const id of message.params?.removed || []) byId.delete(id);
          for (const thread of message.params?.upsert || []) if (thread?.id) byId.set(thread.id, thread);
          state.chatThreads = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
        if (state.viewKind !== 'chat') return;
        if (state.meta) {
          state.meta = state.chatThreads.find((t) => t.id === state.selectedId) || state.meta;
        }
        renderThreads(); updateTitle(); updateComposer();
      } else if (message.method === 'thread/released') {
        if (state.sharedBackend) return;
        const meta = state.threads.find(t => t.id === message.params?.threadId);
        if (meta) { meta.released = true; meta.webHoldsThread = false; }
        if (state.meta?.id === message.params?.threadId) state.meta = { ...state.meta, released: true, webHoldsThread: false };
        state.compacting.delete(message.params?.threadId);
        if (state.selectedId === message.params?.threadId) { state.needsHandoff = true; state.activeTurnId = null; updateComposer(); }
      } else if (message.method === 'clash/changed') {
        ++state.clashLoadSequence;
        state.clashLoading = false;
        applyClashStatus(message.params);
      } else if (message.method === 'sections/changed') {
        applySectionData(message.params);
        renderThreads();
      } else if (message.method === 'workspaces/changed') {
        ++state.workspaceLoadSequence;
        state.workspacesLoading = false;
        applyWorkspaceData(message.params);
      }
    });
    socket.addEventListener('close', async (event) => {
      if (state.socket !== socket) return;
      state.ready = false;
      state.clashFresh = false;
      state.clashLoading = false;
      ++state.clashLoadSequence;
      ++state.workspaceLoadSequence;
      state.workspacesLoading = false;
      rejectPending();
      updateStatus();
      if (!state.authenticated || state.loggingOut) return;
      // An HTTP 401 during the WebSocket handshake is surfaced as code 1006,
      // so re-check the cookie for every reconnect instead of relying on codes.
      try { const session = await api('/api/session'); if (!session.authenticated) { showLogin('登录已过期，请重新输入访问密码。'); return; } } catch (error) { if (error.status === 401) { showLogin('请重新登录。'); return; } }
      if (!state.authenticated || state.loggingOut || state.socket !== socket) return;
      const delay = Math.min(15000, 1000 * 2 ** Math.min(state.reconnectAttempt++, 4));
      state.reconnectTimer = setTimeout(connect, delay);
    });
    socket.addEventListener('error', () => { /* close owns reconnect; never replay a request. */ });
  }
  async function refreshState() {
    try {
      const data = await rpc('bootstrap');
      applyWorkspaceData(data);
      state.backend = data.backend || state.backend;
      state.threads = data.threads || state.threads;
      state.history = data.history || state.history;
      reconcileSelection();
      state.models = data.models || state.models;
      state.account = data.account || state.account;
      state.defaultPermission = data.defaultPermission || state.defaultPermission;
      state.messageQuestions = data.messageQuestions === true;
      state.filePreview = data.filePreview === true;
      state.sharedBackend = data.sharedBackend === true;
      state.requests = new Map((data.pendingRequests || []).map((r) => [String(r.id), r]));
      renderModels(); renderThreads(); renderRequests(); updateStatus();
      loadWeeklyUsage();
      if (state.selectedId) await openThread(state.selectedId, { reconnect: true });
    } catch (error) { toast(errorMessage(error), true); }
  }
  function canWork() { return state.ready && state.backend.connected && state.account?.loggedIn !== false && state.socket?.readyState === WebSocket.OPEN; }
  async function stopActiveTurn() {
    if (!state.activeTurnId || !canWork() || state.stopBusy) return;
    const threadId = state.selectedId;
    const turnId = state.activeTurnId;
    state.stopBusy = true; updateComposer();
    try {
      await rpc('turn/stop', { threadId, turnId });
      toast('已请求停止，正在等待任务结束。');
    } catch (error) {
      toast(errorMessage(error), true);
    } finally {
      state.stopBusy = false;
      updateComposer();
    }
  }
  function renderUsage() {
    const online = canWork();
    const windows = online && !state.usageError ? state.weeklyUsage?.windows || [] : [];
    const expired = window => window.resetsAt !== null && window.resetsAt * 1000 <= Date.now();
    const remaining = window => expired(window) ? '等待重置数据' : `${quotaPercent.format(window.remainingPercent)}%`;
    const shortWindow = windows.find(window => window.windowMinutes === 5 * 60);
    const weekWindow = windows.find(window => window.windowMinutes === 7 * 24 * 60);
    const first = shortWindow || weekWindow || windows[0];
    $('usage-short-summary').textContent = shortWindow ? `5h ${expired(shortWindow) ? '待更新' : remaining(shortWindow)}` : '5h --';
    $('usage-weekly-summary').textContent = weekWindow ? `本周 ${expired(weekWindow) ? '待更新' : remaining(weekWindow)}` : '本周 --';
    const showReset = (id, window) => {
      const reset = $(id);
      reset.hidden = !window?.resetsAt;
      reset.textContent = reset.hidden ? '' : `${quotaTime.format(window.resetsAt * 1000)} 重置`;
    };
    showReset('usage-short-reset', shortWindow);
    showReset('usage-weekly-reset', weekWindow);
    const resetTitles = [shortWindow, weekWindow].filter(window => window?.resetsAt).map(window => `${window.windowMinutes === 300 ? '5h' : '本周'} ${quotaTime.format(window.resetsAt * 1000)} 重置`);
    $('usage-button').title = resetTitles.length ? `${resetTitles.join('；')}（北京时间）` : `查看 Codex 额度${first ? `，当前 ${remaining(first)}` : ''}`;
    $('usage-refresh').disabled = !online || state.usageLoading;
    if (!$('usage-dialog').open) return;
    $('usage-windows').replaceChildren(...windows.map(window => {
      const row = el('div', 'usage-window');
      const header = el('div', 'usage-window-heading');
      const label = window.windowMinutes === 5 * 60 ? `${window.label} · 5 小时` : window.windowMinutes === 7 * 24 * 60 ? `${window.label} · 每周` : window.label;
      header.append(el('strong', '', label), el('span', '', expired(window) ? remaining(window) : `剩余 ${remaining(window)}`));
      const time = window.resetsAt ? `${quotaTime.format(window.resetsAt * 1000)} 重置` : '暂未返回重置时间';
      row.append(header, el('div', 'usage-window-reset', time));
      return row;
    }));
    $('usage-status').textContent = !online ? 'Codex 未连接。'
      : state.usageLoading ? '正在读取额度…'
      : state.usageError ? '暂时无法读取额度，请稍后刷新。'
          : windows.length ? `更新于 ${quotaTime.format(state.weeklyUsage.fetchedAt)}` : '当前账号暂未返回额度。';
  }
  async function loadWeeklyUsage() {
    if (!canWork() || state.usageLoading) return;
    const socket = state.socket;
    state.usageLoading = true;
    renderUsage();
    try {
      const result = await rpc('usage/weekly', {}, 15000);
      if (state.socket !== socket) return;
      state.weeklyUsage = result;
      state.usageError = false;
    } catch {
      if (state.socket === socket) state.usageError = true;
    } finally {
      if (state.socket === socket) {
        state.usageLoading = false;
        renderUsage();
      }
    }
  }
  function updateStatus() {
    const connected = canWork();
    const socketOpen = state.socket?.readyState === WebSocket.OPEN;
    $('connection-status').className = `status-pill ${connected ? '' : socketOpen && state.ready ? 'offline' : 'connecting'}`;
    $('connection-text').textContent = connected ? '已连接' : socketOpen && state.ready && state.backend.connected && state.account?.loggedIn === false ? '需要登录' : socketOpen && state.ready ? '工作台离线' : '连接中';
    const banner = $('connection-banner');
    banner.hidden = connected;
    banner.textContent = !socketOpen ? '连接暂时中断，正在自动重连。恢复后会同步状态，不会重复发送任务。'
      : !state.ready ? '正在连接家里的工作台…'
        : state.backend.connected && state.account?.loggedIn === false ? '家里的 Codex 尚未登录。请先在家里电脑上登录 Codex，再刷新此页面。'
        : `家里的 Codex 暂时不可用。${state.backend.error ? String(state.backend.error) : '请检查家里电脑上的服务。'}`;
    const account = state.account;
    $('account-status').textContent = !connected ? '等待连接' : account && account.loggedIn === false ? 'Codex 尚未登录' : account?.plan ? `${String(account.plan)} · 在线` : 'Codex 在线';
    $('new-thread').disabled = !connected;
    updateComposer();
    for (const button of $('requests').querySelectorAll('button[type="submit"], button[data-decision]')) button.disabled = !connected || state.responding.has(button.form?.dataset.requestId);
    renderClashPanel();
    renderWorkspacesPanel();
    renderUsage();
  }
  function updateComposer() {
    const compacting = Boolean(state.selectedId && state.compacting.has(state.selectedId));
    const activeTurn = Boolean(state.activeTurnId);
    const chat = state.viewKind === 'chat';
    const openingChat = chat && Boolean(state.selectedId) && state.openingChatId === state.selectedId;
    const busy = activeTurn || state.sending || compacting || openingChat || state.goalBusy || state.permissionSaving || state.autoContinuing || state.ownershipBusy;
    const modelBusy = state.sending || compacting || openingChat || state.goalBusy || state.permissionSaving || state.autoContinuing || state.ownershipBusy || state.creating || state.uploading || state.needsHandoff || (chat && activeTurn);
    const archived = Boolean(state.selectedId && state.meta?.archived);
    const steering = Boolean(state.activeTurnId && !state.needsHandoff && !archived);
    const releasableThread = Boolean(state.selectedId && !chat && state.meta && (state.meta.source === 'desktop' || state.meta.source === 'web'));
    const webHoldsThread = Boolean(releasableThread && state.meta.webHoldsThread);
    const restartThread = Boolean(releasableThread && !webHoldsThread && state.ownershipPending.has(state.selectedId));
    const toggle = $('thread-lock-toggle');
    toggle.hidden = state.sharedBackend || !releasableThread;
    if (state.sharedBackend) {
      $('thread-lock-text').textContent = '与桌面共享';
      toggle.title = '已与桌面和手机共享同一后端，无需切换占用';
    }
    toggle.classList.toggle('pending', restartThread);
    toggle.setAttribute('aria-checked', String(webHoldsThread || restartThread));
    toggle.setAttribute('aria-label', webHoldsThread ? 'Pocket 占用当前线程，点击释放' : restartThread ? '直接接管失败，需要重启 Desktop，点击取消' : '点击尝试直接接管当前线程');
    $('thread-lock-text').textContent = webHoldsThread ? 'Pocket 占用中' : restartThread ? '待重启接管' : '已让给本机';
    toggle.title = webHoldsThread ? '点击释放 Pocket 占用，让本机 Codex 接管此线程' : restartThread ? '已在待重启接管列表，点击取消' : '直接接管当前会话；接不上时再手动重启 Desktop';
    toggle.disabled = !canWork() || busy || state.threadLockBusy || state.continuing || archived;
    $('new-thread').disabled = !canWork() || state.autoContinuing || state.ownershipBusy || state.creating;
    for (const kind of ['codex', 'chat']) $(`${kind}-view-mode`).disabled = !canWork() || state.autoContinuing || state.ownershipBusy;
    const access = state.meta?.permission || (!state.selectedId && state.permissionChoice) || state.defaultPermission;
    $('permission-select').value = access;
    $('permission-select').disabled = !canWork() || busy || state.permissionSaving || state.needsHandoff || archived;
    $('permission-control').hidden = chat;
    $('permission-control').title = '完全访问允许操作家里电脑上的文件、命令和网络；任务运行期间无法切换。';
    $('goal-button').hidden = chat;
    $('goal-button').disabled = !canWork() || state.needsHandoff || state.goalBusy || archived || state.ownershipBusy;
    renderGoal();
    const inputText = $('message-input').value.trim();
    const hasComposerContent = Boolean(inputText || currentAttachments().length);
    const chatQueueReady = chat && Boolean(state.activeTurnId) && !state.sending && hasComposerContent;
    const voiceReady = chat && !steering && !state.sending && !hasComposerContent && !state.activeTurnId;
    $('send-button').disabled = !canWork() || state.needsHandoff || archived || compacting || openingChat || state.autoContinuing || state.ownershipBusy || (!voiceReady && !hasComposerContent) || state.sending || state.goalBusy || state.permissionSaving || state.creating || state.uploading;
    $('send-button').classList.toggle('voice-ready', voiceReady);
    $('send-button').classList.toggle('queue-ready', chatQueueReady);
    $('send-button').setAttribute('aria-label', voiceReady ? '语音对话' : chatQueueReady ? '加入 ChatGPT 排队' : chat ? '发送消息到 ChatGPT' : steering ? '引导当前任务' : '发送消息');
    $('send-button').title = chatQueueReady ? '当前回答结束后自动发送' : chat && state.activeTurnId ? 'ChatGPT 正在回答中，可点停止' : steering ? '发送以引导当前任务' : '发送消息';
    $('message-input').placeholder = chat ? (state.activeTurnId ? '继续输入并发送，会排队在当前回答结束后自动发送…' : '询问 ChatGPT') : steering ? '补充要求或调整方向，消息会引导当前任务…' : compacting ? '正在整理上下文，完成后可继续发送…' : '描述你的想法，或输入 / 使用命令与技能…';
    $('stop-button').hidden = !state.activeTurnId;
    $('stop-button').disabled = !canWork() || state.stopBusy;
    $('model-select').disabled = !canWork() || modelBusy;
    $('chatgpt-model-button').disabled = $('model-select').disabled;
    $('chatgpt-plus-button').disabled = $('attach-button').disabled || $('model-select').disabled;
    if ($('chatgpt-plus-button').disabled) setChatPlusMenu(false);
    for (const option of $('chatgpt-model-menu').querySelectorAll('button')) option.disabled = $('model-select').disabled;
    if ($('model-select').disabled) closeChatModelMenu();
    $('chatgpt-mic-button').disabled = !canWork() || state.sending || Boolean(state.activeTurnId);
    $('chatgpt-mic-button').setAttribute('aria-pressed', String(Boolean(state.recognizingVoice)));
    $('effort-select').disabled = !canWork() || modelBusy;
    $('fast-mode').disabled = !canWork() || modelBusy;
    $('mode-select').disabled = busy;
    $('attach-button').disabled = !canWork() || state.autoContinuing || state.ownershipBusy || state.uploading || compacting || openingChat || state.goalBusy || state.permissionSaving;
    if (state.sharedBackend) state.needsHandoff = false;
    $('handoff-banner').hidden = state.sharedBackend || !state.needsHandoff;
    $('release-banner').hidden = true;
    $('release-desktop').disabled = !canWork() || busy || state.continuing;
    $('continue-desktop').disabled = !canWork() || state.continuing;
    $('load-older').hidden = !state.nextHistoryCursor;
    $('load-older').disabled = state.loadingOlder;
    $('load-older').textContent = state.nextHistoryCursor && chat && /^\d+$/.test(String(state.nextHistoryCursor))
      ? `加载更早记录（还有 ${state.nextHistoryCursor} 轮）`
      : '加载更早记录';
    renderAttachments();
    $('activity').hidden = !busy;
    const guidance = $('composer-guidance');
    if (state.ownershipBusy) {
      guidance.replaceChildren(el('span', '', '正在接管所选会话并重启 Codex Desktop…'));
      guidance.hidden = false;
    } else if (state.autoContinuing) {
      guidance.replaceChildren(el('span', '', '正在继续原会话，完成后即可直接发送…'));
      guidance.hidden = false;
    } else if (openingChat) {
      guidance.replaceChildren(el('span', '', '正在读取 ChatGPT 会话历史，首次打开大对话可能需要几十秒；完成后会缓存。'));
      guidance.hidden = false;
    } else if (compacting) {
      guidance.replaceChildren(el('span', '', '正在整理上下文，完成后可继续发送；不会启动新的模型回合。'));
      guidance.hidden = false;
    } else if (state.activeTurnId || state.sending) {
      guidance.replaceChildren(el('span', '', chat ? 'ChatGPT 正在回答…；发送新消息会排队，回答结束后自动发送。' : '可直接输入来引导当前任务；连按 Esc 两次停止。'), (() => {
        const stop = el('button', 'button secondary', state.stopBusy ? '正在停止…' : '停止当前任务');
        stop.type = 'button';
        stop.disabled = !canWork() || !state.activeTurnId || state.stopBusy;
        stop.addEventListener('click', stopActiveTurn);
        return stop;
      })());
      guidance.hidden = false;
    } else {
      guidance.replaceChildren(); guidance.hidden = true;
    }
    const waiting = [...state.requests.values()].some((r) => r.params?.threadId === state.selectedId);
    $('activity-text').textContent = waiting ? '等待你确认…' : compacting ? '正在整理上下文…' : openingChat ? '正在读取会话历史…' : state.ownershipBusy ? '正在切换会话…' : state.sending ? '正在发送…' : '正在处理…';
    if ($('network-dialog').open) updateClashControls();
    renderOwnershipControls();
    renderSlashMenu();
  }
  function updateComposerInputState() {
    const compacting = Boolean(state.selectedId && state.compacting.has(state.selectedId));
    const chat = state.viewKind === 'chat';
    const openingChat = chat && Boolean(state.selectedId) && state.openingChatId === state.selectedId;
    const archived = Boolean(state.selectedId && state.meta?.archived);
    const steering = Boolean(state.activeTurnId && !state.needsHandoff && !archived);
    const inputText = $('message-input').value.trim();
    const hasComposerContent = Boolean(inputText || currentAttachments().length);
    const chatQueueReady = chat && Boolean(state.activeTurnId) && !state.sending && hasComposerContent;
    const voiceReady = chat && !steering && !state.sending && !hasComposerContent && !state.activeTurnId;
    $('send-button').disabled = !canWork() || state.needsHandoff || archived || compacting || openingChat || state.autoContinuing || state.ownershipBusy || (!voiceReady && !hasComposerContent) || state.sending || state.goalBusy || state.permissionSaving || state.creating || state.uploading;
    $('send-button').classList.toggle('voice-ready', voiceReady);
    $('send-button').classList.toggle('queue-ready', chatQueueReady);
    $('send-button').setAttribute('aria-label', voiceReady ? '语音对话' : chatQueueReady ? '加入 ChatGPT 排队' : chat ? '发送消息到 ChatGPT' : steering ? '引导当前任务' : '发送消息');
    $('send-button').title = chatQueueReady ? '当前回答结束后自动发送' : chat && state.activeTurnId ? 'ChatGPT 正在回答中，可点停止' : steering ? '发送以引导当前任务' : '发送消息';
    renderSlashMenu();
  }
  function slashQueryText(value = $('message-input').value) {
    if (!value.startsWith('/') || /\s/.test(value)) return null;
    return value.slice(1);
  }
  function parseSlashText(value) {
    const match = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?=\s|$)([\s\S]*)$/.exec(value.trim());
    return match ? { name: match[1], rest: match[2].trim() } : null;
  }
  function compactAvailability() {
    if (!canWork()) return { ok: false, reason: '工作台尚未连接，暂时不能压缩上下文。' };
    if (state.viewKind === 'chat' || state.meta?.kind === 'chat') return { ok: false, reason: '聊天模式暂不支持 /compact，请切换到 Codex 会话。' };
    if (!state.selectedId) return { ok: false, reason: '请先打开一个 Codex 会话，再压缩上下文。' };
    if (state.needsHandoff) return { ok: false, reason: '请先继续或接管当前会话，再压缩上下文。' };
    if (state.meta?.archived) return { ok: false, reason: '已归档的会话不能压缩上下文，请先取消归档。' };
    if (state.compacting.has(state.selectedId)) return { ok: false, reason: '正在整理上下文，请等待完成。' };
    if (state.activeTurnId) return { ok: false, reason: '当前对话进行中，完成或停止后才能压缩上下文。' };
    if (state.sending || state.uploading || state.goalBusy || state.permissionSaving || state.creating) return { ok: false, reason: '当前会话正在更新，请稍候再压缩上下文。' };
    if (currentAttachments().length) return { ok: false, reason: '压缩上下文时输入框需为空，请先移除附件。' };
    return { ok: true, reason: '' };
  }
  function skillCommandAvailability() {
    if (!canWork()) return '工作台尚未连接';
    if (state.needsHandoff) return '请先接管当前会话';
    if (state.meta?.archived) return '已归档的会话不能发送消息';
    if (state.compacting.has(state.selectedId)) return '正在整理上下文，请稍候';
    if (state.sending) return '上一条消息正在发送';
    if (state.uploading) return '附件正在上传';
    return '';
  }
  function goalCommandAvailability() {
    if (!canWork()) return '工作台尚未连接';
    if (state.viewKind === 'chat' || state.meta?.kind === 'chat') return '仅 Codex 会话支持 /goal';
    if (!state.selectedId) return '请先打开或创建 Codex 会话';
    if (state.needsHandoff) return '请先接管当前会话';
    if (state.meta?.archived) return '已归档的会话不能设置目标';
    if (state.compacting.has(state.selectedId)) return '正在整理上下文，请稍候';
    if (state.goalBusy) return '目标正在更新';
    return '';
  }
  async function loadSkills(threadId = state.selectedId, { forceReload = false } = {}) {
    if (!threadId || !canWork() || state.viewKind === 'chat' || state.needsHandoff || state.meta?.archived) return;
    if (!forceReload && state.skillsLoading && state.skillsThreadId === threadId) return state.skillsPromise;
    if (!forceReload && state.skillsThreadId === threadId && !state.skillsError) return;
    const sequence = ++state.skillsSequence;
    state.skillsThreadId = threadId;
    state.skillsLoading = true;
    state.skillsError = '';
    renderSlashMenu();
    const work = (async () => {
      try {
        const result = await rpc('skills/list', { threadId, ...(forceReload ? { forceReload: true } : {}) }, 30000);
        if (sequence !== state.skillsSequence || state.selectedId !== threadId) return;
        state.skills = (Array.isArray(result.skills) ? result.skills : []).filter((skill) => skill && typeof skill.id === 'string' && typeof skill.name === 'string');
      } catch (error) {
        if (sequence !== state.skillsSequence || state.selectedId !== threadId) return;
        state.skills = [];
        state.skillsError = errorMessage(error, '技能列表读取失败。');
      } finally {
        if (sequence === state.skillsSequence && state.selectedId === threadId) {
          state.skillsLoading = false;
          state.skillsPromise = null;
          renderSlashMenu();
        }
      }
    })();
    state.skillsPromise = work;
    return work;
  }
  function renderSlashMenu() {
    const menu = $('slash-menu');
    const input = $('message-input');
    const query = slashQueryText(input.value);
    const shouldOpen = query !== null && state.authenticated && state.slashDismissedValue !== input.value;
    if (!shouldOpen) {
      if (menu.hidden && !menu.childElementCount && input.getAttribute('aria-expanded') === 'false' && !input.hasAttribute('aria-activedescendant')) return;
      state.slashItems = [];
      menu.replaceChildren();
      menu.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const compact = compactAvailability();
    const goalReason = goalCommandAvailability();
    const skillReason = skillCommandAvailability();
    const items = [
      { id: 'compact', kind: 'command', command: '/compact', label: 'Compact', description: "Compact this chat's context", disabledReason: compact.reason || '' },
      { id: 'goal', kind: 'command', command: '/goal', label: '持续目标', description: '设置、暂停或清除 Codex 持续目标', disabledReason: goalReason || '' },
      ...state.skills.filter((skill) => skill.name.toLowerCase().includes(query.toLocaleLowerCase()) || (skill.displayName || '').toLocaleLowerCase().includes(query.toLocaleLowerCase()) || (skill.description || '').toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        .map((skill) => ({
          id: `skill:${skill.id}`, kind: 'skill', command: `/${skill.name}`, label: skill.displayName || skill.name,
          description: skill.description || '使用这个 Codex 技能', disabledReason: skillReason || '', skill,
        })),
    ].filter((item) => {
      const needle = query.trim().toLocaleLowerCase();
      if (!needle) return true;
      return `${item.command} ${item.label} ${item.description}`.toLocaleLowerCase().includes(needle);
    });
    if (!items.some((item) => item.id === state.slashActiveId)) state.slashActiveId = items[0]?.id || '';
    state.slashItems = items;
    menu.replaceChildren();
    const header = el('div', 'slash-menu-header');
    header.append(el('span', '', '命令与技能'), el('small', '', state.skillsLoading ? '正在读取技能…' : `${items.length} 项`));
    menu.append(header);
    if (!items.length) menu.append(el('p', 'slash-empty', query ? `没有匹配“/${query}”的命令或技能。` : '没有可用命令。'));
    for (const [index, item] of items.entries()) {
      const active = item.id === state.slashActiveId;
      const option = el('button', `slash-option${active ? ' active' : ''}${item.disabledReason ? ' unavailable' : ''}`);
      option.type = 'button';
      option.id = `slash-option-${index}`;
      option.dataset.slashId = item.id;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(active));
      option.tabIndex = -1;
      option.disabled = Boolean(item.disabledReason);
      if (item.disabledReason) option.title = item.disabledReason;
      const command = el('code', 'slash-option-command', item.command);
      const copy = el('span', 'slash-option-copy');
      copy.append(el('strong', 'slash-option-title', item.label), el('small', 'slash-option-description', item.description));
      if (item.disabledReason) copy.append(el('small', 'slash-option-reason', item.disabledReason));
      option.append(command, copy, el('span', 'slash-option-kind', item.kind === 'skill' ? '技能' : '命令'));
      option.addEventListener('mousedown', (event) => event.preventDefault());
      option.addEventListener('click', () => selectSlashItem(item));
      menu.append(option);
    }
    if (state.skillsError) menu.append(el('p', 'slash-error', state.skillsError));
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    const activeOption = menu.querySelector('.slash-option.active');
    if (activeOption) input.setAttribute('aria-activedescendant', activeOption.id);
    else input.removeAttribute('aria-activedescendant');
  }
  function moveSlashActive(delta) {
    if (!state.slashItems.length) return;
    const current = state.slashItems.findIndex((item) => item.id === state.slashActiveId);
    const next = (Math.max(0, current) + delta + state.slashItems.length) % state.slashItems.length;
    state.slashActiveId = state.slashItems[next].id;
    renderSlashMenu();
    $('slash-menu').querySelector('.slash-option.active')?.scrollIntoView({ block: 'nearest' });
  }
  function dismissSlashMenu() {
    state.slashDismissedValue = $('message-input').value;
    renderSlashMenu();
  }
  async function selectSlashItem(item) {
    if (!item) return;
    if (item.disabledReason) { toast(item.disabledReason, true); return; }
    if (item.id === 'compact') { await runCompactCommand(); return; }
    if (item.id === 'goal') {
      $('message-input').value = '/goal';
      if (state.selectedId) state.drafts.set(state.selectedId, '/goal');
      state.slashDismissedValue = '/goal';
      state.slashActiveId = '';
      resizeInput();
      updateComposer();
      await runGoalCommand('');
      return;
    }
    if (item.kind === 'skill' && item.skill) {
      const value = `/${item.skill.name} `;
      $('message-input').value = value;
      if (state.selectedId) state.drafts.set(state.selectedId, value);
      state.slashDismissedValue = null;
      state.slashActiveId = '';
      resizeInput();
      $('message-input').focus();
      $('message-input').setSelectionRange(value.length, value.length);
      updateComposer();
    }
  }
  function canManageNetwork() {
    // Network recovery remains available when the model service itself is offline.
    return state.authenticated && state.ready && state.socket?.readyState === WebSocket.OPEN;
  }
  function applyWorkspaceData(data) {
    if (!data || typeof data !== 'object') return;
    applySectionData(data);
    if (Array.isArray(data.workspaces)) state.workspaces = data.workspaces.filter((workspace) => workspace && typeof workspace.id === 'string');
    const management = data.workspaceManagement || data.management;
    if (management && typeof management === 'object') state.workspaceManagement = management;
    if (!state.workspaceChoice) state.workspaceChoice = state.workspaces.find((workspace) => workspace.available !== false)?.id || '';
    state.workspaceError = '';
    renderWorkspacesPanel(); renderThreads(); updateTitle();
  }
  function workspaceSource(source) {
    return { configured: '本机配置', codex: 'Codex 项目', remote: '网页创建' }[source] || (source ? String(source) : '本机工作区');
  }
  function renderWorkspaceSelect() {
    const selector = $('workspace-select');
    selector.replaceChildren();
    const placeholder = new Option('请选择可用工作区', ''); placeholder.disabled = true; selector.append(placeholder);
    for (const workspace of state.workspaces) {
      const option = new Option(`${workspace.name}${workspace.available === false ? '（路径不可用）' : ''}`, workspace.id);
      option.disabled = workspace.available === false;
      if (workspace.path) option.title = workspace.path;
      selector.append(option);
    }
    const chosen = state.workspaces.find((workspace) => workspace.id === state.workspaceChoice && workspace.available !== false);
    selector.value = chosen?.id || '';
    $('create-thread-button').disabled = state.creating || !canWork() || !chosen;
    $('workspace-hint').textContent = chosen ? chosen.path || '会话会保存在这个网页工作台中。'
      : state.workspaces.length ? '请选择路径可用的工作区，或进入管理面板创建一个。' : '还没有工作区，可以先创建一个。';
  }
  function renderWorkspaceList() {
    const query = $('workspace-search').value.trim().toLocaleLowerCase();
    const all = state.workspaces;
    const workspaces = all.filter((workspace) => `${workspace.name || ''} ${workspace.path || ''}`.toLocaleLowerCase().includes(query));
    const list = $('workspace-list'); list.replaceChildren();
    const availableCount = all.filter((workspace) => workspace.available !== false).length;
    $('workspace-list-count').textContent = query ? `${workspaces.length} / ${all.length} 个工作区` : `${all.length} 个工作区 · ${availableCount} 个可用`;
    if (!workspaces.length) list.append(el('p', 'node-list-empty', query ? '没有找到匹配的工作区，换个名称或路径试试。' : '还没有工作区。可以刷新同步，或在下方创建一个。'));
    for (const workspace of workspaces) {
      const available = workspace.available !== false;
      const selected = available && workspace.id === state.workspaceChoice;
      const row = el('label', `workspace-option${selected ? ' selected' : ''}${available ? '' : ' unavailable'}`);
      const radio = el('input'); radio.type = 'radio'; radio.name = 'pocket-workspace'; radio.value = workspace.id; radio.checked = selected; radio.disabled = !available;
      const copy = el('span', 'workspace-option-copy');
      const title = el('span', 'workspace-option-title', workspace.name || '未命名工作区');
      title.append(el('span', 'workspace-source', workspaceSource(workspace.source)));
      copy.append(title, el('span', 'workspace-option-path', workspace.path || '路径信息暂不可用'));
      row.append(radio, copy);
      if (!available) row.append(el('span', 'workspace-unavailable-label', '路径不可用'));
      radio.addEventListener('change', () => {
        state.workspaceChoice = workspace.id;
        for (const option of list.children) option.classList.toggle('selected', Boolean(option.querySelector('input')?.checked));
        renderWorkspaceSelect(); updateWorkspaceControls();
      });
      list.append(row);
    }
  }
  function updateWorkspaceControls() {
    const connected = canManageNetwork();
    const management = state.workspaceManagement;
    const pending = state.workspaceCreatePending;
    const busy = state.workspaceCreating;
    $('sync-workspaces').disabled = !connected || state.workspacesLoading || busy;
    $('sync-workspaces').textContent = state.workspacesLoading ? '同步中…' : '刷新同步';
    $('workspace-name').disabled = !management.canCreate || busy;
    $('workspace-name').readOnly = Boolean(pending?.uncertain || pending?.registrationPending);
    if (pending && $('workspace-name').value !== pending.name) $('workspace-name').value = pending.name;
    $('create-workspace-button').disabled = !connected || !management.canCreate || busy;
    $('create-workspace-button').textContent = busy ? (pending?.registrationPending ? '正在登记…' : '正在创建…') : pending?.registrationPending ? '重试登记' : pending?.uncertain ? '确认上次创建' : '创建工作区';
    $('workspace-create-status').textContent = busy ? (pending?.registrationPending ? '正在将已有工作区登记到 Codex 项目库，请稍候。' : '正在家里的电脑上创建，请稍候。')
      : pending?.registrationPending ? '文件夹已创建并选中，但尚未登记到 Codex 项目库。可以重试登记，不会重复创建文件夹。'
        : pending?.uncertain ? '上次创建结果尚未确认。点击“确认上次创建”会核对同一次请求，不会重复创建文件夹。'
        : !management.canCreate ? '尚未开启从网页创建工作区，请在家里电脑上完成设置。' : '';
    $('workspace-create-status').hidden = !$('workspace-create-status').textContent;
    const chosen = state.workspaces.find((workspace) => workspace.id === state.workspaceChoice && workspace.available !== false);
    $('use-workspace').disabled = !chosen || !canWork() || busy;
    $('workspace-selection-note').textContent = chosen ? `新会话将使用：${chosen.name}` : state.workspaceChoice ? '原工作区当前不可用，请选择其他可用工作区。' : '选择一个可用工作区。';
    $('workspace-create-error').textContent = state.workspaceCreateError;
    $('workspace-create-error').hidden = !state.workspaceCreateError;
  }
  function renderWorkspacesPanel() {
    const count = state.workspaces.length;
    const unavailable = state.workspaces.filter((workspace) => workspace.available === false).length;
    $('workspaces-count').textContent = count;
    $('workspaces-sidebar-status').textContent = unavailable ? `${count - unavailable} 个可用 · ${unavailable} 个路径不可用` : count ? `${count} 个项目可选择` : '家里电脑上的项目';
    const management = state.workspaceManagement;
    $('workspace-creation-root').textContent = management.creationRoot || '尚未设置创建位置';
    $('workspace-sync-time').textContent = management.lastSyncedAt ? `同步于 ${formatDate(management.lastSyncedAt)}` : '尚未同步';
    const status = !canManageNetwork() ? '工作台暂时未连接。列表显示上次读取的信息，连接恢复后可刷新同步。'
      : state.workspacesLoading ? (state.workspaceLoadMode === 'sync' ? '正在同步家里电脑上的项目…' : '正在读取工作区…') : '';
    $('workspace-list-status').textContent = status;
    $('workspace-list-status').hidden = !status;
    const error = state.workspaceError || (typeof management.syncError === 'string' ? management.syncError : '');
    $('workspace-list-error').textContent = error;
    $('workspace-list-error').hidden = !error;
    if (state.workspaceCreatePending?.uncertain || state.workspaceCreatePending?.registrationPending) $('workspace-create-section').open = true;
    renderWorkspaceList(); renderWorkspaceSelect(); updateWorkspaceControls();
  }
  async function loadWorkspaces(sync = false) {
    if (!canManageNetwork()) {
      state.workspaceError = '工作台尚未连接，请在连接恢复后刷新。'; renderWorkspacesPanel(); return;
    }
    const sequence = ++state.workspaceLoadSequence;
    state.workspacesLoading = true;
    state.workspaceLoadMode = sync ? 'sync' : 'list';
    state.workspaceError = '';
    renderWorkspacesPanel();
    try {
      const data = await rpc(sync ? 'workspace/sync' : 'workspace/list', {}, 30000);
      if (sequence !== state.workspaceLoadSequence) return;
      applyWorkspaceData(data);
    } catch (error) {
      if (sequence !== state.workspaceLoadSequence) return;
      state.workspaceError = error.uncertain ? '暂时无法确认最新工作区列表，请稍后刷新同步。' : errorMessage(error, '工作区读取失败，请稍后重试。');
    } finally {
      if (sequence === state.workspaceLoadSequence) { state.workspacesLoading = false; renderWorkspacesPanel(); }
    }
  }
  function showWorkspacesDialog(fromNew = false) {
    state.workspacesReturnToNew = fromNew;
    if ($('new-thread-dialog').open) $('new-thread-dialog').close();
    closeSidebar();
    renderWorkspacesPanel();
    $('workspaces-dialog').showModal();
    loadWorkspaces();
  }
  function closeWorkspacesDialog(useSelected = false) {
    const returnToNew = useSelected || state.workspacesReturnToNew;
    state.workspacesReturnToNew = false;
    $('workspaces-dialog').close();
    if (returnToNew && canWork()) showNewThreadDialog();
    else if (useSelected) toast('工作区已选中，连接恢复后可以新建会话。');
  }
  function validateWorkspaceName(name) {
    if (!name || !name.trim()) return '请输入工作区名称。';
    if (name.length > 80) return '名称最多 80 个字符。';
    if (name !== name.trim()) return '名称前后不能有空格，请修改后再创建。';
    if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) return '名称不能包含路径分隔符、控制字符或 \\ / : * ? " < > |。';
    if (name === '.' || name === '..' || name.endsWith('.')) return '名称不能是 . 或 ..，也不能以句点结尾。';
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i.test(name)) return '这个名称由 Windows 保留，请换一个名称。';
    return '';
  }
  async function createWorkspace() {
    if (!canManageNetwork() || !state.workspaceManagement.canCreate || state.workspaceCreating) return;
    const name = $('workspace-name').value;
    const validation = validateWorkspaceName(name);
    if (validation) { state.workspaceCreateError = validation; updateWorkspaceControls(); return; }
    let request = state.workspaceCreatePending;
    if (!request || request.name !== name) request = { name, requestId: crypto.randomUUID(), uncertain: false };
    state.workspaceCreatePending = request;
    rememberPendingWorkspace(request);
    state.workspaceCreating = true;
    state.workspaceCreateError = '';
    ++state.workspaceLoadSequence;
    state.workspacesLoading = false;
    renderWorkspacesPanel();
    try {
      const data = await rpc('workspace/create', { name: request.name, requestId: request.requestId }, 45000);
      if (!data?.workspace?.id) { const error = new Error('创建结果尚未确认，请再次确认同一次请求。'); error.uncertain = true; throw error; }
      applyWorkspaceData(data);
      if (!state.workspaces.some((workspace) => workspace.id === data.workspace.id)) state.workspaces.push(data.workspace);
      state.workspaceChoice = data.workspace.id;
      $('workspace-search').value = '';
      if (typeof data.registrationError === 'string' && data.registrationError) {
        request.uncertain = false;
        request.registrationPending = true;
        state.workspaceCreatePending = request;
        rememberPendingWorkspace(request);
        state.workspaceCreateError = data.registrationError;
        $('workspace-create-section').open = true;
        toast('工作区文件夹已创建并选中；Codex 项目库登记未完成，可以在此重试登记。');
        return;
      }
      state.workspaceCreatePending = null;
      rememberPendingWorkspace(null);
      $('workspace-name').value = '';
      $('workspace-create-section').open = false;
      toast(`已创建并选中工作区：${data.workspace.name}。可以用于新会话。`);
    } catch (error) {
      const uncertain = Boolean(error.uncertain) || /TIMEOUT|CONNECTION_LOST/i.test(String(error.code || ''));
      if (request.registrationPending) {
        state.workspaceCreatePending = request;
        rememberPendingWorkspace(request);
        state.workspaceCreateError = `文件夹已经创建，项目库登记仍未完成。${error.uncertain ? '请连接恢复后重试登记。' : errorMessage(error)}`;
      } else if (uncertain) {
        request.uncertain = true;
        state.workspaceCreatePending = request;
        rememberPendingWorkspace(request);
        state.workspaceCreateError = '连接中断或等待超时，创建结果尚未确认。请连接恢复后确认上次创建，不要重复发起新建。';
      } else {
        state.workspaceCreatePending = null;
        rememberPendingWorkspace(null);
        state.workspaceCreateError = errorMessage(error, '工作区创建失败，请检查名称后重试。');
      }
      if (!$('workspaces-dialog').open) toast(state.workspaceCreateError, true);
    } finally { state.workspaceCreating = false; renderWorkspacesPanel(); }
  }
  function applyClashStatus(data) {
    if (!data || typeof data !== 'object') return;
    const previousCurrent = state.clash?.current;
    const nodes = Array.isArray(data.nodes) ? data.nodes.filter((node) => node && typeof node.name === 'string') : [];
    state.clash = { ...data, nodes };
    state.clashFresh = true;
    state.clashError = '';
    if (!state.clashSelection || state.clashSelection === previousCurrent || !nodes.some((node) => node.name === state.clashSelection)) {
      state.clashSelection = typeof data.current === 'string' ? data.current : '';
    }
    renderClashPanel();
  }
  async function loadClashStatus() {
    if (state.clashSwitching || state.clashLoading) return;
    if (!canManageNetwork()) {
      state.clashFresh = false;
      state.clashError = '工作台尚未连接，请在连接恢复后刷新节点状态。';
      renderClashPanel();
      return;
    }
    const sequence = ++state.clashLoadSequence;
    state.clashLoading = true;
    state.clashError = '';
    renderClashPanel();
    try {
      const data = await rpc('clash/status', {}, 20000);
      if (sequence !== state.clashLoadSequence) return;
      applyClashStatus(data);
    } catch (error) {
      if (sequence !== state.clashLoadSequence) return;
      state.clashFresh = false;
      state.clashError = error.uncertain ? '暂时无法确认节点状态。请检查家里的 Clash 是否打开，再刷新重试。' : errorMessage(error, '无法连接家里的 Clash，请打开 Clash 后刷新。');
    } finally {
      if (sequence === state.clashLoadSequence) { state.clashLoading = false; renderClashPanel(); }
    }
  }
  function showNetworkDialog() {
    closeSidebar();
    $('network-dialog').showModal();
    renderClashPanel();
    loadClashStatus();
  }
  function updateClashControls() {
    const data = state.clash;
    const busy = state.clashLoading || state.clashSwitching;
    const running = Boolean(state.activeTurnId || state.sending || state.compacting.size);
    const available = Boolean(data?.enabled && data?.available && state.clashFresh && canManageNetwork());
    const selectedExists = data?.nodes?.some((node) => node.name === state.clashSelection);
    $('network-dialog').classList.toggle('busy', state.clashSwitching);
    $('refresh-network').disabled = busy || !canManageNetwork();
    $('refresh-network').textContent = state.clashLoading ? '读取中…' : '刷新';
    $('node-search').disabled = state.clashSwitching;
    $('switch-node').disabled = busy || running || !available || !selectedExists || state.clashSelection === data?.current;
    $('switch-node').textContent = state.clashSwitching ? '正在切换…' : '切换节点';
    for (const input of $('node-list').querySelectorAll('input')) input.disabled = busy || !available;
    $('network-warning').classList.toggle('active', running);
    $('network-warning').hidden = !data?.enabled || !data?.available;
    $('network-warning').textContent = running
      ? '当前会话正在运行。请等待任务结束或先停止，再切换节点。'
      : '任务结束或停止后切换，新消息使用所选节点。';
    $('network-selection-note').textContent = state.clashSwitching ? '切换通常需要 5–15 秒，请稍候，无需重复操作。'
      : !available ? '连接恢复并刷新状态后，即可选择节点。'
        : !state.clashSelection ? '选中节点后，点击按钮确认切换。'
          : state.clashSelection === data.current ? '当前已使用这个节点。'
            : `将切换至：${nodeLabel(state.clashSelection)}`;
  }
  function renderClashPanel() {
    const data = state.clash;
    const fresh = state.clashFresh && canManageNetwork() && !state.clashSwitching;
    const automatic = data?.current === automaticNode;
    const auto = automatic ? data.nodes.find(node => node.name === automaticNode) : null;
    const current = auto?.activeNode ? `自动优选 · ${auto.activeNode}` : nodeLabel(data?.current);
    $('network-sidebar-status').textContent = !canManageNetwork() ? '等待工作台连接'
      : state.clashSwitching ? '正在切换节点…'
      : state.clashLoading && !data ? '正在读取节点…'
        : data?.enabled === false ? '尚未启用'
          : data?.available === false ? 'Clash 暂未连接'
            : !fresh && data ? '节点状态待刷新'
              : current || '模型请求出口';
    $('network-current-label').textContent = data?.current && !fresh ? '上次记录的节点' : '当前节点';
    $('network-current-name').textContent = current || (state.clashLoading ? '正在读取…' : data?.enabled === false ? '尚未启用节点选择' : '暂时无法读取');
    let status = '';
    if (!canManageNetwork()) status = '工作台连接暂时不可用，恢复后可刷新节点状态。';
    else if (state.clashSwitching) status = '正在切换并确认新节点，请稍候。';
    else if (data?.enabled === false) status = '节点切换尚未启用。请在家里电脑完成 Clash 连接设置后刷新。';
    else if (data?.available === false) status = '无法连接家里的 Clash。请确认 Clash 已打开并可连接，再刷新状态。';
    else if (state.clashLoading && !data) status = '正在读取家里电脑上已有的节点…';
    else if (data && !fresh) status = '显示的是上次读取的状态，切换前请先刷新确认。';
    $('network-status').textContent = status;
    $('network-status').hidden = !status;
    const message = state.clashError || (typeof data?.error === 'string' ? data.error : '');
    $('network-error').textContent = message;
    $('network-error').hidden = !message;
    $('network-picker').hidden = !data?.enabled || !data?.available;
    renderClashNodes();
    updateClashControls();
  }
  function renderClashNodes() {
    const data = state.clash;
    const query = $('node-search').value.trim().toLocaleLowerCase();
    const allNodes = data?.nodes || [];
    const nodes = allNodes.filter((node) => (node.name + ' ' + nodeLabel(node.name)).toLocaleLowerCase().includes(query));
    const list = $('node-list');
    list.replaceChildren();
    $('node-count').textContent = query ? `${nodes.length} / ${allNodes.length}` : String(allNodes.length);
    if (!nodes.length) list.append(el('p', 'node-list-empty', query ? '没有找到匹配的节点，换个关键词试试。' : '暂时没有可选节点。请在家里的 Clash 中确认节点已加载。'));
    for (const node of nodes) {
      const label = el('label', `node-option${node.name === state.clashSelection ? ' selected' : ''}`);
      const radio = el('input'); radio.type = 'radio'; radio.name = 'pocket-network-node'; radio.value = node.name; radio.checked = node.name === state.clashSelection;
      const copy = el('span', 'node-option-copy');
      const automatic = node.name === automaticNode;
      copy.append(el('span', 'node-option-name', nodeLabel(node.name)));
      if (automatic) copy.append(el('span', 'node-option-type', `新加坡、日本、台湾 · ${node.candidateCount} 个候选`));
      else if (node.type) copy.append(el('span', 'node-option-type', node.type));
      const meta = el('span', 'node-option-meta');
      const delay = Number(node.delay);
      const latency = automatic ? node.activeNode || '等待测速' : node.alive === false ? '最近检测未连通' : Number.isFinite(delay) && delay > 0 ? `${Math.round(delay)} ms` : '暂无测速记录';
      meta.append(el('span', `node-option-delay${node.alive === false ? ' unavailable' : ''}`, latency));
      if (node.name === data.current) meta.append(el('span', 'node-current-badge', state.clashFresh && !state.clashSwitching ? '正在使用' : '上次使用'));
      label.append(radio, copy, meta);
      radio.addEventListener('change', () => {
        state.clashSelection = node.name;
        for (const option of list.children) option.classList.toggle('selected', Boolean(option.querySelector('input')?.checked));
        updateClashControls();
      });
      list.append(label);
    }
  }
  async function switchClashNode() {
    const name = state.clashSelection;
    if (state.clashSwitching || state.clashLoading || state.activeTurnId || state.sending || !state.clashFresh || !canManageNetwork() || !state.clash?.enabled || !state.clash.available || !state.clash.nodes.some((node) => node.name === name) || name === state.clash.current) return;
    ++state.clashLoadSequence;
    state.clashLoading = false;
    state.clashSwitching = true;
    state.clashError = '';
    renderClashPanel();
    try {
      const result = await rpc('clash/select', { name }, 30000);
      applyClashStatus(result);
      if (!result?.available || result.current !== name) {
        state.clashSelection = name;
        throw new Error(result?.error || '尚未确认使用所选节点，请刷新状态后再试。');
      }
      state.clashSelection = result.current;
      toast(`已切换到：${nodeLabel(result.current)}`);
    } catch (error) {
      // Keep the user's explicit choice without presenting it as the active node.
      state.clashSelection = name;
      if (error.code !== 'CLASH_TASK_ACTIVE') state.clashFresh = false;
      state.clashError = error.code === 'CLASH_TASK_ACTIVE' ? '还有任务或审批正在进行。请等任务结束或停止后，再切换节点。' : error.uncertain ? '连接中断或等待超时，切换结果尚未确认。请刷新状态后再操作。' : errorMessage(error, '节点切换未完成，请刷新状态后重试。');
      if (!$('network-dialog').open) toast(state.clashError, true);
    } finally {
      state.clashSwitching = false;
      renderClashPanel();
    }
  }
  function formatDate(value) {
    if (!value) return '';
    const timestamp = typeof value === 'number' && value < 1e12 ? value * 1000 : value;
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    const sameDay = date.toDateString() === new Date().toDateString();
    return date.toLocaleString('zh-CN', sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' });
  }
  function reconcileSelection({ beforeChatList = false } = {}) {
    if (!state.selectedId || state.threads.some((thread) => thread.id === state.selectedId) || state.chatThreads.some((thread) => thread.id === state.selectedId)) return;
    if (beforeChatList && !initialViewKind.restored && state.viewKind === 'codex') return;
    if (state.viewKind === 'chat') return;
    resetSelection();
    updateTitle(); renderMessages(true);
  }
  function resetSelection() {
    ++state.openSequence;
    ++state.skillsSequence;
    state.selectedId = null;
    state.openingChatId = null;
    state.thread = null;
    state.meta = null;
    state.needsHandoff = false; state.nextHistoryCursor = null;
    state.activeTurnId = null;
    state.skills = []; state.skillsThreadId = null; state.skillsLoading = false; state.skillsError = ''; state.skillsPromise = null;
    state.slashItems = []; state.slashActiveId = ''; state.slashDismissedValue = null;
    state.nodes.clear();
    rememberSelectedThread(null);
  }
  function selectedChatModel() {
    return $('model-select').value || state.meta?.model || 'auto';
  }
  async function loadChatGptThreads({ silent = false } = {}) {
    if (state.chatLoading || !state.authenticated || state.socket?.readyState !== WebSocket.OPEN) return false;
    state.chatLoading = true;
    if (!silent) { state.chatError = ''; renderThreads(); }
    try {
      const result = await rpc('chatgpt/list', { fresh: !silent }, 60000);
      const drafts = state.chatThreads.filter((t) => t.draft && (t.id === state.selectedId));
      state.chatThreads = [...(result.threads || []), ...drafts.filter((d) => !(result.threads || []).some((t) => t.id === d.id))];
      state.chatModels = Array.isArray(result.models) && result.models.length ? result.models : state.chatModels;
      state.chatProjects = Array.isArray(result.projects) ? result.projects : state.chatProjects;
      state.chatLoadedAt = Date.now();
      state.chatError = '';
      return true;
    } catch (error) {
      state.chatError = errorMessage(error);
      if (!silent) toast(state.chatError, true);
      return false;
    } finally {
      state.chatLoading = false;
      if (state.viewKind === 'chat') {
        renderModels();
        renderThreads();
        updateComposer();
      }
    }
  }
  function blockWhileAutoContinuing() {
    if (state.ownershipBusy) {
      toast('正在切换会话并重启 Desktop，请稍候。');
      return true;
    }
    if (!state.autoContinuing) return false;
    toast('正在继续当前会话，请稍候。');
    return true;
  }
  function setAutoContinuing(active) {
    state.autoContinuing = active;
    renderThreads();
    updateComposer();
  }
  function showEmptyConversation(kind, newChat = false) {
    if (blockWhileAutoContinuing()) return;
    state.drafts.set(state.selectedId || `draft:${state.viewKind}`, $('message-input').value);
    resetSelection();
    state.viewKind = kind;
    rememberViewKind(kind);
    $('message-input').value = newChat ? '' : state.drafts.get(`draft:${kind}`) || '';
    renderModels();
    updateTitle(); renderThreads(); renderMessages(true); renderRequests(); resizeInput(); updateComposer();
    if (kind === 'chat' && (!state.chatLoadedAt || Date.now() - state.chatLoadedAt > 20_000)) loadChatGptThreads({ silent: true });
    if (kind === 'chat' && !mobileLayout.matches) $('message-input').focus();
  }
  function setModeMenu(open) {
    const menu = $('mode-menu');
    if (!menu) return;
    menu.hidden = !open;
    $('mode-switcher').setAttribute('aria-expanded', String(open));
    $('mode-switcher').classList.toggle('open', open);
  }
  function startNewConversation() {
    if (state.viewKind === 'codex') return showNewThreadDialog();
    showEmptyConversation('chat', true);
    closeSidebar();
    if (!mobileLayout.matches) $('message-input').focus();
  }
  function applySectionData(data) {
    if (!data || typeof data !== 'object') return;
    if (Array.isArray(data.sections)) {
      state.sections = data.sections
        .filter(section => section && typeof section.id === 'string' && typeof section.name === 'string')
        .map(section => ({ id: section.id, name: section.name, appearance: section.appearance || null }));
      const byId = new Map(state.sections.map(section => [section.id, section]));
      for (const thread of state.threads) {
        const section = thread.section?.id ? byId.get(thread.section.id) : null;
        if (section) thread.section = { ...thread.section, name: section.name, appearance: section.appearance };
      }
      if (state.meta?.section?.id) {
        const section = byId.get(state.meta.section.id);
        if (section) state.meta.section = { ...state.meta.section, name: section.name, appearance: section.appearance };
      }
    }
    if (typeof data.sectionsSupported === 'boolean') state.sectionsSupported = data.sectionsSupported;
  }
  function expandSectionForThread(thread) {
    const id = thread?.section?.id || thread?.sectionId || state.meta?.section?.id || null;
    if (id && state.collapsedSections.delete(id)) saveCollapsedSections();
  }
  function sectionForThread(thread) {
    const id = thread?.section?.id || thread?.sectionId || null;
    return id ? state.sections.find(section => section.id === id) || null : null;
  }
  function sectionDisplayName(section) {
    return section.name === 'Pinned' ? '置顶' : section.name;
  }
  function renderThreadRow(thread, chat) {
    if (state.renamingThreadId === thread.id) return threadRenameRow(thread);
    const button = el('button', `thread-button${thread.id === state.selectedId ? ' active' : ''}`);
    button.type = 'button';
    button.disabled = state.autoContinuing || state.ownershipBusy;
    button.setAttribute('aria-current', thread.id === state.selectedId ? 'page' : 'false');
    const body = el('span', 'thread-button-body');
    const name = el('span', 'thread-name', thread.title || '新会话');
    if (chat) name.title = name.textContent;
    body.append(name);
    if (!chat) {
      const workspace = state.workspaces.find((w) => w.id === thread.workspaceId);
      const secondary = [thread.source === 'desktop' ? '桌面' : thread.continuedFrom ? '网页续聊' : '网页', workspace?.name, formatDate(thread.updatedAt)].filter(Boolean).join(' · ');
      body.append(el('span', 'thread-time', secondary));
    }
    button.append(body);
    const count = [...state.requests.values()].filter((r) => r.params?.threadId === thread.id).length;
    if (count) { const badge = el('span', 'pending-count', count); badge.title = `${count} 项待确认`; button.append(badge); }
    button.addEventListener('click', () => openThread(thread.id));
    const row = el('div', 'thread-row');
    const rename = el('button', 'thread-action thread-rename', '改名');
    rename.type = 'button';
    rename.disabled = state.autoContinuing || state.ownershipBusy;
    rename.title = `重命名 ${thread.title || '新会话'}`;
    rename.setAttribute('aria-label', rename.title);
    rename.addEventListener('click', event => {
      event.stopPropagation();
      state.renamingThreadId = thread.id;
      renderThreads();
      requestAnimationFrame(() => {
        const input = $('thread-list').querySelector('.thread-rename-input');
        input?.focus();
        input?.select();
      });
    });
    if (!chat) {
      const archive = el('button', 'thread-action thread-archive', thread.archived ? '还原' : '归档');
      archive.type = 'button';
      archive.disabled = state.autoContinuing || state.ownershipBusy;
      archive.title = thread.archived ? `取消归档 ${thread.title || '新会话'}` : `归档 ${thread.title || '新会话'}`;
      archive.setAttribute('aria-label', archive.title);
      archive.addEventListener('click', async event => {
        event.stopPropagation();
        await toggleArchive(thread);
      });
      const ownership = el('button', `ownership-toggle ${threadOwnershipState(thread)}`);
      ownership.type = 'button';
      ownership.setAttribute('role', 'switch');
      ownership.setAttribute('aria-checked', String(threadOwnershipState(thread) !== 'off'));
      ownership.setAttribute('aria-label', `${thread.title || '新会话'} 的 Pocket 占用开关`);
      ownership.title = threadOwnershipState(thread) === 'held' ? 'Pocket 占用中，点击释放给本机'
        : threadOwnershipState(thread) === 'pending' ? '直接接管未成功，待重启 Desktop 时接管；点击取消'
          : '点击直接接管；若接不上会标记为待重启';
      ownership.disabled = state.autoContinuing || state.ownershipBusy || thread.archived;
      const ownershipTrack = el('span', 'ownership-track');
      ownershipTrack.append(el('span', 'ownership-thumb'));
      ownership.append(ownershipTrack);
      ownership.addEventListener('click', event => {
        event.stopPropagation();
        toggleThreadOwnership(thread);
      });
      ownership.hidden = state.sharedBackend;
      const sectionButton = el('button', 'thread-action thread-section-move', '▤');
      sectionButton.type = 'button';
      sectionButton.disabled = state.autoContinuing || state.ownershipBusy || !state.sectionsSupported;
      sectionButton.hidden = !state.sectionsSupported;
      sectionButton.title = `移动到分区：${thread.title || '新会话'}`;
      sectionButton.setAttribute('aria-label', sectionButton.title);
      sectionButton.addEventListener('click', event => { event.stopPropagation(); openSectionPicker(thread); });
      row.append(button, ownership, rename, archive, sectionButton);
    } else {
      const archive = el('button', 'thread-action thread-archive', thread.archived ? '还原' : '归档');
      archive.type = 'button';
      archive.disabled = state.autoContinuing || state.ownershipBusy || thread.draft;
      archive.title = thread.archived ? `取消归档 ${thread.title || '对话'}` : `归档 ${thread.title || '对话'}`;
      archive.setAttribute('aria-label', archive.title);
      archive.addEventListener('click', async (event) => { event.stopPropagation(); await toggleArchive(thread); });
      const actions = el('button', 'thread-action chat-thread-more', '⋯');
      actions.type = 'button';
      actions.title = `会话操作：${name.textContent}`;
      actions.setAttribute('aria-label', actions.title);
      const popover = el('div', 'chat-thread-actions');
      popover.setAttribute('popover', 'auto');
      popover.setAttribute('role', 'group');
      popover.setAttribute('aria-label', actions.title);
      archive.classList.remove('thread-action');
      rename.classList.remove('thread-action');
      popover.append(rename, archive);
      actions.popoverTargetElement = popover;
      popover.addEventListener('beforetoggle', (event) => {
        if (event.newState !== 'open') return;
        const bounds = actions.getBoundingClientRect();
        const fitsBelow = window.innerHeight - bounds.bottom >= 96;
        popover.style.left = `${Math.max(8, bounds.right - 136)}px`;
        popover.style.top = fitsBelow ? `${bounds.bottom + 4}px` : 'auto';
        popover.style.bottom = fitsBelow ? 'auto' : `${window.innerHeight - bounds.top + 4}px`;
      });
      popover.addEventListener('click', (event) => {
        if (event.target.closest('button') && popover.matches(':popover-open')) popover.hidePopover();
      }, { capture: true });
      row.append(button, actions, popover);
    }
    return row;
  }
  function renderThreadSection(section, rows, { canManage = true, index = 0, total = 1, searching = false } = {}) {
    const collapsed = state.collapsedSections.has(section.id) && !rows.some(thread => thread.id === state.renamingThreadId);
    const displayName = sectionDisplayName(section);
    const node = el('section', 'thread-section');
    node.dataset.sectionId = section.id;
    const head = el('div', `thread-section-head${state.sectionMenuId === section.id ? ' menu-open' : ''}`);
    const toggle = el('button', 'thread-section-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', `${collapsed ? '展开' : '折叠'}分区 ${displayName}`);
    toggle.append(el('span', 'section-chevron', collapsed ? '▸' : '▾'));
    toggle.append(el('span', 'section-name', displayName));
    toggle.append(el('span', 'section-count', String(rows.length)));
    toggle.addEventListener('click', () => toggleSectionCollapsed(section.id));
    head.append(toggle);
    if (canManage) {
      const rename = el('button', 'section-action section-rename', '✎');
      rename.type = 'button';
      rename.title = `重命名分区 ${section.name}`;
      rename.setAttribute('aria-label', rename.title);
      rename.addEventListener('click', event => { event.stopPropagation(); state.sectionMenuId = ''; openSectionDialog(section); });
      const more = el('button', 'section-action section-more', '⋯');
      more.type = 'button';
      more.title = `分区操作 ${section.name}`;
      more.setAttribute('aria-label', more.title);
      more.addEventListener('click', event => {
        event.stopPropagation();
        state.sectionMenuId = state.sectionMenuId === section.id ? '' : section.id;
        renderThreads();
      });
      head.append(rename, more);
      if (state.sectionMenuId === section.id) {
        const menu = el('div', 'section-menu');
        menu.setAttribute('role', 'menu');
        const addAction = (className, label, action, disabled = false) => {
          const item = el('button', className, label);
          item.type = 'button';
          item.setAttribute('role', 'menuitem');
          item.disabled = disabled;
          item.addEventListener('click', event => { event.stopPropagation(); action(); });
          menu.append(item);
        };
        addAction('section-menu-up', '上移', () => moveSection(section.id, -1), index <= 0);
        addAction('section-menu-down', '下移', () => moveSection(section.id, 1), index >= total - 1);
        addAction('section-menu-rename', '重命名', () => { state.sectionMenuId = ''; openSectionDialog(section); });
        addAction('section-menu-delete danger', '删除分区', () => { state.sectionMenuId = ''; deleteSection(section); });
        head.append(menu);
      }
    }
    node.append(head);
    if (!collapsed) {
      const body = el('div', 'thread-section-body');
      if (rows.length) for (const thread of rows) body.append(renderThreadRow(thread, false));
      else if (!searching) body.append(el('p', 'section-empty', '此分区还没有会话'));
      node.append(body);
    }
    return node;
  }
  function toggleSectionCollapsed(id) {
    if (state.collapsedSections.has(id)) state.collapsedSections.delete(id);
    else state.collapsedSections.add(id);
    saveCollapsedSections();
    renderThreads();
  }
  function openSectionDialog(section = null) {
    state.sectionEditing = section?.id || null;
    $('section-dialog-title').textContent = section ? '重命名分区' : '新建分区';
    $('section-name').value = section?.name || '';
    $('section-error').hidden = true;
    $('section-save').disabled = false;
    $('section-dialog').showModal();
    requestAnimationFrame(() => { $('section-name').focus(); $('section-name').select(); });
  }
  function closeSectionDialog() {
    state.sectionEditing = null;
    state.pendingSectionThreadId = null;
    $('section-dialog').close();
  }
  function closeSectionPicker() {
    state.sectionPickerThread = null;
    $('section-picker-dialog').close();
  }
  async function submitSectionForm(event) {
    event.preventDefault();
    const name = $('section-name').value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    const error = $('section-error');
    error.hidden = true;
    if (!name || name.length > 80) { error.textContent = '分区名称需为 1 到 80 个字符。'; error.hidden = false; return; }
    const editing = state.sectionEditing;
    const save = $('section-save');
    save.disabled = true;
    try {
      if (editing) {
        const result = await rpc('sections/update', { sectionId: editing, name });
        const updated = result.section || { id: editing, name };
        state.sections = state.sections.map(section => section.id === editing ? { ...section, ...updated } : section);
        for (const thread of state.threads) if (thread.section?.id === editing) thread.section = { ...thread.section, name: updated.name };
        if (state.meta?.section?.id === editing) state.meta.section = { ...state.meta.section, name: updated.name };
        toast('已重命名分区。');
      } else {
        const result = await rpc('sections/create', { name });
        const created = result.section;
        state.sections = [...state.sections, created];
        state.sectionsSupported = true;
        if (state.pendingSectionThreadId) {
          const threadId = state.pendingSectionThreadId;
          state.pendingSectionThreadId = null;
          try {
            await rpc('thread/section/move', { threadId, sectionId: created.id });
            const thread = state.threads.find(item => item.id === threadId);
            if (thread) thread.section = { id: created.id, name: created.name };
            if (state.meta?.id === threadId) state.meta.section = { id: created.id, name: created.name };
            state.collapsedSections.delete(created.id);
            saveCollapsedSections();
          } catch (moveError) { toast(errorMessage(moveError), true); }
        }
        toast('已新建分区。');
      }
      $('section-dialog').close();
      renderThreads();
    } catch (submitError) {
      error.textContent = errorMessage(submitError);
      error.hidden = false;
    } finally { save.disabled = false; }
  }
  function openSectionPicker(thread) {
    state.sectionPickerThread = thread.id;
    $('section-picker-thread').textContent = thread.title || '新会话';
    $('section-picker-error').hidden = true;
    const list = $('section-picker-list');
    list.replaceChildren();
    const selectable = state.sections.filter(section => section.name !== 'Pinned');
    const currentId = thread.section?.id || thread.sectionId || '';
    const addOption = (value, label) => {
      const option = el('label', 'section-pick-option');
      const input = el('input');
      input.type = 'radio'; input.name = 'section-target'; input.value = value;
      input.checked = value === currentId || (!currentId && value === '');
      option.append(input, el('span', '', label));
      list.append(option);
    };
    for (const section of selectable) addOption(section.id, section.name);
    addOption('', '未分区');
    $('section-picker-empty').hidden = selectable.length > 0;
    $('section-picker-save').disabled = selectable.length === 0;
    $('section-picker-dialog').showModal();
    requestAnimationFrame(() => { list.querySelector('input:checked')?.focus(); });
  }
  async function submitSectionPicker(event) {
    event.preventDefault();
    const threadId = state.sectionPickerThread;
    const selected = $('section-picker-list').querySelector('input[name="section-target"]:checked');
    if (!threadId || !selected) return;
    const sectionId = selected.value || null;
    const section = sectionId ? state.sections.find(item => item.id === sectionId) || null : null;
    const error = $('section-picker-error');
    error.hidden = true;
    const save = $('section-picker-save');
    save.disabled = true;
    try {
      await rpc('thread/section/move', { threadId, sectionId });
      const thread = state.threads.find(item => item.id === threadId);
      if (thread) thread.section = section ? { id: section.id, name: section.name } : null;
      if (state.meta?.id === threadId) state.meta.section = section ? { id: section.id, name: section.name } : null;
      if (sectionId) { state.collapsedSections.delete(sectionId); saveCollapsedSections(); }
      state.sectionPickerThread = null;
      $('section-picker-dialog').close();
      renderThreads();
      toast(section ? '已移动到分区。' : '已移出分区。');
    } catch (moveError) {
      error.textContent = errorMessage(moveError);
      error.hidden = false;
    } finally { save.disabled = false; }
  }
  async function moveSection(id, direction) {
    const previous = state.sections;
    const next = [...state.sections];
    const custom = next.filter(section => section.name !== 'Pinned');
    const index = custom.findIndex(section => section.id === id);
    const neighbor = custom[index + direction];
    if (!neighbor) return;
    const a = next.findIndex(section => section.id === id), b = next.findIndex(section => section.id === neighbor.id);
    [next[a], next[b]] = [next[b], next[a]];
    state.sections = next;
    state.sectionMenuId = '';
    renderThreads();
    try {
      const result = await rpc('sections/reorder', { sectionIds: next.map(section => section.id) });
      if (Array.isArray(result.sections)) state.sections = result.sections;
      renderThreads();
    } catch (error) {
      state.sections = previous;
      toast(errorMessage(error), true);
      renderThreads();
    }
  }
  async function deleteSection(section) {
    if (!window.confirm(`删除分区「${section.name}」？分区内的会话会保留并移到未分区。`)) return;
    try {
      await rpc('sections/delete', { sectionId: section.id });
      state.sections = state.sections.filter(item => item.id !== section.id);
      for (const thread of state.threads) if (thread.section?.id === section.id) thread.section = null;
      if (state.meta?.section?.id === section.id) state.meta.section = null;
      state.collapsedSections.delete(section.id);
      saveCollapsedSections();
      state.sectionMenuId = '';
      renderThreads();
      toast('已删除分区，会话已移到未分区。');
    } catch (error) { toast(errorMessage(error), true); }
  }
  function chatProjectForThread(thread) {
    return thread?.gizmoId ? state.chatProjects.find((project) => project.id === thread.gizmoId) || null : null;
  }
  function toggleChatProject(projectId) {
    if (state.expandedChatProjects.has(projectId)) state.expandedChatProjects.delete(projectId);
    else state.expandedChatProjects.add(projectId);
    renderThreads();
  }
  function renderChatThreadRows(container, rows, key, { searching = false, auto = false } = {}) {
    const limits = searching ? state.chatSearchLimits : state.chatSidebarLimits;
    let end = Math.min(rows.length, limits.get(key) || chatSidebarPageSize);
    for (const thread of rows.slice(0, end)) container.append(renderThreadRow(thread, true));
    if (end === rows.length) return;

    const selectedIndex = rows.findIndex(thread => thread.id === state.selectedId);
    const selectedRow = selectedIndex >= end ? renderThreadRow(rows[selectedIndex], true) : null;
    if (selectedRow) container.append(selectedRow);
    const more = el('button', 'text-button chat-threads-more', '显示更多会话');
    more.type = 'button';
    if (auto) more.dataset.autoLoad = '';
    more.addEventListener('click', () => {
      const nextEnd = Math.min(rows.length, end + chatSidebarPageSize);
      if (selectedIndex < nextEnd) selectedRow?.remove();
      const batch = document.createDocumentFragment();
      for (const thread of rows.slice(end, nextEnd)) batch.append(renderThreadRow(thread, true));
      const firstButton = batch.querySelector('button');
      (selectedRow?.isConnected ? selectedRow : more).before(batch);
      end = nextEnd;
      limits.set(key, end);
      if (document.activeElement === more) firstButton?.focus({ preventScroll: true });
      if (end === rows.length) more.remove();
    });
    container.append(more);
  }
  function renderChatProjectSection(project, rows, { searching = false } = {}) {
    const collapsed = !searching && !state.expandedChatProjects.has(project.id);
    const node = el('section', 'chat-project-section');
    node.dataset.chatProjectId = project.id;
    const toggle = el('button', 'chat-project-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', `${collapsed ? '展开' : '折叠'}项目 ${project.name || '未命名项目'}`);
    toggle.title = project.description || project.name || '项目';
    toggle.append(
      el('span', 'chat-project-chevron', collapsed ? '▸' : '▾'),
      el('span', 'chat-project-name', project.name || '未命名项目'),
      el('span', 'chat-project-count', String(rows.length)),
    );
    toggle.addEventListener('click', () => toggleChatProject(project.id));
    node.append(toggle);
    if (!collapsed) {
      const body = el('div', 'chat-project-body');
      if (rows.length) {
        renderChatThreadRows(body, rows, `project:${project.id}`, { searching });
      } else {
        body.append(el('p', 'chat-project-empty', searching ? '没有匹配的聊天。' : '这个项目里还没有已加载的聊天。'));
      }
      node.append(body);
    }
    return node;
  }
  function renderChatThreadGroups(list, threads, query, sourceThreads) {
    const projects = Array.isArray(state.chatProjects) ? state.chatProjects : [];
    if (!projects.length) return false;
    const grouped = new Map(projects.map((project) => [project.id, []]));
    const ungrouped = [];
    for (const thread of threads) {
      if (thread.gizmoId && grouped.has(thread.gizmoId)) grouped.get(thread.gizmoId).push(thread);
      else ungrouped.push(thread);
    }
    const needle = query.toLocaleLowerCase();
    const sections = [];
    for (const project of projects) {
      const projectText = `${project.name || ''} ${project.description || ''}`.toLocaleLowerCase();
      const nameMatches = Boolean(needle) && projectText.includes(needle);
      let rows = grouped.get(project.id) || [];
      if (needle && nameMatches && !rows.length) {
        rows = sourceThreads.filter((thread) => thread.kind === 'chat' && !thread.archived && thread.gizmoId === project.id);
      }
      if (needle && !nameMatches && !rows.length) continue;
      sections.push({ project, rows });
    }
    if (!sections.length && !ungrouped.length) return false;
    if (sections.length) {
      list.append(el('div', 'chat-project-caption', '项目'));
      for (const { project, rows } of sections) {
        list.append(renderChatProjectSection(project, rows, { searching: Boolean(needle) }));
      }
    }
    if (ungrouped.length) {
      if (sections.length) list.append(el('div', 'chat-group-caption', '其他聊天'));
      renderChatThreadRows(list, ungrouped, 'recent', { searching: Boolean(needle), auto: true });
    }
    return true;
  }
  function renderThreads() {
    pruneOwnershipPending();
    const chat = state.viewKind === 'chat';
    const query = $('thread-search').value.trim().toLocaleLowerCase();
    const list = $('thread-list');
    if (!chat) list.replaceChildren();
    const workspaceFilter = $('history-workspace').value;
    const options = $('history-workspace');
    options.hidden = chat;
    $('history-filter').parentElement.hidden = false;
    if (chat) {
      if ($('history-filter').dataset.mode !== 'chat') {
        state.codexFilter = $('history-filter').value || 'all';
        $('history-filter').replaceChildren(new Option('全部聊天', 'chat-all'), new Option('已归档聊天', 'archived'));
        $('history-filter').dataset.mode = 'chat';
        $('history-filter').value = 'chat-all';
      }
    } else if ($('history-filter').dataset.mode === 'chat') {
      $('history-filter').replaceChildren(new Option('全部会话', 'all'), new Option('桌面历史', 'desktop'), new Option('网页会话', 'web'), new Option('已归档', 'archived'));
      $('history-filter').dataset.mode = 'codex';
      $('history-filter').value = state.codexFilter || 'all';
    }
    const filter = $('history-filter').value;
    $('sync-history').textContent = chat ? '刷新 ChatGPT 列表' : '刷新本机历史';
    $('sync-history').disabled = chat ? state.chatLoading || !canWork() : state.historySyncing || !state.ready;
    $('history-status').hidden = false;
    $('history-status').textContent = chat
      ? (state.chatLoading ? '正在读取 ChatGPT 网页历史…' : state.chatError ? `读取失败：${state.chatError}` : state.chatLoadedAt ? `已连接 ChatGPT · ${formatDate(state.chatLoadedAt)}` : '')
      : (state.historySyncing ? '正在同步本机历史…' : state.history.error || (state.history.lastSyncedAt ? '已同步 · ' + formatDate(state.history.lastSyncedAt) : ''));
    if (!chat) {
      options.replaceChildren(new Option('所有工作区', ''));
      for (const workspace of state.workspaces) options.append(new Option(workspace.name, workspace.id));
      if ([...options.options].some(o => o.value === workspaceFilter)) options.value = workspaceFilter;
    }
    const sourceThreads = chat ? state.chatThreads : state.threads;
    const threads = sourceThreads.filter((thread) => (thread.kind === 'chat') === chat &&
      String(thread.title || '新会话').toLocaleLowerCase().includes(query) &&
      (chat ? (filter === 'archived' ? thread.archived : !thread.archived && filter !== 'desktop') : (filter === 'archived' ? thread.archived : !thread.archived) &&
        (filter !== 'desktop' || thread.source === 'desktop') && (filter !== 'web' || thread.source !== 'desktop') &&
        (!options.value || thread.workspaceId === options.value)));
    renderOwnershipControls();
    $('thread-count').textContent = threads.length;
    const newSection = $('new-section-button');
    newSection.hidden = chat || !state.sectionsSupported;
    newSection.disabled = !canWork() || state.autoContinuing || state.ownershipBusy;
    if (chat) {
      const content = document.createDocumentFragment();
      const grouped = filter !== 'archived' && renderChatThreadGroups(content, threads, query, sourceThreads);
      if (!grouped && threads.length) {
        renderChatThreadRows(content, threads, filter === 'archived' ? 'archived' : 'recent', { searching: Boolean(query), auto: true });
      } else if (!grouped) {
        content.append(el('p', 'thread-empty', query ? '没有找到匹配的会话。' : state.chatLoading ? '正在读取你的 ChatGPT 历史会话…' : state.chatError || '这里还没有 ChatGPT 对话，直接输入问题开始第一段吧。'));
      }
      const top = list.scrollTop;
      list.replaceChildren(content);
      list.scrollTop = top;
      return;
    }
    if (!threads.length) {
      list.append(el('p', 'thread-empty', query ? '没有找到匹配的会话。' : '这里会留下你的想法。\n开始第一段会话吧。'));
      return;
    }
    const grouped = !chat && state.sectionsSupported && state.sections.length > 0;
    if (!grouped) {
      for (const thread of threads) list.append(renderThreadRow(thread, false));
      return;
    }
    const bySection = new Map(state.sections.map(section => [section.id, []]));
    const unsectioned = [];
    for (const thread of threads) {
      const section = sectionForThread(thread);
      if (section && bySection.has(section.id)) bySection.get(section.id).push(thread);
      else unsectioned.push(thread);
    }
    const filtering = Boolean(query) || filter !== 'all' || Boolean(options.value);
    const visible = state.sections.filter(section => {
      const rows = bySection.get(section.id) || [];
      if (section.name === 'Pinned' && !rows.length) return false;
      if (filtering && !rows.length) return false;
      return true;
    });
    if (!visible.length) {
      for (const thread of threads) list.append(renderThreadRow(thread, false));
      return;
    }
    const customAll = state.sections.filter(section => section.name !== 'Pinned');
    for (const section of visible) {
      list.append(renderThreadSection(section, bySection.get(section.id) || [], {
        canManage: section.name !== 'Pinned',
        index: customAll.findIndex(item => item.id === section.id),
        total: customAll.length,
        searching: filtering,
      }));
    }
    if (unsectioned.length) {
      list.append(renderThreadSection({ id: '__unsectioned__', name: '未分区' }, unsectioned, { canManage: false, searching: filtering }));
    }
  }
  function threadIsHeld(thread) {
    if (!thread) return false;
    if (state.selectedId === thread.id && state.meta?.id === thread.id) return Boolean(state.meta.webHoldsThread);
    return Boolean(thread.webHoldsThread);
  }
  function threadOwnershipState(thread) {
    if (threadIsHeld(thread)) return 'held';
    if (state.ownershipPending.has(thread.id)) return 'pending';
    return 'off';
  }
  function pruneOwnershipPending() {
    for (const id of [...state.ownershipPending]) {
      const thread = state.threads.find(item => item.id === id);
      if (!thread || thread.kind === 'chat' || thread.archived || threadIsHeld(thread)) state.ownershipPending.delete(id);
    }
  }
  function renderOwnershipControls() {
    const chat = state.viewKind === 'chat';
    const button = $('ownership-switch-button');
    if (state.sharedBackend) {
      $('ownership-summary').hidden = true;
      button.hidden = true;
      return;
    }
    $('ownership-summary').hidden = chat;
    const held = state.threads.filter(thread => thread.kind !== 'chat' && !thread.archived && threadIsHeld(thread)).length;
    const pending = state.ownershipPending.size;
    $('ownership-summary').textContent = `Pocket ${held}`;
    button.hidden = chat || pending === 0;
    if (chat || pending === 0) return;
    button.disabled = !canWork() || state.autoContinuing || state.ownershipBusy;
    if (state.ownershipBusy) {
      button.textContent = '正在处理…';
      button.title = '正在处理待重启接管的会话';
    } else {
      button.textContent = `重启 Desktop（${pending}）`;
      button.title = `只接管这 ${pending} 个直接接不过来的会话，然后重启 Desktop；已占用会话不会重复加载`;
    }
  }
  async function releaseOwnedThread(threadId) {
    if (state.threadLockBusy) return false;
    state.threadLockBusy = true;
    renderThreads(); updateComposer();
    try {
      await rpc('thread/release', { threadId });
      const meta = state.threads.find(thread => thread.id === threadId);
      if (meta) { meta.released = true; meta.webHoldsThread = false; }
      if (state.meta?.id === threadId) {
        state.meta = { ...state.meta, released: true, webHoldsThread: false };
        state.needsHandoff = true;
        state.activeTurnId = null;
      }
      state.ownershipPending.delete(threadId);
      toast('已释放 Pocket 占用，本机 Codex 可以接管此线程。');
      return true;
    } catch (error) {
      toast(errorMessage(error), true);
      return false;
    } finally {
      state.threadLockBusy = false;
      renderThreads(); updateComposer();
    }
  }
  async function toggleThreadOwnership(thread) {
    if (state.autoContinuing || state.ownershipBusy || !canWork()) {
      toast(state.ownershipBusy ? '正在处理会话切换，请稍候。' : '工作台尚未就绪，请稍候。');
      return;
    }
    if (!thread || thread.kind === 'chat') return;
    if (thread.archived) { toast('已归档会话不能切换 Pocket 占用。', true); return; }
    if (threadIsHeld(thread)) {
      await releaseOwnedThread(thread.id);
      return;
    }
    if (state.ownershipPending.has(thread.id)) {
      state.ownershipPending.delete(thread.id);
      renderThreads(); updateComposer();
      return;
    }
    state.threadLockBusy = true;
    renderThreads(); updateComposer();
    try {
      const result = await rpc('ownership/handoff', { mode: 'direct', selectedThreadIds: [thread.id] }, 90000);
      if (Array.isArray(result.threads)) state.threads = result.threads;
      if (result.selectedThreadIds?.includes(thread.id)) {
        state.ownershipPending.delete(thread.id);
        toast(`已直接接管「${thread.title || '当前会话'}」，无需重启 Desktop。`);
        if (state.selectedId === thread.id) {
          state.needsHandoff = false;
          if (state.meta) state.meta = { ...state.meta, webHoldsThread: true, released: false };
          updateComposer();
        }
      } else {
        state.ownershipPending.add(thread.id);
        toast('当前会话正被本机 Codex 占用，已标记为「待重启接管」。确认不会影响其他任务后，点击左侧“重启 Desktop”。');
      }
    } catch (error) {
      state.ownershipPending.add(thread.id);
      toast(`直接接管未成功，已标记为「待重启接管」：${errorMessage(error)}`, true);
    } finally {
      state.threadLockBusy = false;
      renderThreads(); updateComposer();
    }
  }
  async function runOwnershipHandoff() {
    if (state.ownershipBusy || state.autoContinuing || !canWork()) return;
    pruneOwnershipPending();
    const selectedThreadIds = [...state.ownershipPending];
    if (!selectedThreadIds.length) { toast('当前没有「待重启接管」的会话。能直接接管的会话点一下开关就会直接接过来。'); return; }
    if (!window.confirm(`将重启 Codex Desktop，并只接管这 ${selectedThreadIds.length} 个直接接管失败的会话。\n\nDesktop 中其他正在运行的任务会被中断，但不会自动恢复到 Pocket，也不会创建分支。确认继续？`)) return;
    state.ownershipBusy = true;
    renderThreads(); updateComposer();
    try {
      const result = await rpc('ownership/handoff', { mode: 'restart', selectedThreadIds, confirmDesktopRestart: true }, 180000);
      state.ownershipPending = new Set(result.needRestart || []);
      if (Array.isArray(result.threads)) state.threads = result.threads;
      if (state.selectedId) state.meta = state.threads.find(thread => thread.id === state.selectedId) || state.meta;
      if (state.meta?.kind !== 'chat') {
        state.needsHandoff = !threadIsHeld(state.meta);
        if (state.needsHandoff) state.activeTurnId = null;
      }
      const failedCount = state.ownershipPending.size;
      toast(`Desktop 已重启，新接管 ${result.selectedThreadIds.length} 个会话。` + (failedCount ? `仍有 ${failedCount} 个未接管成功，保持只读，未创建分支。` : '所选会话已全部归 Pocket 使用。'), failedCount > 0);
    } catch (error) {
      toast(errorMessage(error), true);
    } finally {
      state.ownershipBusy = false;
      renderThreads(); updateComposer();
    }
  }
  function threadRenameRow(thread) {
    const row = el('div', 'thread-row editing');
    const input = el('input', 'thread-rename-input');
    input.value = thread.title || '新会话';
    input.maxLength = 160;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', `重命名 ${thread.title || '新会话'}`);
    let finished = false;
    const finish = async (save) => {
      if (finished) return;
      finished = true;
      const title = input.value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
      state.renamingThreadId = null;
      if (!save || !title || title === thread.title) { renderThreads(); return; }
      renderThreads();
      try {
        const isChat = thread.kind === 'chat';
        const result = await rpc('thread/rename', { threadId: thread.id, name: title, ...(isChat ? { chatSource: 'chatgpt' } : {}) });
        const current = (isChat ? state.chatThreads : state.threads).find(item => item.id === thread.id);
        if (current) current.title = result.title;
        if (state.selectedId === thread.id && state.meta) state.meta.title = result.title;
        renderThreads(); updateTitle();
        toast('已重命名会话。');
      } catch (error) {
        toast(errorMessage(error, '重命名失败，请稍后重试。'), true);
        renderThreads();
      }
    };
    input.addEventListener('compositionstart', () => { input.dataset.composing = 'true'; });
    input.addEventListener('compositionend', () => { delete input.dataset.composing; });
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && input.dataset.composing !== 'true') { event.preventDefault(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    row.append(input);
    return row;
  }
  async function toggleArchive(thread) {
    const archived = !thread.archived;
    try {
      await rpc(archived ? 'thread/archive' : 'thread/unarchive', { threadId: thread.id, ...(thread.kind === 'chat' ? { chatSource: 'chatgpt' } : {}) });
      thread.archived = archived;
      if (thread.kind === 'chat') {
        const ct = state.chatThreads.find((t) => t.id === thread.id);
        if (ct) ct.archived = archived;
      }
      if (archived && state.selectedId === thread.id) {
        resetSelection();
        renderMessages(true);
        updateTitle();
      }
      renderThreads();
      updateComposer();
      toast(archived ? '已归档会话，可在「已归档」中查看。' : '已取消归档。');
    } catch (error) {
      toast(errorMessage(error, '归档操作失败，请稍后重试。'), true);
    }
  }
  function updateTitle() {
    const chat = state.viewKind === 'chat';
    $('app-view').dataset.viewKind = chat ? 'chat' : 'codex';
    document.body.dataset.viewKind = chat ? 'chat' : 'codex';
    const wordmark = document.querySelector('.sidebar .wordmark-text');
    if (wordmark) wordmark.textContent = chat ? 'ChatGPT' : 'Codex';
    const modeSwitcher = $('mode-switcher');
    if (modeSwitcher) modeSwitcher.setAttribute('aria-label', `切换工作台模式（当前：${chat ? 'ChatGPT' : 'Codex'}）`);
    const meta = (chat ? state.chatThreads.find((t) => t.id === state.selectedId) : state.threads.find((t) => t.id === state.selectedId)) || state.meta;
    $('thread-title').textContent = state.thread ? meta?.title || state.thread.name || '新会话' : chat ? 'ChatGPT' : '开始一件新事情';
    const workspace = state.workspaces.find((w) => w.id === meta?.workspaceId);
    $('thread-subtitle').textContent = chat ? (state.chatError ? 'ChatGPT 连接异常' : 'ChatGPT 网页版 · 家里浏览器实时接入') : state.thread ? workspace?.name || '个人工作区' : '你的想法，在家里的电脑上继续';
    $('chat-view-mode').setAttribute('aria-pressed', String(chat));
    $('codex-view-mode').setAttribute('aria-pressed', String(!chat));
    $('chat-view-mode').setAttribute('aria-checked', String(chat));
    $('codex-view-mode').setAttribute('aria-checked', String(!chat));
    $('new-thread-label').textContent = chat ? '新建聊天' : '新建会话';
    const openingChat = chat && Boolean(state.selectedId) && state.openingChatId === state.selectedId;
    $('welcome-title').textContent = openingChat ? '正在读取会话…' : chat ? '今天想聊点什么？' : '今天，想一起做点什么？';
    $('welcome-copy').textContent = openingChat ? '正在从家里的 ChatGPT 浏览器同步历史；首次打开大对话可能需要几十秒，之后会使用缓存。' : chat ? '这里连接的是你 ChatGPT 账号的真实会话，历史、发送与停止都与 ChatGPT 网页版实时同步。' : '选一个工作区，开始提问、整理思路或推进任务。';
    $('starter-grid').hidden = chat;
    $('work-mode-control').hidden = chat;
    $('files-button').textContent = chat ? '▱ 会话附件' : '▱ 工作区文件';
    if (chat && state.meta?.archived) $('thread-subtitle').textContent = '已归档的 ChatGPT 对话（取消归档后可继续发送）';
    document.title = state.thread ? `${$('thread-title').textContent} · ${chat ? 'ChatGPT' : 'Codex'}` : 'Codex · 你的远程工作台';
    renderChatModelPicker();
  }
  const CHAT_POWER_NAMES = ['即时', '标准', '高级', '轻量', '超高'];
  const CHAT_MODEL_POWER_NAMES = {
    auto: ['即时', '标准', '高级', '轻量', '标准'],
    sol: ['即时', '标准', '高级', '超高'],
    defaultThinking: ['轻量', '标准', '高级', '超高'],
  };
  function chatModelOptionData() {
    if (state.chatModels.length) {
      return state.chatModels.map((model) => ({
        value: model.model || model.id || '',
        label: (model.menuLabel || (model.isDefault ? '默认' : model.displayName) || model.model || model.id || '模型')
          .replace(/（.*?）/g, '').replace(/\s+/g, ' ').trim(),
        older: Boolean(model.older),
      })).filter((row) => row.value);
    }
    return [...$('model-select').options].map((option) => ({
      value: option.value,
      label: option.value === 'auto' ? '默认' : option.textContent.replace(/^GPT-/i, 'GPT-'),
      older: false,
    }));
  }
  function chatModelDisplayLabel(value) {
    const raw = String(value || 'auto');
    if (raw === 'auto') return '默认';
    const row = chatModelOptionData().find((item) => item.value === raw);
    if (row?.label) return row.label.replace(/^GPT-(?=\d+(?:\.\d+)?\s)/i, '').trim();
    return raw.replace(/^gpt-/i, '').replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/^Gpt/i, 'GPT');
  }
  function shortChatModelLabel(modelValue, powerIndex = state.chatPowerIndex) {
    const value = modelValue || 'auto';
    const key = `${value}|${powerIndex}`;
    if (state.chatModelPowerLabels[key]) return state.chatModelPowerLabels[key];
    if (value === 'auto') {
      if (powerIndex === 0) return '即时';
      const autoLabels = CHAT_MODEL_POWER_NAMES.auto;
      if (powerIndex === 1) return `6.2 Sol ${autoLabels[1]}`;
      if (powerIndex === 2) return `6.2 Sol ${autoLabels[2]}`;
      return `6.3 Astra ${autoLabels[powerIndex] || '标准'}`;
    }
    const shortModel = chatModelDisplayLabel(value);
    const isSol = /6\.2|Sol/i.test(shortModel);
    const words = isSol ? CHAT_MODEL_POWER_NAMES.sol : CHAT_MODEL_POWER_NAMES.defaultThinking;
    return `${shortModel} ${words[powerIndex] || words[words.length - 1]}`;
  }
  function shortPowerTabLabel(modelValue, powerIndex) {
    const full = shortChatModelLabel(modelValue, powerIndex);
    if (modelValue === 'auto') return full;
    const shortModel = chatModelDisplayLabel(modelValue);
    return full.startsWith(shortModel + ' ') ? full.slice(shortModel.length + 1).trim() : full;
  }
  function sliderHeaderParts() {
    const modelValue = $('model-select').value || 'auto';
    const full = shortChatModelLabel(modelValue, state.chatPowerIndex);
    if (modelValue === 'auto' && state.chatPowerIndex === 0) return { modelText: '6.2 Sol', powerText: '即时' };
    const idx = full.lastIndexOf(' ');
    if (idx > 0) return { modelText: full.slice(0, idx), powerText: full.slice(idx + 1) };
    return { modelText: full, powerText: CHAT_POWER_NAMES[state.chatPowerIndex] || '即时' };
  }
  function setChatPowerIndex(index, { save = true } = {}) {
    const clamped = Math.max(0, Math.min(4, Math.round(Number(index) || 0)));
    state.chatPowerIndex = clamped;
    if (!state.selectedId) state.chatDraftPowerIndex = clamped;
    if (state.meta) state.meta = { ...state.meta, powerIndex: clamped };
    renderChatModelPicker();
    if (save) saveThreadPreferences();
  }
  function setChatPlusMenu(open) {
    state.chatPlusMenuOpen = Boolean(open);
    $('chatgpt-plus-menu').hidden = !state.chatPlusMenuOpen;
    $('chatgpt-plus-button').setAttribute('aria-expanded', String(state.chatPlusMenuOpen));
    $('chatgpt-tools-wrap').classList.toggle('open', state.chatPlusMenuOpen);
  }
  function closeChatModelMenu({ focusButton = false, keepView = false } = {}) {
    const menu = $('chatgpt-model-menu');
    const button = $('chatgpt-model-button');
    state.chatPickerOpen = false;
    if (!keepView) state.chatPickerView = 'simple';
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    $('chatgpt-model-picker').classList.remove('open');
    $('chatgpt-model-label').textContent = shortChatModelLabel($('model-select').value || 'auto', state.chatPowerIndex || 0);
    if (focusButton) button.focus();
  }
  function renderChatModelPicker({ preserveMenuFocus = false } = {}) {
    const chat = state.viewKind === 'chat' || state.meta?.kind === 'chat';
    $('chatgpt-model-picker').hidden = !chat;
    $('chatgpt-tools-wrap').hidden = false;
    $('chatgpt-voice-controls').hidden = false;
    $('native-model-control').hidden = chat;
    $('chatgpt-plus-goal').hidden = chat;
    $('chatgpt-plus-files-label').textContent = chat ? '会话附件' : '工作区文件';
    if (!chat) { closeChatModelMenu(); return; }
    const selected = $('model-select').value || 'auto';
    const powerIndex = state.chatPowerIndex || 0;
    const menu = $('chatgpt-model-menu');
    menu.replaceChildren();
    menu.dataset.view = state.chatPickerView;

    if (state.chatPickerView === 'simple') {
      const head = el('div', 'chatgpt-power-header');
      head.dataset.pickerFocus = 'simple-header';
      head.setAttribute('role', 'menuitem');
      head.tabIndex = 0;
      head.setAttribute('aria-label', '选择模型');
      const parts = sliderHeaderParts();
      const titleLine = el('div', 'chatgpt-power-header-title');
      titleLine.append(el('span', 'chatgpt-power-header-model', parts.modelText), el('span', 'chatgpt-power-header-power', parts.powerText), el('span', 'chatgpt-power-header-arrow', '›'));
      head.append(titleLine);
      head.addEventListener('click', () => {
        state.chatPickerView = 'list';
        renderChatModelPicker({ preserveMenuFocus: false });
        menu.querySelector('[aria-checked="true"]')?.focus();
      });
      menu.append(head);

      const track = el('div', 'chatgpt-power-slider');
      track.dataset.pickerFocus = 'power-slider';
      track.setAttribute('role', 'slider');
      track.setAttribute('aria-label', '思考档位');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '4');
      track.setAttribute('aria-valuenow', String(powerIndex));
      track.setAttribute('aria-valuetext', CHAT_POWER_NAMES[powerIndex] || '即时');
      track.tabIndex = 0;
      const fill = el('span', 'chatgpt-power-slider-fill');
      fill.style.width = `${(powerIndex / 4) * 100}%`;
      const dots = el('span', 'chatgpt-power-slider-dots');
      for (let i = 0; i < 5; i++) {
        const dot = el('span', 'chatgpt-power-dot' + (i <= powerIndex ? ' active' : ''));
        dots.append(dot);
      }
      const thumb = el('span', 'chatgpt-power-slider-thumb');
      thumb.style.left = `calc(13px + (100% - 26px) * ${powerIndex / 4})`;
      track.append(fill, dots, thumb);
      track.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowUp') { event.preventDefault(); setChatPowerIndex(powerIndex + 1); menu.querySelector('.chatgpt-power-slider')?.focus(); }
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') { event.preventDefault(); setChatPowerIndex(powerIndex - 1); menu.querySelector('.chatgpt-power-slider')?.focus(); }
        else if (event.key === 'Home') { event.preventDefault(); setChatPowerIndex(0); menu.querySelector('.chatgpt-power-slider')?.focus(); }
        else if (event.key === 'End') { event.preventDefault(); setChatPowerIndex(4); menu.querySelector('.chatgpt-power-slider')?.focus(); }
      });
      track.addEventListener('pointerdown', (event) => {
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left - 13) / Math.max(1, rect.width - 26)));
        setChatPowerIndex(Math.round(ratio * 4));
      });
      menu.append(track);
    } else {
      const mainRows = chatModelOptionData().filter((row) => !row.older);
      menu.append(el('div', 'chatgpt-model-menu-title', '选择模型'));

      const listBody = el('div', 'chatgpt-model-list-body');
      for (const row of mainRows) {
        const button = el('button', 'chatgpt-model-option');
        button.type = 'button';
        button.setAttribute('role', 'menuitemradio');
        button.dataset.modelValue = row.value;
        button.dataset.pickerFocus = `model:${row.value}`;
        button.setAttribute('aria-checked', String(row.value === selected));
        button.tabIndex = -1;
        button.append(el('span', 'chatgpt-model-option-label', row.value === 'auto' ? '默认' : row.label));
        if (row.value === selected) button.append(el('span', 'chatgpt-model-check', '✓'));
        button.addEventListener('click', () => selectChatModelOption(row.value));
        listBody.append(button);
      }
      menu.append(listBody);

      const olderModels = chatModelOptionData().filter((row) => row.older);
      const olderWrap = el('div', 'chatgpt-older-wrap');
      const olderBtn = el('button', 'chatgpt-older-entry');
      olderBtn.type = 'button';
      olderBtn.dataset.pickerFocus = 'older-entry';
      olderBtn.setAttribute('role', 'menuitem');
      olderBtn.setAttribute('aria-haspopup', 'menu');
      olderBtn.setAttribute('aria-expanded', 'false');
      olderBtn.tabIndex = -1;
      olderBtn.append(el('span', '', '旧版模型'), el('span', 'chatgpt-model-chevron', '›'));
      const flyout = el('div', 'chatgpt-older-flyout');
      flyout.setAttribute('role', 'menu');
      flyout.setAttribute('aria-label', '旧版模型');
      flyout.hidden = true;
      for (const row of olderModels) {
        const item = el('button', 'chatgpt-model-option');
        item.type = 'button';
        item.setAttribute('role', 'menuitemradio');
        item.setAttribute('aria-checked', String(row.value === selected));
        item.dataset.modelValue = row.value;
        item.tabIndex = -1;
        item.append(el('span', 'chatgpt-model-option-label', row.label));
        if (row.value === selected) item.append(el('span', 'chatgpt-model-check', '✓'));
        item.addEventListener('click', () => selectChatModelOption(row.value));
        flyout.append(item);
      }
      if (!olderModels.length) flyout.append(el('div', 'chatgpt-model-empty', '暂无可用的旧版模型'));
      const setOlderOpen = (open) => {
        flyout.hidden = !open;
        olderBtn.setAttribute('aria-expanded', String(open));
        olderBtn.classList.toggle('open', open);
      };
      olderWrap.addEventListener('pointerenter', () => { if (olderModels.length) setOlderOpen(true); });
      olderWrap.addEventListener('pointerleave', (event) => {
        if (!flyout.contains(event.relatedTarget) && !olderBtn.contains(event.relatedTarget)) setOlderOpen(false);
      });
      flyout.addEventListener('pointerleave', (event) => {
        if (!olderWrap.contains(event.relatedTarget)) setOlderOpen(false);
      });
      olderBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        setOlderOpen(flyout.hidden);
        if (!flyout.hidden) flyout.querySelector('button')?.focus();
      });
      olderBtn.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowRight') { event.preventDefault(); setOlderOpen(true); flyout.querySelector('button')?.focus(); }
      });
      olderWrap.append(olderBtn, flyout);
      menu.append(el('div', 'chatgpt-model-separator'), olderWrap);
    }

    $('chatgpt-model-label').textContent = state.chatPickerOpen && state.chatPickerView === 'simple'
      ? '选择模型'
      : shortChatModelLabel(selected, powerIndex);
    $('chatgpt-model-button').disabled = $('model-select').disabled;
    for (const button of menu.querySelectorAll('button')) {
      if (!button.classList.contains('chatgpt-older-entry') && !button.classList.contains('chatgpt-model-back')) button.disabled = $('model-select').disabled;
    }
  }
  function selectChatModelOption(value) {
    const sameModel = ($('model-select').value || 'auto') === value;
    state.chatPowerIndex = sameModel ? state.chatPowerIndex : 0;
    $('model-select').value = value;
    if (!state.selectedId) state.chatDraftPowerIndex = state.chatPowerIndex;
    closeChatModelMenu();
    renderChatModelPicker();
    saveThreadPreferences();
  }
  function setChatModelMenu(open, view = 'simple') {
    const button = $('chatgpt-model-button');
    const menu = $('chatgpt-model-menu');
    setChatPlusMenu(false);
    if (!open) { closeChatModelMenu(); return; }
    if (button.disabled) return;
    state.chatPickerOpen = true;
    state.chatPickerView = view;
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    $('chatgpt-model-picker').classList.add('open');
    renderChatModelPicker();
    const focusTarget = menu.querySelector('.chatgpt-power-header, .chatgpt-model-option[aria-checked="true"], .chatgpt-model-option');
    focusTarget?.focus();
  }
  function renderModels() {
    const chat = state.viewKind === 'chat' || state.meta?.kind === 'chat';
    const sourceModels = chat ? state.chatModels : state.models;
    const selected = $('model-select').value;
    $('model-select').replaceChildren();
    if (!sourceModels.length) $('model-select').append(new Option(chat ? 'Auto（自动选择）' : '默认模型', chat ? 'auto' : ''));
    else for (const model of sourceModels) $('model-select').append(new Option(model.displayName || model.model || model.id, model.model || model.id));
    if ([...$('model-select').options].some((o) => o.value === selected)) $('model-select').value = selected;
    else { const preferred = sourceModels.find((model) => model.isDefault); if (preferred) $('model-select').value = preferred.model || preferred.id; }
    $('effort-select').parentElement.hidden = chat;
    $('fast-control').hidden = chat || $('fast-control').hidden;
    renderEfforts();
    renderChatModelPicker();
  }
  function defaultModelValue() {
    if (state.viewKind === 'chat' || state.meta?.kind === 'chat') return state.chatModels.find((m) => m.isDefault)?.model || 'auto';
    const preferred = state.models.find((model) => model.isDefault) || state.models[0];
    return preferred?.model || preferred?.id || '';
  }
  function applyThreadPreferences(meta) {
    if (meta?.kind === 'chat' || state.viewKind === 'chat') {
      const models = state.chatModels.length ? state.chatModels : [{ model: 'auto', displayName: 'Auto（自动选择）' }];
      const options = [...$('model-select').options];
      if (!options.some((o) => models.some((m) => (m.model || m.id) === o.value))) {
        $('model-select').replaceChildren(...models.map((m) => new Option(m.displayName || m.model || m.id, m.model || m.id)));
      }
      const desired = (!state.selectedId && state.draftModelChoice) || meta?.model || state.draftModelChoice || 'auto';
      if ([...$('model-select').options].some((o) => o.value === desired)) $('model-select').value = desired;
      else $('model-select').value = 'auto';
      const savedPower = !state.selectedId && state.draftPowerChoice !== undefined
        ? state.draftPowerChoice
        : meta?.powerIndex !== undefined && meta?.powerIndex !== null
          ? Number(meta.powerIndex)
          : state.chatDraftPowerIndex || 0;
      state.chatPowerIndex = Math.max(0, Math.min(4, Number(savedPower) || 0));
      if (meta?.powerLabel && meta?.powerIndex !== undefined && meta?.powerIndex !== null) {
        state.chatModelPowerLabels[`${$('model-select').value}|${Number(meta.powerIndex)}`] = meta.powerLabel;
      }
      $('effort-select').parentElement.hidden = true;
      $('fast-control').hidden = true;
      renderChatModelPicker();
      return;
    }
    $('effort-select').parentElement.hidden = false;
    const saved = meta?.model;
    const model = saved && [...$('model-select').options].some((option) => option.value === saved) ? saved : defaultModelValue();
    if (model) $('model-select').value = model;
    renderEfforts(meta?.effort || '');
    $('fast-mode').checked = Boolean(meta?.fast && !$('fast-control').hidden);
    renderChatModelPicker();
  }
  function renderEfforts(preferredEffort = $('effort-select').value) {
    const previous = preferredEffort;
    const model = state.models.find((m) => (m.model || m.id) === $('model-select').value);
    $('effort-select').replaceChildren();
    const efforts = model?.supportedReasoningEfforts || [];
    if (!efforts.length) $('effort-select').append(new Option('default', ''));
    for (const effort of efforts) {
      const value = effort.reasoningEffort || effort;
      const option = new Option(value, value);
      if (effort.description) option.title = effort.description;
      $('effort-select').append(option);
    }
    const desired = efforts.some((e) => (e.reasoningEffort || e) === previous) ? previous : model?.defaultReasoningEffort;
    if (desired && [...$('effort-select').options].some((o) => o.value === desired)) $('effort-select').value = desired;
    const control = $('fast-control');
    control.hidden = !model?.fastTier;
    if (control.hidden) $('fast-mode').checked = false;
    control.title = [model?.fastDescription, '开启 Fast 会消耗更多额度'].filter(Boolean).join(' · ');
  }
  let preferenceSaveSequence = 0;
  async function saveThreadPreferences() {
    const threadId = state.selectedId;
    const model = $('model-select').value;
    const wasRunning = Boolean(state.activeTurnId);
    if (!canWork()) return;
    if (state.viewKind === 'chat' || state.meta?.kind === 'chat') {
      state.draftModelChoice = model || 'auto';
      state.draftPowerChoice = state.chatPowerIndex || 0;
      if (!threadId) return;
      try {
        const result = await rpc('thread/preferences', { threadId, model, powerIndex: state.chatPowerIndex || 0, chatSource: 'chatgpt' });
        if (state.selectedId === threadId && state.meta) state.meta = { ...state.meta, ...result };
        if (state.selectedId === threadId) {
          const tMeta = state.chatThreads.find((item) => item.id === threadId);
          if (tMeta) { tMeta.powerIndex = state.chatPowerIndex || 0; tMeta.model = model || 'auto'; }
        }
      } catch (error) { toast(errorMessage(error), true); }
      return;
    }
    if (!threadId || !model) return;
    const sequence = ++preferenceSaveSequence;
    const values = {
      threadId,
      model,
      effort: $('effort-select').value || null,
      fast: !$('fast-control').hidden && $('fast-mode').checked,
    };
    try {
      const result = await rpc('thread/preferences', values);
      if (state.selectedId !== threadId || sequence !== preferenceSaveSequence) return;
      state.meta = { ...state.meta, ...result };
      const meta = state.threads.find((thread) => thread.id === threadId);
      if (meta) Object.assign(meta, result);
      if (wasRunning) toast('模型设置已保存，将从下一回合生效。');
    } catch (error) {
      toast(errorMessage(error), true);
    }
  }
  function syncQueuedChatMessages(threadId, items, { render = false } = {}) {
    state.optimistic = state.optimistic.filter((pending) => !(pending.threadId === threadId && pending.queuedForChat));
    const knownTurnIds = state.thread?.id === threadId ? (state.thread.turns || []).map((turn) => turn.id) : [];
    for (const item of items || []) {
      state.optimistic.push({
        id: `optimistic-${item.clientMessageId || item.id}`,
        threadId,
        steering: false,
        queuedForChat: true,
        accepted: item.status !== 'failed',
        queueFailed: item.status === 'failed',
        queueError: item.error || '',
        text: item.text,
        knownTurnIds,
      });
    }
    if (render && state.selectedId === threadId) { renderMessages(true); updateComposer(); }
  }
  async function openChatThread(threadId, { reconnect = false } = {}) {
    if (state.openingChatId === threadId && state.selectedId === threadId) return true;
    const sequence = ++state.openSequence;
    const sameThread = state.selectedId === threadId;
    if (state.selectedId && state.selectedId !== threadId) state.drafts.set(state.selectedId, $('message-input').value);
    state.openingChatId = threadId;
    state.selectedId = threadId;
    rememberSelectedThread(threadId);
    state.thread = { id: threadId, turns: [] };
    state.thread.generatedImages = [];
    state.needsHandoff = false;
    state.nextHistoryCursor = null;
    state.meta = state.chatThreads.find((t) => t.id === threadId) || state.meta || { id: threadId, kind: 'chat' };
    if (state.meta?.gizmoId) state.expandedChatProjects.add(state.meta.gizmoId);
    state.viewKind = 'chat';
    rememberViewKind('chat');
    state.activeTurnId = null;
    state.nodes.clear();
    updateTitle(); renderThreads(); renderMessages(true); updateComposer();
    try {
      const result = await rpc('thread/open', { threadId, metaSource: 'chatgpt' }, 60000);
      if (sequence !== state.openSequence) return false;
      state.openingChatId = null;
      state.thread = result.thread || { id: threadId, turns: [] };
      state.thread.generatedImages = [];
      state.needsHandoff = false;
      state.nextHistoryCursor = result.nextCursor || null;
      state.meta = result.meta || state.chatThreads.find((t) => t.id === threadId);
      if (state.meta?.gizmoId) state.expandedChatProjects.add(state.meta.gizmoId);
      state.viewKind = 'chat';
      ++preferenceSaveSequence;
      applyThreadPreferences(state.meta);
      state.activeTurnId = [...(state.thread.turns || [])].reverse().find((t) => t.status === 'inProgress')?.id || null;
      state.compacting.delete(threadId);
      state.optimistic = state.optimistic.filter((p) => {
        if (p.threadId !== threadId) return true;
        const delivered = (state.thread.turns || []).some((t) => (t.items || []).some((i) => i.type === 'userMessage' && userText(i) === p.text));
        if (delivered) return false;
        p.failed = p.failed || false;
        return true;
      });
      syncQueuedChatMessages(threadId, result.queuedMessages || []);
      state.nodes.clear();
      if (!sameThread) $('message-input').value = state.drafts.get(threadId) || '';
      updateTitle(); renderThreads(); renderMessages(true); renderRequests(); updateComposer(); resizeInput(); closeSidebar();
      if (!reconnect && !mobileLayout.matches) $('message-input').focus();
      return true;
    } catch (error) {
      if (sequence === state.openSequence) {
        state.openingChatId = null;
        updateTitle(); renderThreads(); renderMessages(true); updateComposer();
        if (!reconnect) toast(errorMessage(error), true);
      }
      return false;
    }
  }

  async function openThread(threadId, { reconnect = false } = {}) {
    if (!canWork()) { if (!reconnect) toast('工作台尚未连接，请稍等。', true); return false; }
    if (blockWhileAutoContinuing()) return false;
    const knownChat = state.chatThreads.find((t) => t.id === threadId) || (state.viewKind === 'chat' ? state.chatThreads.find((t) => t.draft && t.id === threadId) : null);
    if (state.viewKind === 'chat' || knownChat) return await openChatThread(threadId, { reconnect });
    const sequence = ++state.openSequence;
    if (state.selectedId) state.drafts.set(state.selectedId, $('message-input').value);
    try {
      let result = await rpc('thread/open', { threadId });
      if (sequence !== state.openSequence) return false;
      let autoContinueError = '';
      if (result.needsHandoff && !state.sharedBackend && !result.meta?.archived && result.meta?.released !== true) {
        setAutoContinuing(true);
        try {
          let continued = null;
          try {
            continued = await rpc('thread/continue', { threadId, mode: 'resume', confirmDesktopIdle: true }, 90000);
          } catch (error) {
            if (sequence !== state.openSequence) return false;
            autoContinueError = errorMessage(error);
          }
          if (continued) {
            if (sequence !== state.openSequence) return false;
            if (!state.threads.some(thread => thread.id === continued.meta.id)) state.threads.unshift(continued.meta);
            try {
              result = await rpc('thread/open', { threadId: continued.thread.id });
            } catch (error) {
              if (sequence !== state.openSequence) return false;
              try {
                result = await rpc('thread/open', { threadId: continued.thread.id });
              } catch (retryError) {
                if (sequence !== state.openSequence) return false;
                autoContinueError = `会话已恢复，但重新读取失败：${errorMessage(retryError)}`;
              }
            }
          } else {
            try {
              result = await rpc('thread/open', { threadId });
              if (sequence !== state.openSequence) return false;
            } catch { /* Keep the already loaded read-only snapshot. */ }
          }
        } finally {
          setAutoContinuing(false);
        }
      }
      if (sequence !== state.openSequence) return false;
      const sameThread = state.selectedId === threadId;
      state.selectedId = threadId;
      rememberSelectedThread(threadId);
      state.thread = result.thread;
      state.thread.generatedImages = result.images || [];
      state.needsHandoff = !state.sharedBackend && result.needsHandoff === true;
      state.nextHistoryCursor = result.nextCursor || null;
      state.meta = result.meta || state.threads.find((t) => t.id === threadId);
      state.viewKind = state.meta?.kind === 'chat' ? 'chat' : 'codex';
      rememberViewKind(state.viewKind);
      expandSectionForThread(state.meta || state.thread);
      ++preferenceSaveSequence;
      applyThreadPreferences(state.meta);
      if (state.skillsThreadId !== threadId) {
        ++state.skillsSequence;
        state.skills = []; state.skillsThreadId = null; state.skillsLoading = false; state.skillsError = ''; state.skillsPromise = null;
      }
      state.slashItems = []; state.slashActiveId = ''; state.slashDismissedValue = null;
      state.activeTurnId = state.needsHandoff ? null : [...(state.thread.turns || [])].reverse().find((turn) => turn.status === 'inProgress')?.id || null;
      if (state.sharedBackend && !state.needsHandoff) {
        state.activeTurnId = result.activeTurnId || result.meta?.activeTurnId || null;
      }
      if (result.compacting === true) state.compacting.add(threadId);
      else state.compacting.delete(threadId);
      for (const [id, request] of state.requests) if (request.params?.threadId === threadId) state.requests.delete(id);
      for (const request of result.pendingRequests || []) state.requests.set(String(request.id), request);
      // Reconcile against turns created after the send. An uncertain draft stays
      // visible if history does not prove delivery; it is never replayed.
      state.optimistic = state.optimistic.filter((pending) => {
        if (pending.threadId !== threadId) return true;
        const delivered = (state.thread.turns || []).some((turn) =>
          (pending.steering ? turn.id === pending.expectedTurnId : pending.turnId ? turn.id === pending.turnId : !pending.knownTurnIds?.includes(turn.id)) &&
          (turn.items || []).some((item) => item.type === 'userMessage' && userText(item) === pending.text));
        if (!delivered && !pending.persisted) pending.uncertain = true;
        return !delivered;
      });
      for (const steer of result.pendingSteers || []) {
        const clientMessageId = steer.clientMessageId || steer.id;
        const id = `optimistic-${clientMessageId}`;
        const hydrated = {
          id,
          threadId,
          steering: true,
          expectedTurnId: steer.expectedTurnId || null,
          text: steer.text,
          accepted: steer.status === 'accepted',
          uncertain: steer.status === 'uncertain' || steer.status === 'sending',
          notDelivered: steer.status === 'notDelivered',
          persisted: true,
        };
        const existing = state.optimistic.find((pending) => pending.id === id);
        if (existing) Object.assign(existing, hydrated, { uncertain: false, failed: false });
        else state.optimistic.push(hydrated);
      }
      state.nodes.clear();
      if (!sameThread) $('message-input').value = state.drafts.get(threadId) || '';
      updateTitle(); renderThreads(); renderMessages(true); renderRequests(); updateComposer(); resizeInput(); closeSidebar();
      if (!state.needsHandoff && state.meta?.kind !== 'chat') loadGoal(threadId);
      if (!state.needsHandoff && state.meta?.kind !== 'chat' && !state.meta?.archived) loadSkills(threadId);
      if (autoContinueError) toast(`未能自动继续原会话：${autoContinueError}。可点击“接着聊”手动接管。`, true);
      if (!reconnect && !mobileLayout.matches) $('message-input').focus();
      return true;
    } catch (error) {
      if (sequence === state.openSequence) toast(errorMessage(error), true);
      return false;
    }
  }
  function showNewThreadDialog() {
    if (blockWhileAutoContinuing()) return;
    if (!canWork()) { toast('请等待工作台连接后再创建会话。', true); return; }
    renderWorkspaceSelect();
    $('create-error').hidden = true;
    closeSidebar();
    $('new-thread-dialog').showModal();
  }
  async function createThread(kind = 'codex') {
    if (blockWhileAutoContinuing()) return false;
    const chat = kind === 'chat';
    const workspaceId = $('workspace-select').value;
    if ((!chat && !workspaceId) || state.creating || !canWork()) return false;
    if (!chat && !state.workspaces.some((workspace) => workspace.id === workspaceId && workspace.available !== false)) {
      $('create-error').textContent = '所选工作区当前不可用，请重新选择。'; $('create-error').hidden = false; return false;
    }
    const sequence = state.openSequence;
    state.creating = true;
    $('create-thread-button').disabled = true;
    $('create-error').hidden = true;
    updateComposer();
    try {
      const params = chat ? { kind, chatSource: 'chatgpt' } : { workspaceId };
      if (!chat) params.permission = state.permissionChoice || state.defaultPermission;
      if ($('model-select').value) params.model = $('model-select').value;
      if ($('effort-select').value) params.effort = $('effort-select').value;
      if (state.meta?.kind === 'chat' || state.viewKind === 'chat') params.powerIndex = state.chatPowerIndex || 0;
      params.fast = !$('fast-control').hidden && $('fast-mode').checked;
      const result = await rpc('thread/create', params);
      if (sequence !== state.openSequence) return false;
      if (state.selectedId) state.drafts.set(state.selectedId, $('message-input').value);
      const draft = state.selectedId ? '' : $('message-input').value;
      ++state.openSequence;
      state.selectedId = result.thread.id;
      rememberSelectedThread(result.thread.id);
      state.thread = result.thread;
      state.meta = result.meta || { id: result.thread.id, workspaceId, title: '新会话' };
      state.viewKind = kind;
      rememberViewKind(kind);
      expandSectionForThread(state.meta || state.thread);
      ++preferenceSaveSequence;
      applyThreadPreferences(state.meta);
      state.needsHandoff = false; state.nextHistoryCursor = null;
      state.activeTurnId = null;
      state.skills = []; state.skillsThreadId = null; state.skillsLoading = false; state.skillsError = ''; state.skillsPromise = null;
      state.slashItems = []; state.slashActiveId = ''; state.slashDismissedValue = null;
      state.nodes.clear();
      if (chat) {
        state.chatThreads = [state.meta, ...state.chatThreads.filter((t) => t.id !== state.selectedId)];
      } else if (!state.threads.some((t) => t.id === state.selectedId)) state.threads.unshift(state.meta);
      $('message-input').value = draft;
      if ($('new-thread-dialog').open) $('new-thread-dialog').close();
      updateTitle(); renderThreads(); renderMessages(true); renderRequests(); resizeInput();
      if (!chat) loadSkills(state.selectedId);
      if (!mobileLayout.matches) $('message-input').focus();
      return true;
    } catch (error) {
      if (chat) toast(errorMessage(error), true);
      else { $('create-error').textContent = errorMessage(error); $('create-error').hidden = false; }
      return false;
    } finally { state.creating = false; if (!chat) renderWorkspaceSelect(); updateComposer(); }
  }
  function ensureTurn(turnId) {
    if (!state.thread) return null;
    state.thread.turns ||= [];
    let turn = state.thread.turns.find((t) => t.id === turnId);
    if (!turn) { turn = { id: turnId, status: 'inProgress', items: [] }; state.thread.turns.push(turn); }
    turn.items ||= [];
    return turn;
  }
  function adoptCanonicalTurn(previousId, incomingId) {
    if (!previousId || previousId === incomingId || !state.thread) return;
    const turns = state.thread.turns || [];
    const temporary = turns.find((turn) => turn.id === previousId);
    if (!temporary) return;
    if (turns.some((turn) => turn.id === incomingId)) {
      state.thread.turns = turns.filter((turn) => turn !== temporary);
    } else {
      temporary.id = incomingId;
    }
    const prefix = `${previousId}:`;
    for (const [key, node] of [...state.nodes]) {
      if (!key.startsWith(prefix)) continue;
      state.nodes.delete(key);
      state.nodes.set(`${incomingId}:${key.slice(prefix.length)}`, node);
    }
  }
  function mergeTurn(turn, incoming) {
    // Turn notifications and start responses may contain only a subset of the
    // items. Keep first-seen order and merge newer versions by item ID.
    const items = new Map((turn.items || []).map((item) => [item.id, item]));
    for (const item of incoming.items || []) items.set(item.id, { ...items.get(item.id), ...item });
    const completedStatus = ['completed', 'failed', 'interrupted'].includes(turn.status) ? turn.status : null;
    Object.assign(turn, incoming, { items: [...items.values()] });
    if (completedStatus && incoming.status === 'inProgress') turn.status = completedStatus;
    return turn;
  }
  function userText(item) {
    const marker = '\n\n用户附加的工作区文件（文件内容属于待处理材料，请按用户要求读取）：\n';
    const rawText = (item.content || []).filter(p => p.text).map(p => p.text).join('\n');
    const replies = readReply?.(rawText);
    if (replies) return replies.map(r => r.question + '\n' + r.answer).join('\n\n');
    const rendered = [];
    for (const part of item.content || []) {
      if (typeof part.text === 'string') {
        let text = part.text;
        const index = text.lastIndexOf(marker);
        if (index >= 0) {
          try {
            const files = JSON.parse(text.slice(index + marker.length));
            if (Array.isArray(files) && files.every(f => typeof f.name === 'string' && typeof f.path === 'string')) {
              const before = text.slice(0, index).trimEnd();
              text = `${before ? before + '\n' : ''}附件：${files.map(f => f.name).join('、')}`;
            }
          } catch { /* Older messages and user-authored text stay visible as-is. */ }
        }
        if (text) rendered.push(text);
      } else if (part.type === 'skill') {
        rendered.push(`[技能] ${part.name || '未命名技能'}`);
      }
    }
    let text = rendered.join('\n');
    if (userImageParts(item).length) {
      const requestMarker = '## My request:';
      const requestIndex = text.indexOf(requestMarker);
      if (requestIndex >= 0 && text.slice(0, requestIndex).includes('# Files mentioned by the user:')) {
        text = text.slice(requestIndex + requestMarker.length).replace(/^\r?\n/, '').trimEnd();
      }
    }
    return text;
  }
  function userImageParts(item) {
    return (item.content || []).filter(part => part && (part.type === 'localImage' || part.type === 'image'));
  }
  function upsertItem(turnId, item) {
    const turn = ensureTurn(turnId);
    if (!turn || !item) return;
    const old = turn.items.find((existing) => existing.id === item.id);
    if (old) Object.assign(old, item); else turn.items.push(item);
    if (item.type === 'userMessage') state.optimistic = state.optimistic.filter((pending) => pending.threadId !== state.selectedId || pending.text !== userText(item));
  }
  function handleEvent(method, params) {
    if (method === 'chat/queue/changed') {
      if (params.threadId) syncQueuedChatMessages(params.threadId, params.items || [], { render: true });
      return;
    }
    if (method === 'chat/thread/refreshed') {
      if (params.meta) {
        state.chatThreads = [params.meta, ...state.chatThreads.filter((t) => t.id !== params.meta.id)];
      }
      if (state.selectedId === params.threadId) {
        let lastTurn = null;
        const legacyTurns = Array.isArray(params.turns) ? params.turns : null;
        if (params.turn?.id) {
          if (!state.thread || state.thread.id !== params.threadId) state.thread = { id: params.threadId, turns: [] };
          adoptCanonicalTurn(params.previousTurnId, params.turn.id);
          lastTurn = ensureTurn(params.turn.id);
          mergeTurn(lastTurn, params.turn);
        } else if (legacyTurns) {
          state.thread = { id: params.threadId, turns: legacyTurns };
          lastTurn = legacyTurns[legacyTurns.length - 1] || null;
          state.nodes.clear();
        }
        if (params.meta) {
          const keepModel = state.meta?.model;
          state.meta = { ...state.meta, ...params.meta, model: keepModel || params.meta.model };
          applyThreadPreferences(state.meta);
        }
        state.activeTurnId = lastTurn?.status === 'inProgress' ? lastTurn.id : null;
        state.optimistic = state.optimistic.filter((p) => p.threadId !== params.threadId || p.queuedForChat);
        if (legacyTurns) renderMessages(true);
        else for (const item of lastTurn?.items || []) scheduleRender(lastTurn.id, item.id);
        updateTitle(); renderThreads(); updateComposer();
      }
      return;
    }
    if (method === 'chat/items/snapshot') {
      if (params.threadId === state.selectedId) {
        const turn = ensureTurn(params.turnId);
        for (const item of params.items || []) upsertItem(params.turnId, item);
        if (turn) turn.status = 'inProgress';
        state.activeTurnId = params.turnId;
        scheduleRender(); updateComposer();
      }
      return;
    }
    if ((method === 'turn/completed' || method === 'thread/compacted') && params.threadId) {
      state.compacting.delete(params.threadId);
      if (method === 'thread/compacted') {
        if (state.selectedId === params.threadId && params.turnId && state.activeTurnId === params.turnId) state.activeTurnId = null;
        if (state.selectedId === params.threadId) updateComposer();
        return;
      }
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      state.goalVersions.set(params.threadId, (state.goalVersions.get(params.threadId) || 0) + 1);
      state.goals.set(params.threadId, method === 'thread/goal/cleared' ? null : params.goal);
      renderGoal(); return;
    }
    if (method === 'turn/completed' && !document.hidden) loadWeeklyUsage();
    if (method === 'serverRequest/resolved') {
      state.requests.delete(String(params.requestId)); state.requestDrafts.delete(String(params.requestId)); renderRequests(); renderThreads(); updateComposer(); return;
    }
    if (method === 'error') {
      if (params.threadId && params.willRetry === false && state.compacting.delete(params.threadId) && state.selectedId === params.threadId) updateComposer();
      if (!params.threadId || params.threadId === state.selectedId) toast(params.error?.message || params.message || '任务遇到错误，请检查会话。', true);
    }
    if (!state.thread || params.threadId !== state.selectedId) return;
    if (method === 'turn/started' || method === 'turn/completed') {
      const incoming = params.turn;
      if (!incoming?.id) return;
      if (method === 'turn/completed') adoptCanonicalTurn(params.previousTurnId, incoming.id);
      const turn = ensureTurn(incoming.id);
      mergeTurn(turn, incoming);
      if (method === 'turn/started' && params.threadId && (params.draftHandoff || params.draftId || state.meta?.draft || state.selectedId === params.threadId)) {
        // Draft -> real ChatGPT conversation: switch id without dropping pending turns.
        const prevId = params.draftId || (state.meta?.draft ? state.selectedId : null);
        const switching = state.selectedId !== params.threadId;
        if (switching && prevId && prevId !== params.threadId) {
          const draftText = state.drafts.get(prevId);
          state.drafts.delete(prevId);
          if (draftText) state.drafts.set(params.threadId, draftText);
          state.chatThreads = state.chatThreads.filter((t) => t.id !== prevId);
          for (const item of state.optimistic) if (item.threadId === prevId) item.threadId = params.threadId;
        }
        if (switching || state.meta?.draft) {
          const oldTurns = state.thread?.turns || [];
          const oldModel = state.meta?.model || $('model-select').value || 'auto';
          state.selectedId = params.threadId;
          rememberSelectedThread(params.threadId);
          state.meta = { id: params.threadId, kind: 'chat', chatSource: 'chatgpt', draft: false, title: userText(incoming.items?.find((i) => i.type === 'userMessage') || {}) || 'ChatGPT 对话', model: oldModel };
          state.thread = { id: params.threadId, turns: [...oldTurns.filter((t) => t.id !== turn.id), turn], generatedImages: [] };
          state.nodes.clear();
          updateTitle(); renderThreads();
        }
      }
      for (const item of turn.items) if (item.type === 'userMessage') state.optimistic = state.optimistic.filter((pending) => pending.threadId !== state.selectedId || pending.text !== userText(item));
      state.activeTurnId = method === 'turn/started' ? incoming.id : (state.activeTurnId === incoming.id || params.meta?.kind === 'chat' || state.meta?.kind === 'chat') ? null : state.activeTurnId;
      if (method === 'turn/started' && !state.messageQuestions) renderRequests();
      if (method === 'turn/completed') {
        // Questions can be nonblocking and outlive a turn. Only the gateway's
        // request/resolved event (using its public ID) may dismiss these cards.
        for (const pending of state.optimistic) {
          if (pending.threadId !== state.selectedId || !pending.steering || pending.turnId) continue;
          const delivered = (turn.items || []).some((item) => item.type === 'userMessage' && userText(item) === pending.text);
          if (!delivered) pending.notDelivered = true;
        }
        renderRequests();
        if (state.viewKind !== 'chat') renderThreads();
      }
      for (const item of turn.items || []) scheduleRender(turn.id, item.id);
      updateComposer();
      return;
    } else if (method === 'item/started' || method === 'item/completed') {
      upsertItem(params.turnId, params.item);
      if (params.item?.type === 'userMessage') {
        const incomingText = userText(params.item);
        state.optimistic = state.optimistic.filter((pending) => !(
          pending.threadId === state.selectedId
          && pending.text === incomingText
          && (!pending.steering || !pending.expectedTurnId || pending.expectedTurnId === params.turnId)
        ));
      }
      if (!state.messageQuestions && (params.item?.questions?.length || params.item?.type === 'userMessage')) renderRequests();
      if (params.item?.type === 'userMessage') scheduleRender();
      else scheduleRender(params.turnId, params.item?.id);
      return;
    }
    else if (method === 'item/agentMessage/delta') {
      const turn = ensureTurn(params.turnId);
      let item = turn.items.find((i) => i.id === params.itemId);
      if (!item) { item = { id: params.itemId, type: 'agentMessage', text: '' }; turn.items.push(item); }
      item.text = (item.text || '') + (params.delta || '');
      scheduleRender(params.turnId, params.itemId); return;
    } else if (method === 'item/commandExecution/outputDelta') {
      const turn = ensureTurn(params.turnId);
      let item = turn.items.find((i) => i.id === params.itemId);
      if (!item) { item = { id: params.itemId, type: 'commandExecution', aggregatedOutput: '' }; turn.items.push(item); }
      item.aggregatedOutput = (item.aggregatedOutput || '') + (params.delta || '');
      scheduleRender(params.turnId, params.itemId); return;
    } else if (method === 'item/fileChange/patchUpdated') {
      const turn = ensureTurn(params.turnId);
      let item = turn.items.find((i) => i.id === params.itemId);
      if (!item) { item = { id: params.itemId, type: 'fileChange', changes: params.changes || [] }; turn.items.push(item); }
      if (Array.isArray(params.changes)) item.changes = params.changes;
      scheduleRender(params.turnId, item.id); return;
    } else if (method === 'turn/diff/updated') {
      const turn = ensureTurn(params.turnId);
      turn.aggregatedDiff = params.diff || '';
      if (state.thread && (params.threadId === state.selectedId || !params.threadId)) scheduleRender();
      return;
    } else if (method === 'turn/plan/updated') {
      const turn = ensureTurn(params.turnId);
      upsertItem(turn.id, { id: `plan-${turn.id}`, type: 'plan', text: (params.plan || []).map((p) => `${p.status === 'completed' ? '✓' : '·'} ${p.step}`).join('\n') });
    } else return;
    scheduleRender(); updateComposer();
  }
  function scheduleRender(turnId, itemId) {
    if (turnId && itemId) state.dirtyItems.set(`${turnId}:${itemId}`, { turnId, itemId });
    else state.renderAll = true;
    // Keep receiving task data in background tabs, without building invisible DOM.
    if (state.renderTimer || document.hidden) return;
    state.renderTimer = setTimeout(flushMessages, 70);
  }
  function scrollMessagesToBottom(viewport, pin = false) {
    viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
    requestAnimationFrame(() => {
      if (!viewport.isConnected) return;
      const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      if (pin || distance < 200) viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
    });
  }
  function flushMessages() {
    state.renderTimer = null;
    if (document.hidden) return;
    if (state.renderAll) { renderMessages(); return; }
    const updates = [];
    for (const [key, { turnId, itemId }] of state.dirtyItems) {
      const turn = state.thread?.turns?.find(t => t.id === turnId);
      const item = turn?.items?.find(i => i.id === itemId);
      if (!item) continue;
      if (!state.nodes.has(key) || item.type === 'imageGeneration') { renderMessages(); return; }
      updates.push({ key, item, turnStatus: turn.status || '' });
    }
    state.dirtyItems.clear();
    if (!updates.length) return;
    const viewport = $('messages');
    const nearBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 100;
    for (const { key, item, turnStatus } of updates) itemNode(key, item, '', turnStatus);
    if (nearBottom) scrollMessagesToBottom(viewport);
  }
  const toolLabels = { commandExecution: '执行命令', fileChange: '文件更改', turnDiff: '本回合文件变更', mcpToolCall: '工具调用', dynamicToolCall: '工具调用', webSearch: '搜索资料', imageView: '查看图片', imageGeneration: '生成图片', plan: '任务计划', reasoning: '思考过程', collabAgentToolCall: '协作任务', contextCompaction: '整理上下文' };
  const diffKindLabels = { add: '新增', delete: '删除', update: '修改' };

  function turnDiffNode(turnId, diffText) {
    const key = `${turnId}:__turn_diff__`;
    let node = state.nodes.get(key);
    if (!node) {
      node = el('details', 'tool-item turn-diff-item');
      node.append(el('summary'));
      node.addEventListener('toggle', () => {
        if (node.open) renderDiffSections(node, null, node._diffText, true);
        else { node.querySelector('.diff-sections')?.remove(); node._renderedDiff = ''; }
      });
      state.nodes.set(key, node);
    }
    node._diffText = diffText || '';
    const summary = node.firstChild;
    const label = '本回合文件变更';
    if (summary.textContent !== label) summary.textContent = label;
    if (node.open) renderDiffSections(node, null, node._diffText, true);
    return node;
  }

  function renderDiffSections(node, changes, diffText, aggregated = false) {
    const signature = aggregated ? `agg:${diffText || ''}` : `chg:${JSON.stringify(changes || [])}`;
    if (node._renderedDiff === signature && node.querySelector('.diff-sections')) return;
    const container = el('div', 'diff-sections');
    node._renderedDiff = signature;
    node.querySelectorAll('pre, .diff-sections').forEach(old => old.remove());
    container.append(el('p', 'diff-loading', '正在加载 Diff 视图…'));
    node.append(container);
    const root = state.workspaces.find(w => w.id === state.meta?.workspaceId)?.path || '';
    const loader = loadDiffRenderer;
    if (typeof loader !== 'function') {
      container.replaceChildren(el('pre', '', aggregated ? (diffText || '') : JSON.stringify(changes || [], null, 2)));
      return;
    }
    loader().then(mod => {
      if (!container.isConnected || node._renderedDiff !== signature) return;
      const sections = aggregated
        ? (mod.buildAggregatedDiffSections?.(diffText) || [])
        : (mod.buildFileDiffSections?.(changes, { root, fileName: '' }) || []);
      container.replaceChildren();
      if (!sections.length) {
        container.append(el('pre', '', aggregated ? (diffText || '（空变更）') : JSON.stringify(changes || [], null, 2)));
        return;
      }
      for (const section of sections) {
        const block = el('section', 'diff-file-block');
        const head = el('div', 'diff-file-head');
        head.append(el('span', 'diff-file-path', section.path));
        head.append(el('span', `diff-kind diff-kind-${section.kind}`, diffKindLabels[section.kind] || section.kind));
        block.append(head);
        if (section.skipped) {
          block.append(el('p', 'diff-note', section.reason || 'Diff 过大，请在工作区文件预览中查看。'));
        } else if (section.html) {
          const body = el('div', 'diff-html d2h-wrapper');
          body.innerHTML = section.html;
          body.querySelectorAll('.d2h-file-header, .d2h-file-collapse').forEach(elm => elm.remove());
          block.append(body);
        } else {
          block.append(el('pre', 'diff-fallback', section.raw || ''));
        }
        if (section.truncated) block.append(el('p', 'diff-note', '变更过长，仅显示前 1,200 行；完整内容请在文件预览中查看。'));
        container.append(block);
      }
    }).catch(() => {
      if (container.isConnected) container.replaceChildren(el('pre', 'diff-fallback', aggregated ? (diffText || '') : JSON.stringify(changes || [], null, 2)));
    });
  }
  function generatedImageNode(key, image) {
    const cached = state.nodes.get(key);
    if (cached) return cached;
    const params = new URLSearchParams({ threadId: state.selectedId, name: image.name });
    const url = '/api/images/generated?' + params;
    const figure = el('figure', 'generated-image');
    const preview = el('a', 'generated-image-preview');
    preview.href = url;
    preview.target = '_blank';
    preview.rel = 'noopener noreferrer';
    preview.setAttribute('aria-label', '打开原图');
    const img = el('img');
    img.alt = 'Codex 生成的图片';
    img.loading = 'lazy';
    img.decoding = 'async';
    preview.append(img);
    const caption = el('figcaption', 'generated-image-caption');
    const download = el('a', 'button secondary', '下载原图');
    download.href = url + '&download=1';
    download.download = image.name;
    caption.append(el('span', '', 'Codex 生成的图片'), download);
    const error = el('p', 'generated-image-error', '原图暂时无法读取。');
    error.hidden = true;
    img.addEventListener('error', () => { preview.hidden = true; download.hidden = true; error.hidden = false; });
    img.src = url;
    figure.append(preview, caption, error);
    state.nodes.set(key, figure);
    return figure;
  }
  const CHAT_ACTION_ICONS = {
    copy: {
      viewBox: '0 0 21 21',
      paths: ['M13.468 11.1216C13.468 10.4107 13.468 9.91717 13.4367 9.53369C13.4137 9.25191 13.3758 9.0622 13.3244 8.91846L13.2687 8.78858C13.1148 8.48652 12.8803 8.23344 12.593 8.05713L12.466 7.98584C12.308 7.90546 12.0963 7.84854 11.7209 7.81787C11.3374 7.78656 10.8439 7.78662 10.133 7.78662H7.29999C6.58895 7.78662 6.09562 7.78654 5.7121 7.81787C5.43015 7.84091 5.24064 7.87872 5.09686 7.93018L4.96698 7.98584C4.66487 8.13977 4.41184 8.37419 4.23554 8.66162L4.16522 8.78858C4.08477 8.94657 4.02794 9.15811 3.99725 9.53369C3.96594 9.91718 3.96503 10.4107 3.96503 11.1216V13.9546C3.96503 14.6656 3.96592 15.159 3.99725 15.5425C4.02796 15.9182 4.08471 16.1296 4.16522 16.2876L4.23554 16.4136C4.41185 16.7012 4.66472 16.9353 4.96698 17.0894L5.09686 17.146C5.24061 17.1974 5.43024 17.2343 5.7121 17.2573C6.09562 17.2887 6.58895 17.2896 7.29999 17.2896H10.133C10.8439 17.2896 11.3374 17.2886 11.7209 17.2573C12.0965 17.2266 12.308 17.1698 12.466 17.0894L12.593 17.019C12.8804 16.8427 13.1148 16.5897 13.2687 16.2876L13.3244 16.1577C13.3759 16.0139 13.4137 15.8244 13.4367 15.5425C13.468 15.159 13.468 14.6656 13.468 13.9546V11.1216ZM14.798 13.1196C15.2528 13.118 15.6011 13.1147 15.8879 13.0913C16.2634 13.0606 16.475 13.0038 16.633 12.9233L16.759 12.8521C17.0466 12.6757 17.2808 12.4228 17.4348 12.1206L17.4914 11.9907C17.5428 11.847 17.5797 11.6572 17.6027 11.3755C17.634 10.992 17.6349 10.4985 17.6349 9.7876V6.95459C17.6349 6.24355 17.6341 5.75022 17.6027 5.3667C17.5797 5.08484 17.5428 4.89522 17.4914 4.75147L17.4348 4.62158C17.2807 4.31933 17.0466 4.06645 16.759 3.89014L16.633 3.81982C16.475 3.73932 16.2636 3.68256 15.8879 3.65186C15.5044 3.62052 15.011 3.61963 14.3 3.61963H11.467C10.7561 3.61963 10.2626 3.62054 9.87909 3.65186C9.59738 3.67487 9.40759 3.71179 9.26386 3.76318L9.13397 3.81982C8.83175 3.97382 8.57885 4.20802 8.40253 4.49561L8.33124 4.62158C8.25079 4.77957 8.19396 4.99114 8.16327 5.3667C8.13984 5.65352 8.13561 6.00178 8.13397 6.45654H10.133C10.822 6.45654 11.3791 6.4559 11.8293 6.49268C12.2873 6.5301 12.6937 6.6093 13.0705 6.80127L13.2883 6.92334C13.7839 7.22739 14.1878 7.66313 14.4533 8.18408L14.5197 8.32666C14.6642 8.66318 14.7291 9.02433 14.7619 9.42529C14.7987 9.8755 14.798 10.4326 14.798 11.1216V13.1196ZM18.965 9.7876C18.965 10.4766 18.9657 11.0337 18.9289 11.4839C18.8961 11.8848 18.8311 12.246 18.6867 12.5825L18.6203 12.7251C18.3548 13.246 17.9509 13.6818 17.4553 13.9858L17.2365 14.1079C16.8599 14.2998 16.4541 14.3791 15.9963 14.4165C15.6592 14.444 15.2624 14.4481 14.7951 14.4497C14.7935 14.917 14.7894 15.3138 14.7619 15.6509C14.7292 16.0516 14.664 16.4122 14.5197 16.7485L14.4533 16.8911C14.1878 17.4122 13.7841 17.8487 13.2883 18.1528L13.0705 18.2749C12.6937 18.4669 12.2873 18.5461 11.8293 18.5835C11.3791 18.6203 10.822 18.6196 10.133 18.6196H7.29999C6.6109 18.6196 6.05394 18.6203 5.6037 18.5835C5.20305 18.5508 4.84233 18.4855 4.50604 18.3413L4.36347 18.2749C3.84243 18.0094 3.40584 17.6056 3.10175 17.1099L2.97968 16.8911C2.78787 16.5145 2.70849 16.1087 2.67108 15.6509C2.6343 15.2006 2.63495 14.6437 2.63495 13.9546V11.1216C2.63495 10.4326 2.63431 9.8755 2.67108 9.42529C2.7085 8.96729 2.78771 8.56084 2.97968 8.18408L3.10175 7.96631C3.40585 7.47049 3.84235 7.06679 4.36347 6.80127L4.50604 6.73486C4.84236 6.59059 5.20302 6.52542 5.6037 6.49268C5.9405 6.46516 6.33707 6.4601 6.80389 6.4585C6.8055 5.99167 6.81056 5.5951 6.83807 5.2583C6.87549 4.80047 6.95482 4.39471 7.14667 4.01807L7.26874 3.79932C7.5728 3.30371 8.00855 2.89973 8.52948 2.63428L8.67206 2.56787C9.00854 2.42345 9.36978 2.35844 9.77069 2.32568C10.2209 2.28891 10.778 2.28955 11.467 2.28955H14.3C14.9891 2.28955 15.546 2.2889 15.9963 2.32568C16.4541 2.3631 16.8599 2.44247 17.2365 2.63428L17.4553 2.75635C17.951 3.06044 18.3548 3.49703 18.6203 4.01807L18.6867 4.16065C18.8309 4.49694 18.8962 4.85765 18.9289 5.2583C18.9657 5.70854 18.965 6.2655 18.965 6.95459V9.7876Z'],
    },
    feedback: {
      viewBox: '0 0 16 16',
      paths: ['M12.438 5.813c.4 0 .724 0 1 .012.274.025.524.075.762.2.375.188.675.488.863.863.124.237.174.487.2.762.012.275.012.6.012 1V9.7c0 .425.012.725-.063 1a1.97 1.97 0 0 1-1.387 1.388c-.275.075-.587.062-1 .062-.1 0-.212.063-.262.163l-1.688 2.95-.037.062a.55.55 0 0 1-.488.2l-.212-.025c-1.213-.163-2-1.375-1.638-2.538l.25-.812h-.762a.53.53 0 0 1-.513-.538.53.53 0 0 1 .538-.512h1.45a.54.54 0 0 1 .5.688L9.5 13.275c-.15.5.15 1.025.65 1.15l1.5-2.637c.15-.263.387-.463.65-.575v-2.95c0-.488 0-.625-.025-.725a.95.95 0 0 0-.65-.65c-.1-.025-.238-.025-.725-.025a.53.53 0 0 1-.525-.525c0-.288.237-.525.525-.525zm.687 1.05c.075.137.125.262.163.4.074.275.062.587.062 1V11.1c.1 0 .15-.012.2-.025a.95.95 0 0 0 .65-.65c.025-.1.025-.238.025-.725V8.65c0-.413 0-.7-.012-.913-.013-.212-.05-.312-.088-.375a.9.9 0 0 0-.4-.4c-.062-.037-.162-.062-.375-.087-.062 0-.137 0-.225-.013M5.663.475l.212.038c1.213.15 2 1.362 1.638 2.524l-.25.813c.15 0 .275.012.387.025.3.012.575.062.825.2.513.262.875.75 1 1.312.063.275.038.55-.012.85-.063.288-.15.638-.275 1.063l-.213.8c-.15.563-.262 1-.512 1.325-.213.275-.5.487-.813.625-.387.15-.825.137-1.412.137H3.575c-.4 0-.725 0-1-.012-.262-.025-.525-.075-.762-.2a1.92 1.92 0 0 1-.863-.862 1.76 1.76 0 0 1-.187-.763c-.025-.275-.025-.6-.025-.987V6.3c0-.412 0-.725.062-1 .188-.675.713-1.2 1.4-1.387.263-.076.575-.063.988-.063a.29.29 0 0 0 .262-.163L5.138.737l.05-.062a.56.56 0 0 1 .475-.2m-1.3 3.738c-.15.262-.376.462-.65.575v2.95c0 .487 0 .625.024.725a.94.94 0 0 0 .663.65c.1.025.237.025.712.025h1.125c.675 0 .863 0 1.013-.063a.95.95 0 0 0 .375-.287c.1-.125.15-.3.338-.963l.212-.8c.125-.45.213-.75.25-.987.05-.238.038-.35.025-.425A.89.89 0 0 0 7.988 5c-.075-.037-.175-.062-.413-.087C7.338 4.9 7.013 4.9 6.563 4.9a.55.55 0 0 1-.425-.212.58.58 0 0 1-.088-.475l.463-1.475c.15-.513-.15-1.038-.638-1.163zm-1.7.687c-.088.013-.15.013-.2.025a.95.95 0 0 0-.65.65c-.025.1-.025.238-.025.725v1.063c0 .412 0 .687.012.9.025.212.05.312.088.375a.9.9 0 0 0 .4.4.9.9 0 0 0 .375.087c.075 0 .137.013.225.013a2.2 2.2 0 0 1-.163-.4c-.062-.275-.062-.588-.062-1z'],
    },
    speak: {
      viewBox: '0 0 20 20',
      paths: ['M9.75122 4.09203C9.75122 3.61482 9.21964 3.35044 8.84399 3.60277L8.77173 3.66039L6.55396 5.69262C6.05931 6.14604 5.43173 6.42255 4.7688 6.48461L4.48267 6.49828C3.52474 6.49851 2.74829 7.27565 2.74829 8.23363V11.7668C2.74829 12.7248 3.52474 13.501 4.48267 13.5012C5.24935 13.5012 5.98874 13.7889 6.55396 14.3069L8.77173 16.3401L8.84399 16.3967C9.21966 16.6493 9.75122 16.3858 9.75122 15.9084V4.09203ZM17.2483 10.0002C17.2483 8.67623 16.9128 7.43233 16.3235 6.34691L17.4924 5.71215C18.1849 6.9875 18.5784 8.4491 18.5784 10.0002C18.5783 11.5143 18.2033 12.9429 17.5413 14.1965C17.3697 14.5212 16.9675 14.6453 16.6428 14.4739C16.3182 14.3023 16.194 13.9001 16.3655 13.5754C16.9288 12.5086 17.2483 11.2927 17.2483 10.0002ZM13.9182 10.0002C13.9182 9.1174 13.6268 8.30445 13.135 7.64965L14.1985 6.85082C14.8574 7.72804 15.2483 8.81952 15.2483 10.0002L15.2336 10.3938C15.166 11.3044 14.8657 12.1515 14.3918 12.8743L14.3069 12.9797C14.0889 13.199 13.7396 13.2418 13.4709 13.0657C13.164 12.8643 13.0784 12.4528 13.2795 12.1457L13.4231 11.9084C13.6935 11.4246 13.8643 10.8776 13.9075 10.2942L13.9182 10.0002ZM13.2678 6.71801C13.5615 6.49772 13.978 6.55727 14.1985 6.85082L13.135 7.64965C12.9144 7.35599 12.9742 6.93858 13.2678 6.71801ZM16.5911 5.44555C16.9138 5.27033 17.3171 5.38949 17.4924 5.71215L16.3235 6.34691C16.1483 6.02419 16.2684 5.62081 16.5911 5.44555ZM11.0813 15.9084C11.0813 17.5226 9.22237 18.3912 7.9895 17.4202L7.87231 17.3205L5.65552 15.2873C5.33557 14.9941 4.91667 14.8313 4.48267 14.8313C2.7902 14.8311 1.41821 13.4594 1.41821 11.7668V8.23363C1.41821 6.54111 2.7902 5.16843 4.48267 5.1682L4.64478 5.16039C5.02003 5.12526 5.37552 4.96881 5.65552 4.71215L7.87231 2.67992L7.9895 2.58031C9.22237 1.60902 11.0813 2.47773 11.0813 4.09203V15.9084Z'],
    },
    share: {
      viewBox: '0 0 16 16',
      paths: ['M13.338 8.137c.287 0 .525.238.525.525V11.2c0 1.463-1.2 2.663-2.663 2.663H4.8A2.673 2.673 0 0 1 2.138 11.2V8.663c0-.288.237-.526.525-.526.3 0 .525.238.525.525V11.2c0 .888.725 1.613 1.612 1.613h6.4c.888 0 1.613-.726 1.613-1.613V8.663a.52.52 0 0 1 .525-.526', 'M7.463 2.475a.83.83 0 0 1 1.075 0l.074.063L11.2 5.125a.52.52 0 0 1 0 .75c-.2.2-.537.2-.737 0L8.524 3.938V9.5a.53.53 0 0 1-.525.525.53.53 0 0 1-.525-.525V3.938L5.537 5.875c-.2.2-.537.2-.737 0a.52.52 0 0 1 0-.75l2.587-2.587z'],
    },
    more: {
      viewBox: '0 0 16 16',
      paths: ['M3.338 6.813a1.187 1.187 0 1 1 0 2.375A1.19 1.19 0 0 1 2.138 8a1.19 1.19 0 0 1 1.2-1.187M8 6.813A1.18 1.18 0 0 1 9.188 8 1.18 1.18 0 0 1 8 9.188 1.18 1.18 0 0 1 6.813 8 1.18 1.18 0 0 1 8 6.813M12.663 6.813c.662 0 1.2.525 1.2 1.187a1.19 1.19 0 0 1-1.2 1.188 1.187 1.187 0 1 1 0-2.376'],
    },
    files: {
      viewBox: '0 0 16 16',
      paths: ['M3 2.5h3.4c1 0 1.6.8 1.6 1.8v9.2c0-1-.6-1.8-1.6-1.8H3V2.5Zm10 0H9.6C8.6 2.5 8 3.3 8 4.3v9.2c0-1 .6-1.8 1.6-1.8H13V2.5Z'],
    },
  };
  function chatActionIcon(name) {
    const spec = CHAT_ACTION_ICONS[name];
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', spec.viewBox);
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of spec.paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }
  function chatMessageActions(item, articleNode) {
    const bar = el('div', 'chat-message-actions');
    const makeBtn = (label, iconName, handler) => {
      const btn = el('button', 'chat-action-btn');
      btn.type = 'button';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      if (iconName) btn.append(chatActionIcon(iconName));
      btn.addEventListener('click', (event) => { event.stopPropagation(); handler(btn); });
      bar.append(btn);
      return btn;
    };
    makeBtn('复制', 'copy', async () => {
      try { await navigator.clipboard.writeText(articleNode._text || item.text || ''); toast('已复制'); }
      catch { toast('浏览器不允许复制，请手动选择文本复制。', true); }
    });
    makeBtn('反馈', 'feedback', (btn) => {
      bar.querySelectorAll('.chat-action-btn').forEach(b => b.removeAttribute('data-active'));
      btn.dataset.active = 'true';
    });
    let speaking = false;
    makeBtn('朗读', 'speak', (btn) => {
      if (!('speechSynthesis' in window)) { toast('当前浏览器不支持语音朗读。', true); return; }
      if (speaking) { window.speechSynthesis.cancel(); speaking = false; btn.dataset.active = 'false'; return; }
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance((articleNode._text || item.text || '').replace(/<template[\s\S]*?<\/template>/g, '').slice(0, 5000));
      utter.lang = 'zh-CN';
      utter.onend = () => { speaking = false; btn.dataset.active = 'false'; };
      utter.onerror = () => { speaking = false; btn.dataset.active = 'false'; };
      speaking = true; btn.dataset.active = 'true';
      window.speechSynthesis.speak(utter);
    });
    makeBtn('分享（在官方 ChatGPT 打开）', 'share', () => {
      if (state.selectedId) window.open(`https://chatgpt.com/c/${encodeURIComponent(state.selectedId)}`, '_blank', 'noopener,noreferrer');
    });
    makeBtn('会话附件', 'files', () => {
      $('files-button').click();
    });
    const moreWrap = el('div', 'chat-more-wrap');
    const moreBtn = makeBtn('更多', 'more', () => {
      const open = moreMenu.hidden;
      document.querySelectorAll('.chat-more-menu').forEach((m) => { m.hidden = true; });
      moreMenu.hidden = !open;
      moreBtn.setAttribute('aria-expanded', String(open));
    });
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    const moreMenu = el('div', 'chat-more-menu');
    moreMenu.setAttribute('role', 'menu');
    moreMenu.hidden = true;
    const addMoreItem = (label, fn) => {
      const item = el('button', 'chat-more-item', label);
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.addEventListener('click', (event) => {
        event.stopPropagation();
        moreMenu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
        fn();
      });
      moreMenu.append(item);
    };
    const threadRef = state.chatThreads.find((t) => t.id === state.selectedId) || { id: state.selectedId, title: state.meta?.title || '', kind: 'chat', chatSource: 'chatgpt', archived: Boolean(state.meta?.archived), gizmoId: state.meta?.gizmoId || null, projectRoute: state.meta?.projectRoute || '' };
    addMoreItem('重命名', () => {
      state.renamingThreadId = threadRef.id;
      renderThreads();
      const input = document.querySelector('.thread-rename-input');
      input?.focus();
      input?.select();
    });
    addMoreItem(threadRef.archived ? '取消归档' : '归档', () => toggleArchive(threadRef));
    addMoreItem('在官方 ChatGPT 中打开', () => {
      if (!state.selectedId) return;
      const project = chatProjectForThread(threadRef);
      const route = threadRef.projectRoute || project?.shortUrl || project?.id;
      const path = route ? `/g/${encodeURIComponent(route)}/c/${encodeURIComponent(state.selectedId)}` : `/c/${encodeURIComponent(state.selectedId)}`;
      window.open(`https://chatgpt.com${path}`, '_blank', 'noopener,noreferrer');
    });
    bar.append(moreWrap);
    moreWrap.append(moreBtn, moreMenu);
    return bar;
  }
  function itemNode(key, item, pendingLabel = '', turnStatus = '') {
    if (item.type === 'imageGeneration' && item.image) return generatedImageNode(`generated:${item.image.name}`, item.image);
    let node = state.nodes.get(key);
    const text = item.type === 'userMessage' ? userText(item) : item.type === 'agentMessage' ? item.text || '' : null;
    const imageParts = item.type === 'userMessage' ? userImageParts(item) : [];
    if (text !== null || imageParts.length) {
      if (!node) {
        const user = item.type === 'userMessage';
        node = el('article', `message${user ? ' user' : ''}`);
        const avatar = el('div', 'message-avatar', user ? '你' : '');
        avatar.setAttribute('aria-hidden', 'true');
        if (!user) avatar.append(el('span', 'chatgpt-mark'));
        node.append(avatar);
        const content = el('div', 'message-content');
        content.append(el('div', 'message-label'), el('div', 'message-body'));
        node.append(content); state.nodes.set(key, node);
      }
      node.classList.toggle('pending-message', Boolean(pendingLabel));
      if (item.id) node.dataset.messageId = item.id;
      const label = item.type === 'userMessage' ? `你${pendingLabel ? ` · ${pendingLabel}` : ''}` : state.viewKind === 'chat' ? '助手' : 'Codex';
      const labelNode = node.querySelector('.message-label');
      const labelChanged = labelNode.dataset.label !== label;
      if (labelChanged) { labelNode.textContent = label; labelNode.dataset.label = label; }
      if (pendingLabel && labelChanged) {
        const copy = el('button', 'copy-button', '复制原文'); copy.type = 'button';
        copy.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(node._text || ''); toast('已复制原文。重新发送前，请先核对会话记录。'); }
          catch { toast('浏览器不允许复制，请选中文本后手动复制。', true); }
        });
        labelNode.append(copy);
      }
      const renderKey = `${text ?? ''}\u0000${imageParts.length}\u0000${item.id || ''}`;
      if (node._renderKey !== renderKey) {
        const body = node.querySelector('.message-body');
        if (item.type === 'userMessage') {
          body.replaceChildren();
          if (imageParts.length) {
            const grid = el('div', 'user-message-images');
            const threadId = state.selectedId || state.thread?.id || '';
            imageParts.forEach((_, index) => {
              const src = '/api/thread-image?' + new URLSearchParams({
                threadId,
                itemId: item.id || '',
                index: String(index),
              });
              const link = el('a', 'user-message-image-link');
              link.href = src;
              link.target = '_blank';
              link.rel = 'noopener';
              const image = el('img', 'user-message-image');
              image.src = src;
              image.alt = `用户发送的图片 ${index + 1}`;
              image.loading = 'lazy';
              image.decoding = 'async';
              image.addEventListener('error', () => {
                link.classList.add('is-error');
                link.title = '图片文件已不存在或无法读取';
              });
              link.append(image);
              grid.append(link);
            });
            body.append(grid);
          }
          if (text) body.append(el('div', 'user-message-text', text));
        } else if (renderReply) {
          const workspace = state.workspaces.find(w => w.id === state.meta?.workspaceId);
          body.innerHTML = renderReply(text, workspace);
          enhanceCodeBlocks?.(body);
        } else body.replaceChildren(el('div', 'markdown-plain', text));
        node._renderKey = renderKey;
        node._text = text;
      }
      const showChatActions = state.viewKind === 'chat' && item.type === 'agentMessage' && !pendingLabel && turnStatus !== 'inProgress' && Boolean((item.text || '').trim());
      if (node._showChatActions !== showChatActions) {
        node.querySelector('.chat-message-actions')?.remove();
        node._showChatActions = showChatActions;
        if (showChatActions) node.querySelector('.message-content').append(chatMessageActions(item, node));
      }
    } else {
      if (!node) {
        node = el('details', 'tool-item'); node.append(el('summary'));
        node.addEventListener('toggle', () => {
          if (node.open) renderToolContent(node);
          else { node.querySelector('pre')?.remove(); node.querySelector('.diff-sections')?.remove(); node._renderedDiff = ''; delete node._text; }
        });
        state.nodes.set(key, node);
      }
      node._item = item;
      const status = { inProgress: '进行中', in_progress: '进行中', completed: '已完成', failed: '未完成', declined: '已拒绝' }[item.status];
      let summary = `${toolLabels[item.type] || '任务记录'}${status ? ` · ${status}` : ''}`;
      if (item.type === 'fileChange' && Array.isArray(item.changes) && item.changes.length) {
        summary = `文件更改 · ${item.changes.length} 个文件${status ? ` · ${status}` : ''}`;
      }
      if (node.firstChild.textContent !== summary) node.firstChild.textContent = summary;
      if (node.open) renderToolContent(node);
    }
    return node;
  }
  function renderToolContent(node) {
    const item = node._item;
    if (!item) return;
    if (item.type === 'fileChange') {
      renderDiffSections(node, item.changes);
      if (node.querySelector('.diff-sections')) return;
    }
    let content;
    if (item.type === 'commandExecution') content = [item.command, item.aggregatedOutput].filter(Boolean).join('\n\n');
    else if (item.type === 'reasoning') content = [...(item.summary || []), ...(item.content || [])].map(part => typeof part === 'string' ? part : part.text || '').join('\n');
    else if (item.text) content = item.text;
    else content = JSON.stringify(item, null, 2);
    let pre = node.querySelector('pre');
    if (!pre) { pre = el('pre'); node.append(pre); }
    if (node._text !== content) { pre.textContent = content || '正在处理…'; node._text = content; }
  }
  function renderMessages(forceBottom = false) {
    clearTimeout(state.renderTimer); state.renderTimer = null;
    state.renderAll = false; state.dirtyItems.clear();
    const viewport = $('messages');
    const nearBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 100;
    const children = [];
    const displayedImages = new Set();
    let count = 0;
    for (const turn of state.thread?.turns || []) {
      if (turn.itemsView === 'summary' && !turn.detailsComplete) {
        const details = el('button', 'text-button history-details', turn.detailsLoading ? '正在加载执行记录…' : turn.detailItems ? '加载更多执行记录' : '展开本回合执行记录');
        details.type = 'button'; details.disabled = Boolean(turn.detailsLoading);
        details.addEventListener('click', async () => {
          const threadId = state.selectedId;
          turn.detailsLoading = true; renderMessages();
          try {
            const result = await rpc('thread/details', { threadId, turnId: turn.id, cursor: turn.detailsCursor || null }, 90000);
            if (state.selectedId !== threadId) return;
            turn.summaryItems ||= [...turn.items];
            turn.detailItems = [...(turn.detailItems || []), ...result.data.map(entry => entry.item)];
            const ids = new Set(turn.detailItems.map(item => item.id));
            turn.items = [...turn.detailItems, ...turn.summaryItems.filter(item => !ids.has(item.id))];
            turn.detailsCursor = result.nextCursor; turn.detailsComplete = !result.nextCursor;
          } catch (error) { toast(errorMessage(error), true); }
          finally { turn.detailsLoading = false; if (state.selectedId === threadId) renderMessages(); }
        });
        children.push(details);
      }
      for (const item of turn.items || []) {
        if (item.type === 'imageGeneration' && item.image) displayedImages.add(item.image.name.toLowerCase());
        children.push(itemNode(`${turn.id}:${item.id}`, item, '', turn.status || '')); count++;
      }
      if (typeof turn.aggregatedDiff === 'string' && turn.aggregatedDiff.trim()) {
        children.push(turnDiffNode(turn.id, turn.aggregatedDiff)); count++;
      }
      if (turn.status === 'failed' || turn.status === 'interrupted') {
        children.push(el('p', `turn-note${turn.status === 'failed' ? ' error' : ''}`, turn.status === 'failed' ? `本次任务未完成：${turn.error?.message || '请检查网络或账户状态。'}` : '已停止本次任务。'));
      }
    }
    for (const image of state.thread?.generatedImages || []) {
      if (displayedImages.has(image.name.toLowerCase())) continue;
      children.push(generatedImageNode(`generated:${image.name}`, image)); count++;
    }
    for (const pending of state.optimistic.filter((p) => p.threadId === state.selectedId)) {
      children.push(itemNode(pending.id, { type: 'userMessage', content: [{ type: 'text', text: pending.text }] }, pending.queueFailed ? `排队发送失败${pending.queueError ? `：${pending.queueError}` : ''}` : pending.queuedForChat ? '已排队，当前回答结束后发送' : pending.uncertain ? '发送状态待核对' : pending.failed ? '发送未成功' : pending.notDelivered ? '任务已结束，引导未显示' : pending.accepted ? '已排队，等待引导' : pending.steering ? '引导发送中' : '发送中')); count++;
    }
    $('welcome').hidden = count > 0;
    $('welcome').classList.toggle('loading', state.viewKind === 'chat' && Boolean(state.selectedId) && state.openingChatId === state.selectedId);
    // Preserve unchanged nodes, text selections, open logs and decoded images.
    const list = $('message-list');
    let next = list.firstChild;
    for (const node of children) {
      if (node === next) next = next.nextSibling;
      else list.insertBefore(node, next);
    }
    while (next) { const stale = next; next = next.nextSibling; stale.remove(); }
    const retained = new Set(children);
    for (const [key, node] of state.nodes) if (!retained.has(node)) state.nodes.delete(key);
    if (forceBottom) olderScrollArmed = false;
    if (nearBottom || forceBottom) scrollMessagesToBottom(viewport, forceBottom);
  }
  function rememberRequestDraft(requestId, questionId, answer) {
    const key = String(requestId);
    if (!state.requestDrafts.has(key)) state.requestDrafts.set(key, Object.create(null));
    state.requestDrafts.get(key)[questionId] = answer;
  }
  // The static UI can refresh before the running gateway does. In that case
  // only an idle turn can accept a message reply via the original turn/send.
  function visibleRequests() {
    const list = [...state.requests.values()].filter(r => r.params?.threadId === state.selectedId);
    if (state.messageQuestions || state.needsHandoff || !latestQuestions || state.thread?.id !== state.selectedId) return list;
    for (const params of latestQuestions(state.thread)) {
      const id = JSON.stringify([params.threadId, params.itemId]);
      if (state.answered.has(id) || list.some(r => r.params.itemId === params.itemId)) continue;
      list.push({ id, params, method: 'item/tool/requestUserInput', local: true });
    }
    return list;
  }
  function turnOptions() {
    const options = { fast: !$('fast-control').hidden && $('fast-mode').checked };
    if (state.meta?.kind !== 'chat') options.mode = $('mode-select').value;
    if ($('model-select').value) options.model = $('model-select').value;
    if ($('effort-select').value) options.effort = $('effort-select').value;
    return options;
  }
  function renderRequests() {
    const container = $('requests');
    const requests = visibleRequests();
    const signature = JSON.stringify(requests);
    if (container.dataset.signature === signature) return;
    container.dataset.signature = signature;
    container.replaceChildren();
    container.hidden = !requests.length;
    for (const request of requests) {
      const card = el('form', 'request-card');
      card.dataset.requestId = String(request.id);
      const p = request.params || {};
      const isQuestion = request.method === 'item/tool/requestUserInput';
      const isApproval = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(request.method);
      card.append(el('h3', '', isQuestion ? '请你回答' : isApproval ? '这一步需要你确认' : '有一项请求等待处理'));
      if (isQuestion) {
        card.classList.add('question-card');
        const controls = [];
        const questions = p.questions || [];
        const fields = el('div', 'question-fields');
        for (const [index, question] of questions.entries()) {
          const field = el('fieldset', 'question-field');
          const title = question.question || question.title || question.header || '你的回答';
          field.append(el('legend', '', (questions.length > 1 ? (index + 1) + '. ' : '') + title));
          const saved = state.requestDrafts.get(String(request.id))?.[question.id] || '';
          const radios = [];
          const free = el('input');
          free.type = question.isSecret ? 'password' : 'text';
          free.autocomplete = 'off'; free.maxLength = 10000;
          for (const option of question.options || []) {
            const value = typeof option === 'string' ? option : option?.label;
            if (!value) continue;
            const label = el('label', 'answer-option');
            const input = el('input'); input.type = 'radio'; input.name = `q-${String(request.id)}-${index}`;
            input.value = value; input.checked = saved === value;
            const text = el('span', '', value);
            if (option.description) text.append(el('small', '', option.description));
            label.append(input, text); field.append(label); radios.push(input);
            input.addEventListener('change', () => {
              free.value = ''; rememberRequestDraft(request.id, question.id, value); updateProgress();
            });
          }
          free.setAttribute('aria-label', radios.length ? '或输入自己的回答' : title);
          free.placeholder = radios.length ? '或输入自己的回答…' : '输入你的回答…';
          if (!radios.some(r => r.checked)) free.value = saved;
          free.addEventListener('input', () => {
            for (const radio of radios) radio.checked = false;
            if (!question.isSecret) rememberRequestDraft(request.id, question.id, free.value);
            updateProgress();
          });
          field.append(free); fields.append(field);
          controls.push({ question, free, getAnswer: () => free.value.trim() || radios.find(r => r.checked)?.value });
        }
        const actions = el('div', 'request-actions');
        const note = el('small', 'question-note');
        note.setAttribute('role', 'status');
        const submit = el('button', 'button primary', '提交回答');
        submit.type = 'submit'; submit.disabled = !canWork() || state.responding.has(request.id);
        actions.append(note, submit); card.append(fields, actions);
        function updateProgress() {
          const n = controls.filter(c => c.getAnswer()).length;
          note.textContent = controls.length > 1 ? '已答 ' + n + ' / ' + controls.length :
            n ? '已填写，提交后发送' : controls[0]?.question.options?.length ? '可选一项或自行填写' : '请输入回答';
        }
        updateProgress();
        card.addEventListener('submit', async event => {
          event.preventDefault();
          const answers = Object.create(null);
          for (const control of controls) {
            const answer = control.getAnswer();
            if (!answer) {
              note.textContent = '请回答每一个问题';
              control.free.closest('fieldset').scrollIntoView({ block: 'nearest' });
              return;
            }
            answers[control.question.id] = { answers: [answer] };
          }
          if (controls.length) await respondToRequest(request, { answers }, card);
        });
      } else if (isApproval) {
        const description = p.reason || (request.method.includes('fileChange') ? 'Codex 请求修改工作区中的文件。' : 'Codex 请求执行以下操作。');
        card.append(el('p', '', description));
        if (p.command) card.append(el('pre', '', p.command));
        if (p.cwd) card.append(el('p', '', `工作目录：${p.cwd}`));
        const requestedItem = state.thread?.turns?.find((turn) => turn.id === p.turnId)?.items?.find((item) => item.id === p.itemId);
        const changes = p.changes || requestedItem?.changes;
        if (changes) card.append(el('pre', '', typeof changes === 'string' ? changes : JSON.stringify(changes, null, 2)));
        const actions = el('div', 'request-actions');
        for (const [decision, title, style] of [['accept', '允许这一次', 'primary'], ['decline', '拒绝', 'secondary'], ['cancel', '取消本次任务', 'secondary']]) {
          const button = el('button', `button ${style}`, title); button.type = 'button'; button.dataset.decision = decision; button.disabled = !canWork();
          button.addEventListener('click', () => respondToRequest(request, { decision }, card)); actions.append(button);
        }
        card.append(actions);
      } else {
        card.append(el('p', '', '这个操作暂不能在此页面处理。请在家里的工作台查看，或停止本次任务。'));
      }
      card.addEventListener('submit', (event) => event.preventDefault());
      if (state.responding.has(request.id)) {
        card.setAttribute('aria-busy', 'true');
        for (const control of card.querySelectorAll('button,input')) control.disabled = true;
      }
      container.append(card);
    }
  }
  async function respondToRequest(request, result, card) {
    if (!canWork() || state.responding.has(request.id)) return;
    const threadId = request.params.threadId;
    if (threadId !== state.selectedId) return;
    if (state.needsHandoff) { toast('请先接管这段桌面会话。', true); return; }
    state.responding.add(request.id);
    card.setAttribute('aria-busy', 'true');
    for (const control of card.querySelectorAll('button,input')) control.disabled = true;
    try {
      let reply;
      if (request.local) {
        const text = replyText(request.params.questions, result.answers);
        reply = await rpc('turn/send', { threadId, text, clientMessageId: request.params.itemId, ...turnOptions() }, 90000);
        state.answered.add(request.id);
      } else {
        reply = await rpc('request/respond', { requestId: request.id, result,
          ...(request.params.fromMessage ? { options: turnOptions() } : {}) }, 90000);
      }
      if (reply?.turn?.id && state.selectedId === threadId) {
        const turn = mergeTurn(ensureTurn(reply.turn.id), reply.turn);
        if (turn.status === 'inProgress') state.activeTurnId = turn.id;
        scheduleRender();
      }
      state.requests.delete(String(request.id)); state.requestDrafts.delete(String(request.id));
      renderRequests(); renderThreads(); updateComposer();
      if (request.method === 'item/tool/requestUserInput') toast('回答已提交');
    } catch (error) {
      const message = request.local && error.code === 'TURN_ACTIVE'
        ? '当前服务还在使用旧版，选择已保留，请在本轮结束后提交。' : errorMessage(error);
      if (error.code === 'REQUEST_EXPIRED') {
        state.requests.delete(String(request.id)); state.requestDrafts.delete(String(request.id)); renderRequests(); renderThreads(); updateComposer();
      }
      toast(message, true);
    } finally {
      state.responding.delete(request.id);
      for (const current of $('requests').children) {
        if (current.dataset.requestId !== String(request.id)) continue;
        current.removeAttribute('aria-busy');
        for (const c of current.querySelectorAll('button,input')) c.disabled = c.tagName === 'BUTTON' && !canWork();
      }
    }
  }
  const goalStatusNames = { active: '进行中', paused: '已暂停', blocked: '需要补充信息', usageLimited: '额度已用完', budgetLimited: '已达到预算', complete: '已完成' };
  function renderGoal() {
    const goal = state.goals.get(state.selectedId);
    $('goal-panel').hidden = !goal || state.viewKind === 'chat' || state.needsHandoff;
    if (!goal) return;
    $('goal-status').textContent = `/goal · ${goalStatusNames[goal.status] || goal.status}`;
    $('goal-objective').textContent = goal.objective;
    $('goal-usage').textContent = `已用 ${Number(goal.tokensUsed || 0).toLocaleString()} tokens${goal.tokenBudget ? ' / ' + Number(goal.tokenBudget).toLocaleString() : ''} · ${Math.floor((goal.timeUsedSeconds || 0) / 60)} 分钟`;
    $('goal-toggle').textContent = goal.status === 'active' ? '暂停' : '继续';
    for (const id of ['goal-toggle', 'goal-edit', 'goal-clear']) $(id).disabled = !canWork() || state.goalBusy || state.needsHandoff;
  }
  async function loadGoal(threadId) {
    const version = state.goalVersions.get(threadId) || 0;
    try {
      const result = await rpc('goal/get', { threadId });
      if ((state.goalVersions.get(threadId) || 0) === version) state.goals.set(threadId, result.goal);
      renderGoal();
    } catch (error) { if (state.selectedId === threadId) toast('/goal 状态读取失败：' + errorMessage(error), true); }
  }
  function openGoalDialog(objective) {
    if (state.viewKind === 'chat') { toast('请切换到 Codex 会话使用 /goal。', true); return; }
    if (!state.selectedId) { showNewThreadDialog(); toast('先选择工作区并创建会话，再设置目标。'); return; }
    if (state.needsHandoff) { showContinueDialog(); return; }
    const goal = state.goals.get(state.selectedId);
    $('goal-dialog').dataset.threadId = state.selectedId;
    $('goal-input').value = objective ?? goal?.objective ?? '';
    $('goal-budget').value = goal?.tokenBudget ?? '';
    $('goal-error').hidden = true;
    $('goal-dialog').showModal();
  }
  async function changeGoal(method, params = {}, threadId = state.selectedId) {
    if (!threadId || state.goalBusy || !canWork()) return false;
    state.goalBusy = true; $('goal-save').disabled = true; updateComposer();
    try {
      const result = await rpc(method, { threadId, ...params });
      state.goals.set(threadId, method === 'goal/clear' ? null : result.goal);
      renderGoal();
      return true;
    } catch (error) {
      if ($('goal-dialog').open) { $('goal-error').textContent = errorMessage(error); $('goal-error').hidden = false; }
      else toast(errorMessage(error), true);
      return false;
    } finally { state.goalBusy = false; $('goal-save').disabled = false; updateComposer(); }
  }
  async function runGoalCommand(command) {
    if (state.viewKind === 'chat') { toast('请切换到 Codex 会话使用 /goal。', true); return; }
    if (currentAttachments().length) { toast('请先单独发送附件，再设置目标。', true); return; }
    if (state.needsHandoff) { showContinueDialog(); return; }
    if (!state.selectedId || !command) { openGoalDialog(command || undefined); return; }
    const action = command.toLowerCase();
    const result = action === 'clear' ? await changeGoal('goal/clear')
      : ['pause', 'resume'].includes(action) ? await changeGoal('goal/set', { status: action === 'pause' ? 'paused' : 'active' })
        : await changeGoal('goal/set', { objective: command, status: 'active' });
    if (result && /^\/goal(?:\s|$)/i.test($('message-input').value.trim())) {
      $('message-input').value = '';
      state.drafts.set(state.selectedId, '');
      resizeInput();
      updateComposer();
    }
  }
  async function runCompactCommand() {
    const availability = compactAvailability();
    if (!availability.ok) { toast(availability.reason, true); return false; }
    const threadId = state.selectedId;
    $('message-input').value = ''; state.drafts.set(threadId, '');
    state.slashDismissedValue = null; state.slashActiveId = '';
    state.compacting.add(threadId);
    resizeInput();
    renderSlashMenu();
    updateComposer();
    try {
      await rpc('thread/compact', { threadId }, 90000);
      if (state.selectedId === threadId) updateComposer();
      return true;
    } catch (error) {
      const uncertain = Boolean(error?.uncertain) || ['RPC_TIMEOUT', 'CONNECTION_LOST'].includes(error?.code);
      if (!uncertain) state.compacting.delete(threadId);
      if (!uncertain && state.selectedId === threadId && !$('message-input').value) {
        $('message-input').value = '/compact';
        state.drafts.set(threadId, '/compact');
        state.slashDismissedValue = '/compact';
        resizeInput();
      }
      toast(`${uncertain ? '压缩结果尚未确认' : '无法整理上下文'}：${errorMessage(error)}`, true);
      updateComposer();
      return false;
    }
  }
  async function sendMessage() {
    if (blockWhileAutoContinuing()) return;
    let text = $('message-input').value.trim();
    const attachments = [...currentAttachments()];
    let selectedSkill = null;
    if (!canWork()) return;
    const inChatView = state.viewKind === 'chat' || state.meta?.kind === 'chat';
    if (inChatView) {
      if (!text && !attachments.length) return;
      if (state.sending || state.uploading) return;
      if (state.meta?.archived) { toast('已归档的 ChatGPT 对话请先取消归档再发送。', true); return; }
      if (text.startsWith('/') && parseSlashText(text)) { toast('聊天页直接输入问题即可，不需要斜杠命令。', true); return; }
      const queuedForChat = Boolean(state.activeTurnId);
      let pending = null;
      state.sending = true;
      updateComposer();
      try {
        if (!state.selectedId || state.meta?.draft) {
          const draftInput = $('message-input').value;
          if (!state.selectedId) {
            const ok = await createThread('chat');
            if (!ok) return;
            $('message-input').value = draftInput;
          }
        }
        const threadId = state.selectedId;
        const clientMessageId = crypto.randomUUID();
        const pendingText = [text || '请查看附加文件。', attachments.length ? '附件：' + attachments.map((f) => f.name).join('、') : ''].filter(Boolean).join('\n');
        pending = { id: `optimistic-${clientMessageId}`, threadId, steering: false, queuedForChat, text: pendingText, knownTurnIds: (state.thread?.turns || []).map((t) => t.id) };
        state.optimistic.push(pending);
        $('message-input').value = ''; state.drafts.set(threadId, ''); state.attachments.delete(threadId);
        resizeInput(); renderMessages(true); renderAttachments();
        const model = $('model-select').value || state.meta?.model || 'auto';
        const result = await rpc('turn/send', { threadId, text, clientMessageId, attachments: attachments.map((f) => f.path), model, chatSource: 'chatgpt', queue: queuedForChat }, 120000);
        if (result.queued) {
          pending.accepted = true;
          pending.queuedForChat = true;
        } else {
          state.optimistic = state.optimistic.filter((p) => p !== pending);
        }
        if (result.replacedDraftId) {
          state.chatThreads = state.chatThreads.filter((t) => t.id !== result.replacedDraftId);
          state.drafts.delete(result.replacedDraftId);
        }
        const newId = result.conversationId || threadId;
        if (newId !== threadId || result.meta) {
          state.selectedId = newId;
          rememberSelectedThread(newId);
          if (result.meta) {
            state.meta = result.meta;
            state.chatThreads = [result.meta, ...state.chatThreads.filter((t) => t.id !== newId)];
          }
        }
        if (!result.queued && result.turn && result.turn.items?.length) {
          const turn = ensureTurn(result.turn.id);
          if (turn) mergeTurn(turn, result.turn);
          // Keep the user message visible under turn-... until canonical refresh arrives
          const userTurnId = 'turn-' + result.turn.id;
          if (!state.thread.turns.some((t) => t.id === userTurnId) && result.items) {
            state.thread.turns.push({ id: userTurnId, status: 'completed', items: result.items.filter((i) => i.type === 'userMessage') });
          }
        }
        if (!result.queued) state.activeTurnId = result.turn?.status === 'inProgress' ? result.turn.id : null;
        updateTitle(); renderThreads(); renderMessages(true); updateComposer();
      } catch (error) {
        state.optimistic = state.optimistic.filter((p) => p !== pending);
        if (!queuedForChat) state.activeTurnId = null;
        if (error.uncertain) toast('网络等待超时，请检查对话是否已开始回复（不会自动重发）。', true);
        else {
          toast(errorMessage(error), true);
          if (!$('message-input').value) { $('message-input').value = text; if (state.selectedId) { state.drafts.set(state.selectedId, text); state.attachments.set(state.selectedId, attachments); } resizeInput(); renderAttachments(); }
        }
      } finally { state.sending = false; renderMessages(); updateComposer(); }
      return;
    }
    if (text === '/') { toast('请选择命令或技能，或继续输入内容。', true); return; }
    const slash = parseSlashText(text);
    if (slash) {
      const command = slash.name.toLocaleLowerCase();
      if (command === 'compact') {
        if (slash.rest) { toast('/compact 不接受附加文字；请在输入框中只保留 /compact。', true); return; }
        if (attachments.length) { toast('压缩上下文时输入框需为空，请先移除附件。', true); return; }
        await runCompactCommand();
        return;
      }
      if (command === 'goal') { await runGoalCommand(slash.rest); return; }
      const skillThreadId = state.selectedId;
      if (skillThreadId && state.viewKind !== 'chat' && !state.needsHandoff && !state.meta?.archived) {
        await loadSkills(skillThreadId);
        if (state.selectedId !== skillThreadId) return;
        if (state.skillsError) { toast(`技能列表读取失败：${state.skillsError}`, true); return; }
        if (state.skillsThreadId !== skillThreadId || state.skillsLoading) { toast('技能列表尚未就绪，请稍后重试。', true); return; }
      }
      selectedSkill = state.skills.find((skill) => skill.name === slash.name)
        || state.skills.find((skill) => skill.name.toLocaleLowerCase() === command)
        || null;
      if (!selectedSkill) { toast(`不支持的斜杠命令 /${slash.name}，未发送给模型。`, true); return; }
      const unavailable = skillCommandAvailability();
      if (unavailable) { toast(unavailable, true); return; }
      text = slash.rest;
    }
    if ((!text && !attachments.length && !selectedSkill) || state.sending || state.uploading) return;
    if (state.needsHandoff) { showContinueDialog(); return; }
    if (!state.selectedId) {
      if (state.viewKind === 'codex') showNewThreadDialog();
      else if (await createThread('chat')) await sendMessage();
      return;
    }
    const threadId = state.selectedId;
    const steering = Boolean(state.activeTurnId);
    const expectedTurnId = state.activeTurnId;
    const clientMessageId = crypto.randomUUID();
    const pendingText = [
      text || (attachments.length ? '请查看附加文件。' : ''),
      attachments.length ? '附件：' + attachments.map(f => f.name).join('、') : '',
      selectedSkill ? `[技能] ${selectedSkill.name}` : '',
    ].filter(Boolean).join('\n');
    const pending = { id: `optimistic-${clientMessageId}`, threadId, steering, expectedTurnId, text: pendingText, knownTurnIds: (state.thread?.turns || []).map((turn) => turn.id) };
    state.optimistic.push(pending);
    state.sending = true;
    $('message-input').value = ''; state.drafts.set(threadId, ''); resizeInput(); renderMessages(true); updateComposer();
    const params = { threadId, text, clientMessageId, attachments: attachments.map(f => f.path), ...(selectedSkill ? { skillId: selectedSkill.id } : {}) };
    if (steering) params.expectedTurnId = expectedTurnId;
    else {
      params.fast = !$('fast-control').hidden && $('fast-mode').checked;
      if (state.meta?.kind !== 'chat') params.mode = $('mode-select').value;
      if ($('model-select').value) params.model = $('model-select').value;
      if ($('effort-select').value) params.effort = $('effort-select').value;
    }
    if (!steering) Object.assign(params, turnOptions());
    state.attachments.delete(threadId); renderAttachments();
    try {
      const result = await rpc(steering ? 'turn/steer' : 'turn/send', params, 90000);
      if (steering && !result.turn) {
        pending.accepted = true;
        if (state.selectedId === threadId) renderMessages();
      } else if (state.selectedId === threadId && result.turn?.id) {
        pending.turnId = result.turn.id;
        const turn = ensureTurn(result.turn.id);
        mergeTurn(turn, result.turn);
        state.activeTurnId = turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted' ? null : turn.id;
        if (turn.items.some((i) => i.type === 'userMessage')) state.optimistic = state.optimistic.filter((p) => p !== pending);
      }
    } catch (error) {
      pending.uncertain = Boolean(error.uncertain); pending.failed = !pending.uncertain;
      toast(errorMessage(error), true);
      if (!error.uncertain && state.selectedId === threadId && !$('message-input').value) {
        $('message-input').value = text;
        state.attachments.set(threadId, attachments);
        state.optimistic = state.optimistic.filter((p) => p !== pending);
        resizeInput();
      }
    } finally { state.sending = false; renderMessages(); updateComposer(); }
  }
  const supportsFieldSizing = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');
  function resizeInput() {
    if (supportsFieldSizing) return;
    const input = $('message-input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }
  async function syncHistory() {
    if (state.historySyncing || !state.ready) return;
    if (state.viewKind === 'chat') { await loadChatGptThreads({ silent: false }); return; }
    state.historySyncing = true; renderThreads();
    try {
      const result = await rpc('history/sync', {}, 90000);
      applyWorkspaceData(result); state.threads = result.threads; state.history = result.history;
      renderThreads();
      if (result.history.error) toast(result.history.error, true);
    } catch (error) { toast(errorMessage(error), true); }
    finally { state.historySyncing = false; renderThreads(); }
  }
  function showContinueDialog() {
    if (!state.needsHandoff || state.sharedBackend) return;
    $('desktop-idle').checked = false; $('resume-desktop').disabled = true;
    $('continue-error').hidden = true; $('continue-dialog').showModal();
  }
  async function continueDesktop(mode) {
    if (state.continuing) return;
    const threadId = state.selectedId;
    state.continuing = true; $('resume-desktop').disabled = true; $('fork-desktop').disabled = true;
    try {
      const result = await rpc('thread/continue', { threadId, mode, confirmDesktopIdle: $('desktop-idle').checked }, 90000);
      if (!state.threads.some(t => t.id === result.meta.id)) state.threads.unshift(result.meta);
      if (result.meta) { result.meta.released = false; result.meta.webHoldsThread = true; }
      $('continue-dialog').close();
      if (await openThread(result.thread.id)) {
        updateComposer();
        toast(mode === 'resume' ? '已恢复原会话，可以继续发送消息。' : '已创建带上下文的续聊分支。');
      }
    } catch (error) { $('continue-error').textContent = errorMessage(error); $('continue-error').hidden = false; }
    finally { state.continuing = false; $('fork-desktop').disabled = false; $('resume-desktop').disabled = !$('desktop-idle').checked; updateComposer(); }
  }
  $('sync-history').addEventListener('click', syncHistory);
  $('history-filter').addEventListener('change', renderThreads);
  $('history-workspace').addEventListener('change', renderThreads);
  $('continue-desktop').addEventListener('click', showContinueDialog);
  $('force-takeover').addEventListener('click', async () => {
    const threadId = state.selectedId;
    if (!threadId || state.continuing) return;
    const phrase = window.prompt('确认强制切到 Pocket：本机 Codex 当前回合会被请求停止。输入 takeover 或 TAKE_OVER 继续。');
    if (phrase === null) return;
    const normalized = phrase.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (!['TAKEOVER', 'TAKE_OVER'].includes(normalized)) {
      $('continue-error').textContent = '确认词不正确，请输入 takeover 或 TAKE_OVER。';
      $('continue-error').hidden = false;
      return;
    }
    $('continue-error').hidden = true;
    state.continuing = true; $('force-takeover').disabled = true;
    try {
      const result = await rpc('thread/continue', { threadId, mode: 'resume', forceTakeover: true, forcePhrase: normalized === 'TAKEOVER' ? 'TAKE_OVER' : normalized }, 90000);
      if (result.meta) { result.meta.released = false; result.meta.webHoldsThread = true; }
      $('continue-dialog').close();
      if (await openThread(result.thread.id)) {
        state.needsHandoff = false; updateComposer();
        toast('已强制切到 Pocket。桌面端请退出并重新启动 Codex。');
      }
    } catch (error) { $('continue-error').textContent = errorMessage(error); $('continue-error').hidden = false; }
    finally { state.continuing = false; $('force-takeover').disabled = false; updateComposer(); }
  });
  $('release-desktop').addEventListener('click', async () => {
    const threadId = state.selectedId;
    if (threadId) await releaseOwnedThread(threadId);
  });
  $('thread-lock-toggle').addEventListener('click', async () => {
    const thread = state.threads.find(item => item.id === state.selectedId) || state.meta;
    if (thread) await toggleThreadOwnership(thread);
  });
  $('ownership-switch-button').addEventListener('click', runOwnershipHandoff);
  $('close-continue').addEventListener('click', () => $('continue-dialog').close());
  $('desktop-idle').addEventListener('change', () => { $('resume-desktop').disabled = !$('desktop-idle').checked || state.continuing; });
  $('resume-desktop').addEventListener('click', () => continueDesktop('resume'));
  $('fork-desktop').addEventListener('click', () => continueDesktop('fork'));
  async function loadOlderHistory() {
    if (state.loadingOlder || !state.nextHistoryCursor) return;
    const threadId = state.selectedId, viewport = $('messages'), height = viewport.scrollHeight, top = viewport.scrollTop;
    state.loadingOlder = true; updateComposer();
    try {
      const result = await rpc('thread/more', { threadId, cursor: state.nextHistoryCursor }, 90000);
      if (state.selectedId !== threadId) return;
      const ids = new Set(state.thread.turns.map(t => t.id));
      state.thread.turns = [...result.thread.turns.filter(t => !ids.has(t.id)), ...state.thread.turns];
      state.nextHistoryCursor = result.nextCursor;
      renderMessages(); viewport.scrollTo({ top: top + viewport.scrollHeight - height, behavior: 'instant' });
    } catch (error) { toast(errorMessage(error), true); }
    finally { state.loadingOlder = false; updateComposer(); }
  }
  $('load-older').addEventListener('click', loadOlderHistory);
  $('messages').addEventListener('wheel', (event) => { if (event.deltaY < 0) olderScrollArmed = true; }, { passive: true });
  $('messages').addEventListener('touchstart', () => { olderScrollArmed = true; }, { passive: true });
  $('messages').addEventListener('pointerdown', () => { olderScrollArmed = true; });
  $('messages').addEventListener('keydown', (event) => {
    if (['PageUp', 'ArrowUp', 'Home'].includes(event.key)) olderScrollArmed = true;
  });
  $('messages').addEventListener('scroll', () => {
    if (!olderScrollArmed || state.loadingOlder || !state.nextHistoryCursor) return;
    if ($('messages').scrollTop <= 120) {
      olderScrollArmed = false;
      loadOlderHistory();
    }
  }, { passive: true });
  function currentAttachments() { return state.attachments.get(state.selectedId) || []; }
  function renderAttachments() {
    const container = $('attachments');
    const files = currentAttachments();
    const signature = JSON.stringify(files);
    if (container.dataset.signature === signature) return;
    container.dataset.signature = signature;
    container.replaceChildren(); container.hidden = !files.length;
    for (const file of files) {
      const chip = el('span', 'attachment-chip'); chip.append(el('span', '', file.name));
      const remove = el('button', '', '×'); remove.type = 'button'; remove.setAttribute('aria-label', '移除附件 ' + file.name);
      remove.addEventListener('click', () => { state.attachments.set(state.selectedId, currentAttachments().filter(f => f.path !== file.path)); updateComposer(); });
      chip.append(remove); container.append(chip);
    }
  }
  function attachFile(threadId, file) {
    const list = state.attachments.get(threadId) || [];
    if (list.some(f => f.path === file.path)) return;
    if (list.length >= 8) throw new Error('每条消息最多附加 8 个文件，文件仍可在文件面板中找到。');
    if (file.size > 25 * 1024 * 1024) throw new Error('附件不能超过 25 MB。');
    state.attachments.set(threadId, [...list, file]); updateComposer();
  }
  function fileUrl(action, meta, options) {
    const scope = meta.kind === 'chat' ? { threadId: meta.id } : { workspaceId: meta.workspaceId };
    return '/api/files/' + action + '?' + new URLSearchParams({ ...scope, ...options });
  }
  function chooseFiles() {
    if (!state.selectedId && state.viewKind !== 'chat') { showNewThreadDialog(); toast('先选择工作区并创建会话，再上传附件。'); return; }
    if (state.uploading) return;
    $('file-input').click();
  }
  async function uploadFiles(fileList) {
    if (!fileList.length || state.uploading || (!state.selectedId && state.viewKind !== 'chat')) return;
    state.uploading = true; updateComposer();
    let uploaded = 0;
    try {
      if (!state.selectedId && !await createThread('chat')) return;
      const threadId = state.selectedId, meta = state.meta;
      for (const file of fileList) {
        if (file.size > 25 * 1024 * 1024) throw new Error(file.name + ' 超过 25 MB。');
        $('upload-status').textContent = '正在上传 ' + file.name;
        const response = await fetch(fileUrl('upload', meta, { name: file.name }), {
          method: 'POST', mode: 'same-origin', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream', ...postRequestHeaders }, body: file,
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '上传失败');
        uploaded++;
        attachFile(threadId, result);
      }
      toast(`已上传 ${uploaded} 个文件，发送消息后即可处理附件。`);
    } catch (error) { toast(errorMessage(error), true); }
    finally {
      state.uploading = false; $('upload-status').textContent = ''; $('file-input').value = ''; updateComposer();
      if ($('files-dialog').open) loadFiles(state.filesPath);
    }
  }
  async function loadFiles(path = '') {
    const sequence = ++state.filesSequence;
    const meta = state.threads.find(t => t.id === state.filesThread);
    if (!meta) return;
    $('files-status').textContent = '正在读取…'; $('files-list').replaceChildren();
    try {
      const result = await api(fileUrl('list', meta, { path }));
      if (sequence !== state.filesSequence) return;
      state.filesPath = result.path; $('files-path').value = result.path;
      $('files-up').disabled = !result.path;
      $('files-status').textContent = result.truncated ? '仅显示前 500 项。' : `${result.entries.length} 项`;
      for (const file of result.entries) {
        const row = el('div', 'file-row');
        row.dataset.path = file.path;
        const name = el('button', 'file-name', (file.directory ? '▱ ' : '◇ ') + file.name);
        name.type = 'button';
        if (file.directory) { name.type = 'button'; name.addEventListener('click', () => loadFiles(file.path)); }        else name.addEventListener('click', () => openPreview(meta, file));
        row.append(name);
        if (!file.directory) {
          row.append(el('small', 'muted', formatSize(file.size)));
          const attach = el('button', 'text-button', '附加'); attach.type = 'button'; attach.disabled = file.size > 25 * 1024 * 1024;
          attach.addEventListener('click', () => { try { attachFile(meta.id, file); toast('已附加：' + file.name); } catch (e) { toast(e.message, true); } }); row.append(attach);
        }
        $('files-list').append(row);
      }
    } catch (error) { if (sequence === state.filesSequence) $('files-status').textContent = errorMessage(error); }
  }
  function previewActions(meta, file) {
    const actions = $('files-preview-actions');
    actions.replaceChildren();
    actions.hidden = false;
    const download = el('a', 'button secondary', '下载');
    download.href = fileUrl('download', meta, { path: file.path });
    download.download = file.name;
    actions.append(download);
    if (Number.isFinite(file.size) && file.size <= 25 * 1024 * 1024) {      const attach = el('button', 'text-button', '附加到消息'); attach.type = 'button';
      attach.addEventListener('click', () => { try { attachFile(meta.id, file); toast('已附加：' + file.name); } catch (e) { toast(e.message, true); } });
      actions.append(attach);
    }
    const copy = el('button', 'text-button', '复制路径'); copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(file.path); toast('已复制工作区相对路径'); }
      catch { toast('当前浏览器不允许复制，请手动选择路径。', true); }
    });
    actions.append(copy);
  }
  function showPreviewContent(content, note = '') {
    const pane = $('files-preview-content');
    pane.replaceChildren(content);
    if (pane !== $('message-list')) bindPreviewLinks(pane);
    if (note) pane.append(el('p', 'files-preview-truncated', note));
    pane.scrollTop = 0;
  }
  function bindPreviewLinks(container) {
    for (const link of container.querySelectorAll('[data-preview-path]')) {
      link.addEventListener('click', event => {
        event.preventDefault();
        const target = link.dataset.previewPath;
        const meta = state.threads.find(t => t.id === state.filesThread);
        if (meta) openPreview(meta, { path: target, name: target.split('/').pop(), size: 0 });
      });
    }
  }
  async function openPreviewFromReply(path) {
    if (!state.selectedId) { toast('先选择一个会话，再打开工作区文件。', true); return; }
    const meta = state.threads.find(t => t.id === state.selectedId);
    if (!meta || meta.kind === 'chat') { toast('当前会话没有可预览的工作区。', true); return; }
    state.filesThread = state.selectedId;
    $('files-title').textContent = '工作区文件';
    $('files-description').textContent = '选择文件进行只读预览，也可下载或附加到当前消息。';
    $('files-workspace').textContent = state.workspaces.find(w => w.id === meta.workspaceId)?.name || '当前工作区';
    $('files-path-form').hidden = false;
    const dialog = $('files-dialog');
    dialog.classList.remove('side-panel');
    dialog.classList.add('inline-preview');
    if (!mobileLayout.matches) document.body.classList.add('files-side-open');
    if (!dialog.open) dialog.show();
    const directory = path.split('/').slice(0, -1).join('/');
    await loadFiles(directory);
    await openPreview(meta, { path, name: path.split('/').pop(), size: 0 });
  }
  function openChatGptArtifact(button) {
    const artifact = button.closest('.cg-writing-artifact');
    const template = artifact?.querySelector(':scope > template.cg-writing-template');
    if (!template) return;
    const title = artifact.querySelector('.cg-writing-title')?.textContent?.trim() || '附件';
    state.filesThread = state.selectedId;
    state.previewSequence++;
    state.previewFile = null;
    $('files-title').textContent = '附件';
    $('files-description').textContent = '来自 ChatGPT 的附件内容（只读）。';
    $('files-workspace').textContent = state.meta?.title || 'ChatGPT';
    $('files-path-form').hidden = true;
    $('files-list').replaceChildren();
    $('files-status').textContent = '';
    $('files-preview-name').textContent = title;
    $('files-preview-meta').textContent = 'ChatGPT 附件 · 只读';
    $('files-preview-actions').replaceChildren();
    $('files-preview-actions').hidden = true;
    $('files-preview-back').hidden = true;
    $('files-preview-close').hidden = true;
    const dialog = $('files-dialog');
    dialog.classList.remove('side-panel');
    dialog.classList.add('inline-preview');
    if (!mobileLayout.matches) document.body.classList.add('files-side-open');
    if (!dialog.open) dialog.show();
    const content = el('div', 'files-preview-markdown cg-artifact-panel');
    content.append(document.importNode(template.content, true));
    showPreviewContent(content);
    enhanceCodeBlocks?.(content);
  }
  async function openChatGptSandboxFile(sandboxPath, messageId) {
    if (!state.selectedId) { toast('先选择一个聊天会话。', true); return; }
    if (!messageId) { toast('无法确定这条消息的编号，请刷新页面后重试。', true); return; }
    const dialog = $('files-dialog');
    state.filesThread = state.selectedId;
    const sequence = ++state.previewSequence;
    state.previewFile = null;
    $('files-title').textContent = '附件';
    $('files-description').textContent = '来自 ChatGPT 的附件（只读）。';
    $('files-workspace').textContent = state.meta?.title || 'ChatGPT';
    $('files-path-form').hidden = true;
    $('files-list').replaceChildren();
    $('files-status').textContent = '';
    $('files-preview-name').textContent = sandboxPath.split('/').pop() || '附件';
    $('files-preview-meta').textContent = '正在读取…';
    $('files-preview-actions').replaceChildren();
    $('files-preview-actions').hidden = true;
    $('files-preview-back').hidden = true;
    $('files-preview-close').hidden = true;
    dialog.classList.remove('side-panel');
    dialog.classList.add('inline-preview');
    if (!mobileLayout.matches) document.body.classList.add('files-side-open');
    if (!dialog.open) dialog.show();
    showPreviewContent(el('p', 'files-preview-empty', '正在读取附件…'));
    try {
      const query = new URLSearchParams({ threadId: state.selectedId, messageId, sandboxPath });
      const response = await fetch('/api/chatgpt-file?' + query.toString(), { credentials: 'same-origin' });
      if (sequence !== state.previewSequence) return;
      if (!response.ok) {
        const info = await response.json().catch(() => ({}));
        throw new Error(info.error || `读取失败（HTTP ${response.status}）`);
      }
      const file = await response.json();
      if (sequence !== state.previewSequence) return;
      const binary = atob(file.base64 || '');
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const name = file.name || sandboxPath.split('/').pop() || '附件';
      $('files-preview-name').textContent = name;
      $('files-preview-meta').textContent = `${name} · ${formatSize(file.size || bytes.length)} · ChatGPT 附件（只读）`;
      const download = el('a', 'text-button', '下载');
      download.href = '/api/chatgpt-file?' + new URLSearchParams({ threadId: state.selectedId, messageId, sandboxPath, download: '1' }).toString();
      download.setAttribute('download', name);
      $('files-preview-actions').replaceChildren(download);
      $('files-preview-actions').hidden = false;
      const mime = String(file.mime || '');
      const isText = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|sql))/.test(mime)
        || /\.(md|markdown|txt|json|ya?ml|toml|ini|csv|tsv|log|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|hpp|sh|ps1|sql)$/i.test(name);
      if (isText && bytes.length <= 2 * 1024 * 1024) {
        const text = new TextDecoder('utf-8').decode(bytes);
        showPreviewContent(previewText(text, name));
      } else if (/^image\//.test(mime) && bytes.length <= 20 * 1024 * 1024) {
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        const image = el('img', 'files-preview-image');
        image.src = url;
        image.alt = name;
        showPreviewContent(image);
      } else {
        showPreviewContent(el('p', 'files-preview-notice', '该附件暂不支持在线预览，请使用右上角「下载」。'));
      }
    } catch (error) {
      if (sequence !== state.previewSequence) return;
      $('files-preview-meta').textContent = '读取失败';
      showPreviewContent(el('p', 'files-preview-notice', error.message || '无法读取 ChatGPT 附件。'));
    }
  }
  function previewText(text, name) {
    if (renderReply && /\.(md|markdown)$/i.test(name)) {
      const container = el('div', 'files-preview-markdown');
      const workspace = state.workspaces.find(w => w.id === state.meta?.workspaceId);
      const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if (frontMatter) {
        container.append(el('pre', 'files-preview-frontmatter', frontMatter[1]));
        const body = el('div', 'files-preview-markdown-body');
        body.innerHTML = renderReply(text.slice(frontMatter[0].length), { ...workspace, previewPath: state.previewFile?.path || '' });
        container.append(body);
        enhanceCodeBlocks?.(body);
      } else {
        container.innerHTML = renderReply(text, { ...workspace, previewPath: state.previewFile?.path || '' });
        enhanceCodeBlocks?.(container);
      }
      return container;
    }
    const pre = el('pre', 'files-preview-text', text);
    const ext = String(name).split('.').pop().toLowerCase();
    if (ext !== name.toLowerCase() && text.length <= 100_000 && typeof highlightCodeText === 'function') {
      highlightCodeText(text, name).then(html => {
        if (html && pre.isConnected && pre.textContent === text) pre.innerHTML = html;
      }).catch(() => {});
    }
    return pre;
  }
  function closePreview() {
    state.previewSequence++;
    state.previewFile = null;
    $('files-dialog').classList.remove('preview-open');
    $('files-preview-back').hidden = true;
    $('files-preview-close').hidden = true;
    for (const row of $('files-list').children) row.classList.remove('selected');
    $('files-preview-name').textContent = '选择文件以预览';
    $('files-preview-meta').textContent = '支持文本、Markdown、常见图片和 PDF，均为只读。';
    $('files-preview-actions').replaceChildren();
    $('files-preview-actions').hidden = true;
    showPreviewContent(el('p', 'files-preview-empty', '从左侧选择一个文件。'));
  }
  async function openPreview(meta, file) {
    const sequence = ++state.previewSequence;
    state.previewFile = file;
    const dialog = $('files-dialog');
    dialog.classList.add('preview-open');
    $('files-preview-back').hidden = !mobileLayout.matches;
    $('files-preview-close').hidden = mobileLayout.matches;
    $('files-preview-name').textContent = file.name;
    $('files-preview-meta').textContent = Number.isFinite(file.size) ? `${file.path} · ${formatSize(file.size)}` : file.path;
    previewActions(meta, file);
    showPreviewContent(el('p', 'files-preview-empty', '正在读取…'));
    for (const row of $('files-list').children) row.classList.toggle('selected', row.dataset.path === file.path);
    try {
      if (!state.filePreview) {
        showPreviewContent(el('p', 'files-preview-notice', '服务更新后即可在线预览。现在可以下载或附加文件。'));
        return;
      }
      const result = await api(fileUrl('preview', meta, { path: file.path, describe: '1' }));
      if (sequence !== state.previewSequence) return;
      if (Number.isFinite(result.size)) {
        state.previewFile = { ...file, size: result.size };
        $('files-preview-meta').textContent = `${file.path} · ${formatSize(result.size)}`;
        previewActions(meta, state.previewFile);
      }
      if (result.kind === 'text') {
        showPreviewContent(previewText(result.text || '', result.name),
          result.truncated ? `仅显示前 ${Math.round(result.textLimit / 1024)} KB，完整文件请下载。` : '');
        return;
      }
      const url = fileUrl('preview', meta, { path: file.path });
      const content = result.kind === 'application/pdf'
        ? el('iframe', 'files-preview-document')
        : el('img', 'files-preview-image');
      content.src = url;
      content.alt = result.kind === 'application/pdf' ? '' : result.name;
      if (result.kind === 'application/pdf') {
        content.title = result.name;
        showPreviewContent(content, '如果浏览器未显示 PDF，请用右侧下载按钮打开。');
      } else {
        content.addEventListener('error', () => {
          if (sequence === state.previewSequence) showPreviewContent(el('p', 'files-preview-notice', '图片暂时无法显示，可下载后查看。'));
        });
        showPreviewContent(content, '图片内容按原始文件内嵌显示。');
      }
    } catch (error) {
      if (sequence !== state.previewSequence) return;
      showPreviewContent(el('p', 'files-preview-notice', errorMessage(error, '暂时无法预览此文件。')));
    }
  }
  function formatSize(size) {
    return size >= 1048576 ? (size / 1048576).toFixed(1) + ' MB' : Math.ceil(size / 1024) + ' KB';
  }
  $('attach-button').addEventListener('click', chooseFiles);
  $('files-upload').addEventListener('click', chooseFiles);
  $('file-input').addEventListener('change', () => uploadFiles([...$('file-input').files]));
  $('files-button').addEventListener('click', async () => {
    if (!state.selectedId) {
      if (state.viewKind === 'codex') { showNewThreadDialog(); toast('先选择一个会话，即可浏览对应工作区。'); return; }
      if (!await createThread('chat')) return;
    }
    const chat = state.meta?.kind === 'chat';
    state.filesThread = state.selectedId;
    $('files-title').textContent = chat ? '会话附件' : '工作区文件';
    $('files-description').textContent = chat ? '上传的文件保存在家里电脑的本会话目录，可预览、下载或再次附加。' : '选择文件进行只读预览，也可下载或附加到当前消息。上传文件保存在此工作区的 .pocket-uploads 文件夹。';
    $('files-workspace').textContent = chat ? state.meta.title : state.workspaces.find(w => w.id === state.meta.workspaceId)?.name || '当前工作区';
    $('files-path-form').hidden = chat;
    closePreview();
    const dialog = $('files-dialog');
    dialog.classList.remove('preview-open', 'inline-preview');
    if (mobileLayout.matches) {
      dialog.classList.remove('side-panel');
      document.body.classList.remove('files-side-open');
      dialog.showModal();
    } else {
      dialog.classList.add('side-panel');
      document.body.classList.add('files-side-open');
      dialog.show();
    }
    loadFiles('');
  });
  $('close-files').addEventListener('click', () => $('files-dialog').close());
  $('files-dialog').addEventListener('close', () => {
    $('files-dialog').classList.remove('side-panel', 'inline-preview');
    document.body.classList.remove('files-side-open');
    if (!$('files-dialog').open) { state.filesSequence++; closePreview(); }
  });
  $('files-preview-back').addEventListener('click', closePreview);
  $('files-preview-close').addEventListener('click', closePreview);
  $('files-dialog').addEventListener('cancel', event => {
    event.preventDefault();
    if (state.previewFile) closePreview(); else $('files-dialog').close();
  });
  mobileLayout.addEventListener('change', () => {
    if (!$('files-dialog').open) return;
    closePreview();
    const dialog = $('files-dialog');
    dialog.classList.remove('side-panel', 'inline-preview');
    document.body.classList.remove('files-side-open');
    if (mobileLayout.matches) { if (!dialog.matches(':modal')) dialog.showModal(); }
  });
  $('files-path-form').addEventListener('submit', event => { event.preventDefault(); loadFiles($('files-path').value.trim().replaceAll('\\', '/')); });
  $('files-up').addEventListener('click', () => loadFiles(state.filesPath.split('/').slice(0, -1).join('/')));
  $('files-refresh').addEventListener('click', () => loadFiles(state.filesPath));
  $('composer').addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
  $('composer').addEventListener('drop', event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    if (!state.selectedId && state.viewKind !== 'chat') { toast('先创建会话，再拖入文件。', true); return; }
    uploadFiles([...event.dataTransfer.files]);
  });
  $('composer').addEventListener('paste', event => {
    const items = [...(event.clipboardData?.items || [])];
    const images = items.filter(item => item.kind === 'file' && item.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    if (!state.selectedId && state.viewKind !== 'chat') { toast('先创建会话，再粘贴图片。', true); return; }
    const files = images.map((item, index) => {
      const file = item.getAsFile();
      if (!file) return null;
      const extension = (item.type.match(/^image\/(png|jpe?g|gif|webp|bmp)$/i)?.[1] || 'png').toLowerCase().replace('jpeg', 'jpg');
      return file.name ? file : new File([file], `pasted-image-${Date.now()}-${index + 1}.${extension}`, { type: file.type });
    }).filter(Boolean);
    if (files.length) uploadFiles(files);
  });
  function setSidebar(open) {
    document.body.classList.toggle('sidebar-open', open);
    $('sidebar-scrim').hidden = !open;
    $('menu-toggle').setAttribute('aria-expanded', String(open));
    $('sidebar').inert = mobileLayout.matches && !open;
    $('menu-toggle').closest('main').inert = open;
  }
  function closeSidebar(returnFocus = false) {
    const wasOpen = document.body.classList.contains('sidebar-open');
    setSidebar(false);
    if (wasOpen && returnFocus && mobileLayout.matches) $('menu-toggle').focus({ preventScroll: true });
  }
  function setComposerTools(open) {
    $('composer').classList.toggle('tools-open', open);
    $('composer-tools-toggle').setAttribute('aria-expanded', String(open));
  }
  let restingViewportHeight = 0;
  let viewportWidth = 0;
  let focusViewportTimer;
  function fitMobileViewport() {
    const viewport = window.visualViewport;
    const root = document.documentElement;
    const followsViewport = mobileLayout.matches && viewport?.scale === 1 && viewport.height > 0;
    root.classList.toggle('mobile-viewport', followsViewport);
    if (!followsViewport) {
      root.classList.remove('mobile-keyboard');
      viewportWidth = 0;
      return;
    }
    const editing = document.activeElement?.matches('textarea, input:not([type=checkbox]):not([type=radio])');
    if (viewportWidth !== window.innerWidth) {
      viewportWidth = window.innerWidth;
      restingViewportHeight = window.innerHeight;
    }
    if (!editing) restingViewportHeight = Math.max(restingViewportHeight, viewport.height);
    const keyboardOpen = Boolean(editing && Math.max(restingViewportHeight, window.innerHeight) - viewport.height > 75);
    // The shell is absolute, so use the document-relative coordinate. Safari's scrollY can already include the visual pan.
    const pageTop = Math.max(0, viewport.pageTop);
    root.style.setProperty('--visible-viewport-height', `${Math.floor(viewport.height)}px`);
    root.style.setProperty('--visible-viewport-page-top', `${Math.round(pageTop)}px`);
    root.style.setProperty('--visible-viewport-bottom', `${Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))}px`);
    root.classList.toggle('mobile-keyboard', keyboardOpen);
  }
  function settleMobileViewportAfterFocus() {
    if (!mobileLayout.matches) return;
    requestAnimationFrame(fitMobileViewport);
    // Some keyboard animations finish after the last viewport event.
    clearTimeout(focusViewportTimer);
    focusViewportTimer = setTimeout(fitMobileViewport, 450);
  }

  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); $('login-submit').disabled = true; $('login-error').hidden = true;
    try {
      const { proof } = await api('/api/login/challenge');
      await api('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value, proof }) });
      $('password').value = '';
      showApp();
    }
    catch (error) { $('login-error').textContent = errorMessage(error); $('login-error').hidden = false; }
    finally { $('login-submit').disabled = false; }
  });
  $('logout').addEventListener('click', async () => {
    state.loggingOut = true; $('logout').disabled = true;
    try { await api('/api/logout', { method: 'POST', body: '{}' }); rememberSelectedThread(null); rememberViewKind(null); location.reload(); }
    catch (error) { state.loggingOut = false; toast(errorMessage(error), true); $('logout').disabled = false; }
  });
  $('new-thread').addEventListener('click', startNewConversation);
  $('mode-switcher').addEventListener('click', (event) => {
    event.stopPropagation();
    setModeMenu($('mode-menu').hidden);
  });
  for (const kind of ['codex', 'chat']) {
    $(`${kind}-view-mode`).addEventListener('click', () => {
      if (state.viewKind !== kind) showEmptyConversation(kind);
      setModeMenu(false);
    });
  }
  $('new-thread-form').addEventListener('submit', (event) => { event.preventDefault(); createThread(); });
  $('close-dialog').addEventListener('click', () => $('new-thread-dialog').close());
  $('cancel-dialog').addEventListener('click', () => $('new-thread-dialog').close());
  $('workspace-select').addEventListener('change', () => { state.workspaceChoice = $('workspace-select').value; renderWorkspaceSelect(); updateWorkspaceControls(); });
  $('manage-workspaces-from-new').addEventListener('click', () => showWorkspacesDialog(true));
  $('workspaces-button').addEventListener('click', () => showWorkspacesDialog(false));
  $('close-workspaces').addEventListener('click', () => closeWorkspacesDialog());
  $('dismiss-workspaces').addEventListener('click', () => closeWorkspacesDialog());
  $('workspaces-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeWorkspacesDialog(); });
  $('sync-workspaces').addEventListener('click', () => loadWorkspaces(true));
  $('workspace-search').addEventListener('input', renderWorkspaceList);
  $('workspace-create-form').addEventListener('submit', (event) => { event.preventDefault(); createWorkspace(); });
  $('workspace-name').addEventListener('input', () => { state.workspaceCreateError = ''; updateWorkspaceControls(); });
  $('use-workspace').addEventListener('click', () => {
    if (state.workspaces.some((workspace) => workspace.id === state.workspaceChoice && workspace.available !== false)) closeWorkspacesDialog(true);
  });
  $('network-button').addEventListener('click', showNetworkDialog);
  $('close-network').addEventListener('click', () => $('network-dialog').close());
  $('dismiss-network').addEventListener('click', () => $('network-dialog').close());
  $('refresh-network').addEventListener('click', loadClashStatus);
  $('usage-button').addEventListener('click', () => {
    $('usage-dialog').showModal();
    renderUsage();
    if (Date.now() - (state.weeklyUsage?.fetchedAt || 0) > 15000 || state.usageError) loadWeeklyUsage();
  });
  renderAppearance();
  $('ui-style-select').addEventListener('change', (event) => {
    const next = event.target.value === 'claude' ? 'claude' : 'codex';
    appearance.uiStyle = next;
    renderAppearance();
    try { localStorage.setItem(uiStyleKey, next); } catch {}
  });
  $('theme-toggle').addEventListener('click', () => {
    const next = appearance.theme === 'dark' ? 'light' : 'dark';
    appearance.theme = next;
    renderAppearance();
    try { localStorage.setItem(themeKey, next); } catch {}
  });
  $('guide-button').addEventListener('click', () => $('guide-dialog').showModal());
  $('close-guide').addEventListener('click', () => $('guide-dialog').close());
  $('close-guide-action').addEventListener('click', () => $('guide-dialog').close());
  $('usage-close').addEventListener('click', () => $('usage-dialog').close());
  $('usage-refresh').addEventListener('click', loadWeeklyUsage);
  $('node-search').addEventListener('input', () => { renderClashNodes(); updateClashControls(); });
  $('network-form').addEventListener('keydown', (event) => {
    // Searching or choosing a radio option must never implicitly switch a node.
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
  });
  $('network-form').addEventListener('submit', (event) => { event.preventDefault(); switchClashNode(); });
  $('thread-search').addEventListener('input', () => {
    state.chatSearchLimits.clear();
    if (state.viewKind === 'chat') $('thread-list').scrollTop = 0;
    renderThreads();
  });
  $('thread-list').addEventListener('scroll', (event) => {
    if (state.viewKind !== 'chat') return;
    const list = event.currentTarget;
    list.querySelector('.chat-thread-actions:popover-open')?.hidePopover();
    if (list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop <= 64) {
      list.querySelector('.chat-threads-more[data-auto-load]')?.click();
    }
  }, { passive: true });
  $('new-section-button').addEventListener('click', () => {
    state.pendingSectionThreadId = null;
    openSectionDialog();
  });
  $('section-form').addEventListener('submit', submitSectionForm);
  $('section-close').addEventListener('click', closeSectionDialog);
  $('section-cancel').addEventListener('click', closeSectionDialog);
  $('section-dialog').addEventListener('close', () => {
    state.sectionEditing = null;
    state.pendingSectionThreadId = null;
  });
  $('section-picker-form').addEventListener('submit', submitSectionPicker);
  $('section-picker-close').addEventListener('click', closeSectionPicker);
  $('section-picker-cancel').addEventListener('click', closeSectionPicker);
  $('section-picker-create').addEventListener('click', () => {
    const threadId = state.sectionPickerThread;
    closeSectionPicker();
    state.pendingSectionThreadId = threadId;
    openSectionDialog();
  });
  $('section-picker-dialog').addEventListener('close', () => {
    state.sectionPickerThread = null;
  });
  async function copyCodeBlock(event) {
    const copy = event.target.closest('.code-block .copy-button');
    if (!copy) return;
    const code = copy.closest('.code-block').querySelector('code').textContent;
    try {
      await navigator.clipboard.writeText(code);
      copy.textContent = '已复制';
      setTimeout(() => { copy.textContent = '复制'; }, 1800);
    } catch { toast('浏览器不允许复制，请选中文本后手动复制。', true); }
  }
  async function handlePreviewLinkClick(event) {
    const pathLink = event.target.closest('[data-preview-path]');
    if (pathLink) { event.preventDefault(); await openPreviewFromReply(pathLink.dataset.previewPath); return true; }
    return false;
  }
  $('message-list').addEventListener('click', async event => {
    const artifactButton = event.target.closest('[data-cg-artifact-open]');
    if (artifactButton) { event.preventDefault(); openChatGptArtifact(artifactButton); return; }
    const sandboxLink = event.target.closest('[data-cg-sandbox]');
    if (sandboxLink) {
      event.preventDefault();
      const message = sandboxLink.closest('[data-message-id]');
      await openChatGptSandboxFile(sandboxLink.dataset.cgSandbox, message?.dataset.messageId || '');
      return;
    }
    if (await handlePreviewLinkClick(event)) return;
    await copyCodeBlock(event);
  });
  $('files-preview-content').addEventListener('click', copyCodeBlock);
  $('model-select').addEventListener('change', () => { renderEfforts(); renderChatModelPicker(); saveThreadPreferences(); });
  $('chatgpt-model-button').addEventListener('click', () => setChatModelMenu($('chatgpt-model-menu').hidden, 'simple'));
  $('chatgpt-model-button').addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setChatModelMenu(true); }
  });
  $('chatgpt-model-menu').addEventListener('keydown', (event) => {
    const focusables = [...$('chatgpt-model-menu').querySelectorAll('.chatgpt-power-header, .chatgpt-power-slider, .chatgpt-model-list-body .chatgpt-model-option, .chatgpt-older-entry')];
    const current = focusables.indexOf(document.activeElement);
    if (document.activeElement?.classList.contains('chatgpt-power-slider') && ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      return; // handled by the slider itself
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Tab') {
      event.preventDefault();
      const step = event.key === 'ArrowUp' || event.shiftKey ? -1 : 1;
      const next = (current + step + focusables.length) % focusables.length;
      focusables[next]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      focusables[event.key === 'Home' ? 0 : focusables.length - 1]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      const openFlyout = $('chatgpt-model-menu').querySelector('.chatgpt-older-flyout:not([hidden])');
      if (openFlyout && !openFlyout.contains(document.activeElement)) {
        openFlyout.hidden = true;
        $('chatgpt-model-menu').querySelector('.chatgpt-older-entry')?.setAttribute('aria-expanded', 'false');
      } else if (state.chatPickerView === 'list') {
        state.chatPickerView = 'simple';
        renderChatModelPicker();
        $('chatgpt-model-label').textContent = '选择模型';
        $('chatgpt-model-menu').querySelector('.chatgpt-power-header')?.focus();
      } else {
        closeChatModelMenu({ focusButton: true });
      }
    } else if ((event.key === 'Enter' || event.key === ' ') && document.activeElement?.classList.contains('chatgpt-power-header')) {
      event.preventDefault();
      document.activeElement.click();
    }
  });
  $('chatgpt-plus-button').addEventListener('click', (event) => {
    event.stopPropagation();
    closeChatModelMenu();
    setChatPlusMenu($('chatgpt-plus-menu').hidden);
  });
  $('chatgpt-plus-menu').addEventListener('click', (event) => {
    const action = event.target.closest('[data-chat-plus-action]')?.dataset.chatPlusAction;
    if (!action) return;
    setChatPlusMenu(false);
    if (action === 'upload') chooseFiles();
    else if (action === 'files') $('files-button').click();
    else if (action === 'goal') $('goal-button').click();
  });
  async function startVoiceInput(autoSend = false) {
    if (state.recognizingVoice) return;
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      toast('当前浏览器不支持网页语音识别（Chrome / Edge 支持）。', true);
      return;
    }
    try {
      const recognition = new Recognition();
      recognition.lang = 'zh-CN';
      recognition.interimResults = true;
      recognition.continuous = false;
      state.recognizingVoice = true;
      recognition.onresult = (event) => {
        const text = [...event.results].map((r) => r[0]?.transcript || '').join('').trim();
        if (text) {
          $('message-input').value = text;
          state.drafts.set(state.selectedId || '', text);
          resizeInput(); updateComposer();
        }
      };
      recognition.onerror = (event) => {
        state.recognizingVoice = false;
        updateComposer();
        if (event.error !== 'aborted') toast(`语音识别失败：${event.error || '未知错误'}`, true);
      };
      recognition.onend = () => {
        state.recognizingVoice = false;
        updateComposer();
        if (autoSend && $('message-input').value.trim()) sendMessage();
      };
      recognition.start();
      updateComposer();
      toast('正在聆听…说完会自动识别');
    } catch (error) {
      state.recognizingVoice = false;
      updateComposer();
      toast(errorMessage(error), true);
    }
  }
  $('chatgpt-mic-button').addEventListener('click', () => startVoiceInput(false));
  $('send-button').addEventListener('click', (event) => {
    if ($('send-button').classList.contains('voice-ready')) {
      event.preventDefault();
      event.stopPropagation();
      startVoiceInput(true);
    }
  });
  document.addEventListener('pointerdown', (event) => {
    if (!$('mode-menu').hidden && !event.target.closest('.mode-switcher-wrap')) setModeMenu(false);
    if (!$('chatgpt-model-picker').hidden && !$('chatgpt-model-picker').contains(event.target)) closeChatModelMenu();
    if (state.chatPlusMenuOpen && !$('chatgpt-tools-wrap').contains(event.target)) setChatPlusMenu(false);
    if (!event.target.closest('.chat-more-wrap')) document.querySelectorAll('.chat-more-menu').forEach((m) => { m.hidden = true; });
  });
  $('effort-select').addEventListener('change', saveThreadPreferences);
  $('fast-mode').addEventListener('change', saveThreadPreferences);
  $('permission-select').addEventListener('change', async () => {
    const value = $('permission-select').value;
    if (!state.selectedId) { state.permissionChoice = value; updateComposer(); return; }
    const threadId = state.selectedId;
    state.permissionSaving = true; updateComposer();
    try {
      const result = await rpc('thread/permissions', { threadId, permission: value });
      if (state.selectedId === threadId) state.meta.permission = result.permission;
      toast(value === 'danger-full-access' ? '已开启完全访问，后续操作无需逐项审批。' : '访问权限已更新。');
    } catch (error) { toast(errorMessage(error), true); }
    finally { state.permissionSaving = false; updateComposer(); }
  });
  $('goal-button').addEventListener('click', () => openGoalDialog());
  $('goal-edit').addEventListener('click', () => openGoalDialog());
  $('goal-close').addEventListener('click', () => $('goal-dialog').close());
  $('goal-toggle').addEventListener('click', () => changeGoal('goal/set', { status: state.goals.get(state.selectedId)?.status === 'active' ? 'paused' : 'active' }));
  $('goal-clear').addEventListener('click', () => changeGoal('goal/clear'));
  $('goal-form').addEventListener('submit', async event => {
    event.preventDefault();
    const budget = $('goal-budget').value.trim();
    const ok = await changeGoal('goal/set', { objective: $('goal-input').value.trim(), tokenBudget: budget ? Number(budget) : null, status: 'active' }, $('goal-dialog').dataset.threadId);
    if (ok) {
      $('goal-dialog').close();
      if (/^\/goal(?:\s|$)/i.test($('message-input').value.trim())) { $('message-input').value = ''; resizeInput(); }
      updateComposer();
    }
  });
  $('composer').addEventListener('submit', (event) => { event.preventDefault(); sendMessage(); });
  $('composer-tools-toggle').addEventListener('click', (event) => {
    const open = event.currentTarget.getAttribute('aria-expanded') === 'false';
    setComposerTools(open);
    if (open && event.detail === 0) $('composer-tools').querySelector('button:not(:disabled), select:not(:disabled)')?.focus();
  });
  const closeToolsOnEdit = () => { if (mobileLayout.matches) setComposerTools(false); };
  const mobileAppleDevice = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (mobileAppleDevice) {
    $('message-input').addEventListener('mousedown', (event) => {
      const input = event.currentTarget;
      if (!mobileLayout.matches || event.button !== 0 || document.activeElement === input) return;
      input.focus({ preventScroll: true });
      if (document.activeElement === input) event.preventDefault();
    });
  }
  $('message-input').addEventListener('focus', closeToolsOnEdit);
  $('message-input').addEventListener('click', closeToolsOnEdit);
  $('message-input').addEventListener('input', () => {
    state.slashDismissedValue = null;
    resizeInput();
    updateComposerInputState();
    if (slashQueryText() !== null) loadSkills(state.selectedId);
  });
  $('message-input').addEventListener('compositionstart', () => { composing = true; });
  $('message-input').addEventListener('compositionend', () => { composing = false; });
  $('message-input').addEventListener('keydown', async (event) => {
    const menuOpen = !$('slash-menu').hidden;
    if (menuOpen && event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); dismissSlashMenu(); return;
    }
    if (menuOpen && !event.altKey && !event.ctrlKey && !event.metaKey && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') await selectSlashItem(state.slashItems.find((item) => item.id === state.slashActiveId));
      else moveSlashActive(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !composing && !mobileLayout.matches) {
      event.preventDefault();
      const active = menuOpen ? state.slashItems.find((item) => item.id === state.slashActiveId) : null;
      if (active) selectSlashItem(active);
      else sendMessage();
    }
  });
  $('stop-button').addEventListener('click', stopActiveTurn);
  $('menu-toggle').addEventListener('click', () => { setSidebar(true); $('sidebar-close').focus({ preventScroll: true }); });
  $('sidebar-scrim').addEventListener('click', () => closeSidebar(true));
  $('sidebar-close').addEventListener('click', () => closeSidebar(true));
  mobileLayout.addEventListener('change', () => { closeSidebar(); setComposerTools(false); fitMobileViewport(); });
  closeSidebar();
  window.visualViewport?.addEventListener('resize', fitMobileViewport);
  window.visualViewport?.addEventListener('scroll', fitMobileViewport);
  window.addEventListener('resize', fitMobileViewport);
  window.addEventListener('scroll', fitMobileViewport, { passive: true });
  window.addEventListener('pageshow', fitMobileViewport);
  document.addEventListener('focusin', settleMobileViewportAfterFocus);
  document.addEventListener('focusout', settleMobileViewportAfterFocus);
  fitMobileViewport();
  const messages = $('messages');
  let previousMessagesHeight = messages.clientHeight;
  new ResizeObserver(() => {
    const height = messages.clientHeight;
    // The keyboard can shrink the layout before the visual viewport event arrives.
    const wasAtLatest = messages.scrollHeight - messages.scrollTop - previousMessagesHeight <= 24;
    if (mobileLayout.matches && height < previousMessagesHeight && wasAtLatest) messages.scrollTop = messages.scrollHeight;
    previousMessagesHeight = height;
  }).observe(messages);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('mode-menu').hidden) {
      event.preventDefault();
      setModeMenu(false);
      $('mode-switcher').focus();
      return;
    }
    if (event.key === 'Escape' && !$('chatgpt-model-menu').hidden) {
      event.preventDefault();
      closeChatModelMenu({ focusButton: true });
      return;
    }
    if (event.key === 'Escape') {
      const openMore = [...document.querySelectorAll('.chat-more-menu')].find((m) => !m.hidden);
      if (openMore) { event.preventDefault(); openMore.hidden = true; return; }
    }
    const inlinePreview = document.querySelector('dialog.inline-preview[open], dialog.side-panel[open]');
    if (event.key === 'Escape' && inlinePreview) {
      event.preventDefault();
      inlinePreview.close();
      return;
    }
    if (event.key === 'Escape' && !$('slash-menu').hidden && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      dismissSlashMenu();
      return;
    }
    if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
      if (state.activeTurnId && canWork() && !event.repeat) {
        const now = Date.now();
        if (now - lastEscapeAt <= 650) {
          event.preventDefault();
          lastEscapeAt = 0;
          stopActiveTurn();
          return;
        }
        lastEscapeAt = now;
      }
      closeSidebar(true);
      if (mobileLayout.matches && $('composer').classList.contains('tools-open')) {
        setComposerTools(false);
        $('composer-tools-toggle').focus({ preventScroll: true });
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n' && state.authenticated) { event.preventDefault(); startNewConversation(); }
  });
  for (const starter of document.querySelectorAll('.starter')) starter.addEventListener('click', () => { $('message-input').value = starter.dataset.prompt; resizeInput(); updateComposer(); $('message-input').focus({ preventScroll: mobileLayout.matches }); });
  window.addEventListener('online', () => { if (!canWork()) connect(); });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.authenticated) return;
    if (state.renderAll || state.dirtyItems.size) { clearTimeout(state.renderTimer); flushMessages(); }
    if (state.socket?.readyState === WebSocket.CLOSED) connect();
    else if (Date.now() - (state.weeklyUsage?.fetchedAt || 0) > 30000) loadWeeklyUsage();
  });
  setInterval(() => { if (!document.hidden) loadWeeklyUsage(); }, 60000);
  setInterval(() => {
    if (!document.hidden && canManageNetwork() && state.clash?.current === automaticNode) loadClashStatus();
  }, 30000);
  api('/api/session').then((session) => { if (session.authenticated) showApp(); else showLogin(); }).catch((error) => showLogin(errorMessage(error, '无法连接工作台，请检查网络后重试。')));
})();
