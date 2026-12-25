import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute, basename, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { CHAT_FILES_DIR } from './files.mjs';

const key = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'unknown'];

export function isUnsupportedSectionError(error) {
  return error?.code === 'METHOD_NOT_FOUND' || error?.code === -32601 || /unknown method|method not found|not supported|unsupported|unexpected .*method/i.test(error?.message || '');
}

export function normalizeSection(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id || raw.id.length > 200 || typeof raw.name !== 'string') return null;
  const name = raw.name.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) return null;
  const appearance = raw.appearance && typeof raw.appearance === 'object'
    ? {
        ...(typeof raw.appearance.color === 'string' ? { color: raw.appearance.color.slice(0, 64) } : {}),
        ...(typeof raw.appearance.icon === 'string' ? { icon: raw.appearance.icon.slice(0, 64) } : {}),
      }
    : null;
  return { id: raw.id, name, appearance: appearance && Object.keys(appearance).length ? appearance : null };
}

export class CodexHistory {
  constructor({ backend, dataDir }) {
    this.backend = backend; this.file = join(dataDir, 'history.json');
    this.chatRoot = join(dataDir, CHAT_FILES_DIR);
    this.entries = new Map(); this.workspaces = []; this.sections = []; this.sectionsSupported = false;
    this.lastSyncedAt = null; this.error = '';
    this.loaded = false; this.syncing = null;
  }
  isChatDirectory(path) {
    const suffix = relative(key(this.chatRoot), key(path));
    return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix));
  }
  async load() {
    if (this.loaded) return;
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      this.entries = new Map((saved.entries || []).filter(t => !this.isChatDirectory(t.cwd)).map(t => [t.id, t]));
      this.workspaces = (saved.workspaces || []).filter(w => !this.isChatDirectory(w.path)); this.lastSyncedAt = saved.lastSyncedAt;
      this.sections = Array.isArray(saved.sections) ? saved.sections.map(normalizeSection).filter(Boolean) : [];
      this.sectionsSupported = saved.sectionsSupported === true;
    } catch { /* Empty first launch; never use arbitrary browser-supplied IDs. */ }
    this.loaded = true;
  }
  async save() {
    await mkdir(resolve(this.file, '..'), { recursive: true });
    await writeFile(this.file + '.tmp', JSON.stringify({
      entries: [...this.entries.values()], workspaces: this.workspaces,
      sections: this.sections, sectionsSupported: this.sectionsSupported, lastSyncedAt: this.lastSyncedAt,
    }), { mode: 0o600 });
    await rename(this.file + '.tmp', this.file);
  }
  async syncSections() {
    if (!this.backend.connected) return this.sections;
    try {
      const sections = [];
      let cursor; const cursors = new Set();
      for (let page = 0; page < 20; page++) {
        const result = await this.backend.request('threadSection/list', { limit: 100, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(result?.data)) throw new Error('分区接口返回无效');
        for (const raw of result.data) {
          const section = normalizeSection(raw);
          if (section && !sections.some(item => item.id === section.id)) sections.push(section);
        }
        if (!result.nextCursor) break;
        if (cursors.has(result.nextCursor)) throw new Error('分区分页游标重复');
        cursors.add(result.nextCursor); cursor = result.nextCursor;
      }
      this.sections = sections; this.sectionsSupported = true;
    } catch (error) {
      if (isUnsupportedSectionError(error)) { this.sections = []; this.sectionsSupported = false; }
      else throw error;
    }
    return this.sections;
  }
  async sync(baseWorkspaces, force = false) {
    await this.load();
    if (this.syncing) return await this.syncing;
    if (!force && this.lastSyncedAt && Date.now() - this.lastSyncedAt < 30_000) return;
    if (!this.backend.connected) { this.error = 'Codex 服务离线，显示上次同步记录。'; return; }
    this.syncing = (async () => {
      try {
        const entries = new Map(), workspaces = new Map(baseWorkspaces.filter(w => w.path).map(w => [key(w.path), w]));
        const extras = [];
        for (const archived of [false, true]) {
          let cursor; const cursors = new Set();
          for (let page = 0; ; page++) {
            if (page >= 100) throw new Error('历史数量超过单次同步上限');
            const result = await this.backend.request('thread/list', { limit: 100, sortKey: 'updated_at', sortDirection: 'desc', modelProviders: [], sourceKinds, archived, useStateDbOnly: true, ...(cursor ? { cursor } : {}) });
            if (!Array.isArray(result.data)) throw new Error('历史接口返回无效');
            for (const t of result.data) {
              if (typeof t.id !== 'string' || !t.id || t.id.length > 200 || !isAbsolute(t.cwd || '') || this.isChatDirectory(t.cwd) || t.ephemeral || (typeof t.source === 'object' && t.source !== null)) continue;
              let workspace = workspaces.get(key(t.cwd));
              if (!workspace) {
                const available = await stat(t.cwd).then(s => s.isDirectory()).catch(() => false);
                workspace = { id: 'history-' + createHash('sha256').update(key(t.cwd)).digest('hex').slice(0, 24), name: basename(t.cwd) || t.cwd, path: resolve(t.cwd), available, source: 'history' };
                workspaces.set(key(t.cwd), workspace); extras.push(workspace);
              }
              const section = normalizeSection(t.section);
              const entered = Number(t.sectionEnteredAt);
              entries.set(t.id, {
                id: t.id, title: String(t.name || t.preview || '历史会话').replace(/[\x00-\x1f]/g, ' ').slice(0, 160),
                workspaceId: workspace.id, cwd: resolve(t.cwd), updatedAt: Number(t.updatedAt) * 1000 || 0, source: 'desktop', archived,
                historyMode: t.historyMode || 'legacy', section,
                sectionEnteredAt: Number.isFinite(entered) && entered > 0 ? (entered < 1e12 ? entered * 1000 : entered) : 0,
              });
            }
            if (!result.nextCursor) break;
            if (cursors.has(result.nextCursor)) throw new Error('历史分页游标重复');
            cursor = result.nextCursor; cursors.add(cursor);
          }
        }
        try { await this.syncSections(); } catch { /* Keep the previous section catalog if the optional call fails. */ }
        const lastSyncedAt = Date.now();
        this.entries = entries; this.workspaces = extras; this.lastSyncedAt = lastSyncedAt; this.error = '';
        await this.save();
      } catch (error) { this.error = '历史同步未完成，保留上次列表。' + (error.code === 'ETIMEDOUT' ? '请稍后刷新。' : '请检查本机 Codex 服务。'); }
    })().finally(() => { this.syncing = null; });
    await this.syncing;
  }
  get(id) {
    const meta = this.entries.get(id);
    if (!meta) throw Object.assign(new Error('历史会话不在已同步列表中，请先刷新历史。'), { code: 'NOT_FOUND' });
    return meta;
  }
  status() { return { enabled: true, lastSyncedAt: this.lastSyncedAt, error: this.error, count: this.entries.size, sectionsSupported: this.sectionsSupported }; }
  async read(id, cursor = null, { owned = false } = {}) {
    const meta = owned ? this.entries.get(id) : this.get(id);
    const isUnmaterialized = error => /is not materialized yet|no rollout found for thread id/i.test(error?.message || '');
    try {
      const { thread } = await this.backend.request('thread/read', { threadId: id, includeTurns: false });
      if (meta && thread.cwd && key(thread.cwd) !== key(meta.cwd)) throw new Error('会话工作目录已改变，请刷新历史后重试。');
      if (thread.historyMode === 'paginated' || meta?.historyMode === 'paginated') {
        const page = await this.backend.request('thread/turns/list', { threadId: id, limit: 5, sortDirection: 'desc', itemsView: 'summary', ...(cursor ? { cursor } : {}) });
        return { thread: { ...thread, turns: [...(page.data || [])].reverse() }, nextCursor: page.nextCursor || null };
      }
      if (cursor) throw new Error('旧版会话不支持分页');
      const full = await this.backend.request('thread/read', { threadId: id, includeTurns: true });
      return { thread: { ...(full.thread || thread), turns: full.thread?.turns || [] }, nextCursor: null };
    } catch (error) {
      if (!isUnmaterialized(error)) throw error;
      const fallback = await this.backend.request('thread/read', { threadId: id, includeTurns: false }).catch(() => null);
      return { thread: { ...(fallback?.thread || { id }), turns: [] }, nextCursor: null };
    }
  }
  async items(id, turnId, cursor, { owned = false } = {}) {
    if (!owned) this.get(id);
    for (const limit of [20, 5, 1]) {
      try { return await this.backend.request('thread/items/list', { threadId: id, turnId, limit, sortDirection: 'asc', ...(cursor ? { cursor } : {}) }); }
      catch (error) { if (error.code !== 'RESPONSE_TOO_LARGE' || limit === 1) throw error; }
    }
  }
}
