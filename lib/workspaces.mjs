import { access, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

const SYNC_INTERVAL = 30_000;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function key(value) { const normalized = path.normalize(value); return process.platform === 'win32' ? normalized.toLowerCase() : normalized; }
function stableId(value) { return `ws-${createHash('sha256').update(key(value)).digest('hex').slice(0, 24)}`; }
function label(value, fallback) { return typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160) : fallback; }
function validateName(name) {
  if (typeof name !== 'string' || !name.length || name.length > 80 || name !== name.trim()
    || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) || /[. ]$/.test(name) || name === '.' || name === '..'
    || /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?: *\.|$)/i.test(name)) {
    throw failure('WORKSPACE_NAME_INVALID', '工作区名称须为 1–80 个字符的单个文件夹名，不能包含路径、首尾空白、尾点或 Windows 保留名称。');
  }
}
function validateRequestId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw failure('WORKSPACE_REQUEST_INVALID', '创建请求标识无效。');
}
async function readJson(file) {
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_STATE_BYTES) throw new Error('Invalid registry file');
  return JSON.parse(await readFile(file, 'utf8'));
}

export class WorkspaceStore {
  #root;
  #config;
  #dataDir;
  #file;
  #codexHome;
  #creationRoot;
  #desktopSource;
  #registerWorkspace;
  #anchor = null;
  #loaded = false;
  #state = { version: 1, created: [], requests: [], desktopCache: [], lastSyncedAt: null, creationRoot: null };
  #queue = Promise.resolve();
  #lastAttempt = 0;
  #syncError = '';

  constructor({ root, config = {}, dataDir, codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex'), desktopSource, registerWorkspace }) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !object(config)) throw failure('WORKSPACE_CONFIG_INVALID', '工作区服务配置无效。');
    this.#root = path.resolve(root);
    this.#config = config;
    this.#dataDir = dataDir ? path.resolve(root, dataDir) : path.join(root, '.data');
    this.#file = path.join(this.#dataDir, 'workspaces.json');
    this.#codexHome = path.resolve(codexHome);
    this.#creationRoot = path.resolve(root, config.workspaceCreationRoot || './workspaces');
    if (desktopSource !== undefined && typeof desktopSource !== 'function') throw failure('WORKSPACE_CONFIG_INVALID', '工作区同步接口配置无效。');
    if (registerWorkspace !== undefined && typeof registerWorkspace !== 'function') throw failure('WORKSPACE_CONFIG_INVALID', '工作区登记接口配置无效。');
    this.#desktopSource = desktopSource;
    this.#registerWorkspace = registerWorkspace;
  }

  #serial(work) {
    const result = this.#queue.then(work, work);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async #load() {
    if (this.#loaded) return;
    await mkdir(this.#dataDir, { recursive: true });
    let state;
    try { state = await readJson(this.#file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw failure('WORKSPACE_STORE_INVALID', '工作区记录无法读取，请检查本机工作区记录文件。');
    }
    if (state !== undefined) {
      if (!object(state) || state.version !== 1 || !Array.isArray(state.created) || !Array.isArray(state.requests) || !Array.isArray(state.desktopCache)
        || ![...state.created, ...state.desktopCache].every(w => object(w) && typeof w.path === 'string' && path.isAbsolute(w.path) && typeof w.name === 'string')
        || !state.requests.every(r => object(r) && typeof r.requestId === 'string' && typeof r.name === 'string' && typeof r.path === 'string' && path.isAbsolute(r.path))) {
        throw failure('WORKSPACE_STORE_INVALID', '工作区记录格式无效，已停止覆盖该文件。');
      }
      this.#state = state;
      if (object(state.creationRoot) && state.creationRoot.configured === key(this.#creationRoot) && typeof state.creationRoot.canonical === 'string' && path.isAbsolute(state.creationRoot.canonical)) {
        this.#anchor = state.creationRoot.canonical;
      }
    }
    this.#loaded = true;
  }

  async #save() {
    if (this.#anchor) this.#state.creationRoot = { configured: key(this.#creationRoot), canonical: this.#anchor };
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(this.#state, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temp, this.#file);
    } finally { await unlink(temp).catch(() => {}); }
  }

  async #describe(record, source) {
    const declared = path.resolve(this.#root, record.path);
    let canonical = declared;
    let available = false;
    try { canonical = await realpath(declared); available = (await stat(canonical)).isDirectory(); } catch {}
    const id = source === 'configured' && typeof record.id === 'string' && record.id.length ? record.id : stableId(canonical);
    return { id, name: label(record.name, path.basename(declared) || declared), path: canonical, source, available };
  }

  #registeredProjects(state) {
    if (!object(state) || (state['local-projects'] !== undefined && !object(state['local-projects']))
      || (state['electron-saved-workspace-roots'] !== undefined && !Array.isArray(state['electron-saved-workspace-roots']))) throw new Error('Invalid desktop registry');
    const projects = state['local-projects'] || {};
    const order = Array.isArray(state['project-order']) ? state['project-order'].filter(id => typeof id === 'string') : [];
    const projectIds = [...new Set([...order, ...Object.keys(projects)])];
    const labels = object(state['electron-workspace-root-labels']) ? state['electron-workspace-root-labels'] : {};
    const records = [];
    for (const id of projectIds) {
      if (!Object.hasOwn(projects, id)) continue;
      const project = projects[id];
      if (!object(project) || !Array.isArray(project.rootPaths)) continue;
      for (const directory of project.rootPaths) {
        if (typeof directory !== 'string' || !path.isAbsolute(directory)) continue;
        records.push({ path: directory, name: label(project.name, label(labels[directory], path.basename(directory) || directory)) });
      }
    }
    for (const directory of state['electron-saved-workspace-roots'] || []) {
      if (typeof directory !== 'string' || !path.isAbsolute(directory)) continue;
      records.push({ path: directory, name: label(labels[directory], path.basename(directory) || directory) });
    }
    return records;
  }

  async #sync(force) {
    if (this.#config.syncCodexWorkspaces === false) return;
    const now = Date.now();
    if (!force && this.#lastAttempt && now - this.#lastAttempt < SYNC_INTERVAL) return;
    this.#lastAttempt = now;
    try {
      let records;
      let fallback = false;
      if (this.#desktopSource) {
        try {
          const projects = await this.#desktopSource();
          if (!Array.isArray(projects) || projects.length > 10000 || !projects.every(p => object(p) && typeof p.name === 'string' && Array.isArray(p.rootPaths))) throw new Error('Invalid project response');
          records = projects.flatMap(project => project.rootPaths.filter(p => typeof p === 'string' && path.isAbsolute(p)).map(directory => ({ path: directory, name: label(project.name, path.basename(directory) || directory) })));
        } catch { fallback = true; }
      }
      if (records === undefined) {
        const desktop = await readJson(path.join(this.#codexHome, '.codex-global-state.json'));
        records = this.#registeredProjects(desktop);
      }
      const oldCache = this.#state.desktopCache;
      const oldTime = this.#state.lastSyncedAt;
      this.#state.desktopCache = records;
      this.#state.lastSyncedAt = now;
      try { await this.#save(); }
      catch (error) { this.#state.desktopCache = oldCache; this.#state.lastSyncedAt = oldTime; throw error; }
      this.#syncError = fallback ? '未能通过本机 Codex 服务同步，当前使用桌面已保存的工作区记录。' : '';
    } catch {
      this.#syncError = '未能同步本机 Codex 工作区，已保留上次成功同步的列表。';
    }
  }

  async #creationStatus() {
    if (this.#config.allowWorkspaceCreation === false) return { canCreate: false, creationRoot: this.#anchor || this.#creationRoot };
    try {
      let cursor = this.#creationRoot;
      const missing = [];
      let ancestor;
      while (true) {
        try {
          ancestor = await realpath(cursor);
          if (!(await stat(ancestor)).isDirectory()) throw new Error('Not a directory');
          break;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          const item = await lstat(cursor).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
          if (item?.isSymbolicLink()) throw new Error('Dangling junction');
          const parent = path.dirname(cursor);
          if (parent === cursor) throw error;
          missing.unshift(path.basename(cursor));
          cursor = parent;
        }
      }
      const canonical = path.join(ancestor, ...missing);
      if (this.#anchor && key(canonical) !== key(this.#anchor)) throw failure('WORKSPACE_ROOT_CHANGED', '创建根目录指向已变化，请在家里电脑检查配置。');
      this.#anchor ||= canonical;
      await access(ancestor, constants.W_OK);
      return { canCreate: true, creationRoot: this.#anchor, missing: missing.length > 0 };
    } catch (error) {
      return { canCreate: false, creationRoot: this.#anchor || this.#creationRoot, creationError: error.code === 'WORKSPACE_ROOT_CHANGED' ? error.message : '工作区创建目录不可用，请在家里电脑检查目录和权限。' };
    }
  }

  async #snapshot({ sync = false } = {}) {
    await this.#load();
    await this.#sync(sync);
    const configured = Array.isArray(this.#config.workspaces) ? this.#config.workspaces.filter(w => object(w) && typeof w.path === 'string') : [];
    const groups = [
      ...configured.map(w => [w, 'configured']),
      ...this.#state.created.map(w => [w, 'remote']),
      ...(this.#config.syncCodexWorkspaces === false ? [] : this.#state.desktopCache.map(w => [w, 'codex'])),
    ];
    const described = await Promise.all(groups.map(([workspace, source]) => this.#describe(workspace, source)));
    const byPath = new Map();
    const ids = new Set();
    for (const workspace of described) {
      if (byPath.has(key(workspace.path))) continue;
      if (ids.has(workspace.id)) workspace.id = stableId(workspace.path);
      ids.add(workspace.id);
      byPath.set(key(workspace.path), workspace);
    }
    const { missing, ...creation } = await this.#creationStatus();
    return {
      workspaces: [...byPath.values()],
      workspaceManagement: {
        ...creation,
        canSync: this.#config.syncCodexWorkspaces !== false,
        lastSyncedAt: this.#state.lastSyncedAt,
        ...(this.#syncError ? { syncError: this.#syncError } : {}),
      },
    };
  }

  snapshot(options = {}) { return this.#serial(() => this.#snapshot(options)); }

  resolve(id) {
    return this.#serial(async () => {
      if (typeof id !== 'string' || id.length > 200) throw failure('WORKSPACE_NOT_FOUND', '工作区不存在，请刷新列表。');
      const snapshot = await this.#snapshot();
      const workspace = snapshot.workspaces.find(w => w.id === id);
      if (!workspace) throw failure('WORKSPACE_NOT_FOUND', '工作区不存在，请刷新列表。');
      if (!workspace.available) throw failure('WORKSPACE_UNAVAILABLE', '工作区目录不存在或不可访问，请在家里电脑检查。');
      return workspace;
    });
  }

  async #register(created, requestId) {
    if (!this.#registerWorkspace || created.desktopProjectId) return {};
    try {
      if (!(await stat(created.path)).isDirectory()) throw new Error('Missing workspace');
      const result = await this.#registerWorkspace({ name: created.name, path: created.path, requestId });
      if (!object(result) || typeof result.projectId !== 'string' || !result.projectId.length || result.projectId.length > 256) throw new Error('Invalid registration response');
      created.desktopProjectId = result.projectId;
      try { await this.#save(); }
      catch (error) { delete created.desktopProjectId; throw error; }
      // A following snapshot should include the new project reported by the app-server.
      this.#lastAttempt = 0;
      return {};
    } catch {
      return { registrationError: '工作区目录已创建，但尚未登记到本机 Codex。可重试同一请求完成登记。' };
    }
  }

  create({ name, requestId } = {}) {
    return this.#serial(async () => {
      validateName(name);
      validateRequestId(requestId);
      await this.#load();
      if (this.#config.allowWorkspaceCreation === false) throw failure('WORKSPACE_CREATE_DISABLED', '尚未允许远程创建工作区。');
      const previous = this.#state.requests.find(r => r.requestId === requestId);
      if (previous) {
        if (previous.name !== name) throw failure('WORKSPACE_REQUEST_CONFLICT', '同一创建请求不能改用其他工作区名称。');
        const created = this.#state.created.find(w => key(w.path) === key(previous.path));
        if (!created) throw failure('WORKSPACE_STORE_INVALID', '已创建的工作区记录不完整，请刷新并检查本机记录。');
        // A prior attempt may have created the directory but failed its disk write.
        // Re-establish durable idempotency before attempting desktop registration.
        try { await this.#save(); }
        catch { throw failure('WORKSPACE_STORE_WRITE_FAILED', '目录已创建，但记录保存失败，请在家里电脑检查。'); }
        const registration = await this.#register(created, requestId);
        const snapshot = await this.#snapshot();
        const canonical = await realpath(previous.path).catch(() => previous.path);
        const workspace = snapshot.workspaces.find(w => key(w.path) === key(canonical));
        if (!workspace) throw failure('WORKSPACE_STORE_INVALID', '已创建的工作区记录不完整，请刷新并检查本机记录。');
        return { workspace, ...snapshot, ...registration };
      }
      const creation = await this.#creationStatus();
      if (!creation.canCreate) throw failure('WORKSPACE_ROOT_UNAVAILABLE', creation.creationError || '工作区创建目录不可用。');
      if (creation.missing) await mkdir(creation.creationRoot, { recursive: true });
      const checked = await this.#creationStatus();
      if (!checked.canCreate || checked.missing) throw failure('WORKSPACE_ROOT_UNAVAILABLE', checked.creationError || '工作区创建目录不可用。');
      const directory = path.join(checked.creationRoot, name);
      try { await mkdir(directory); }
      catch (error) {
        if (error.code === 'EEXIST') throw failure('WORKSPACE_EXISTS', '同名文件夹已存在，请使用其他名称。');
        throw failure('WORKSPACE_CREATE_FAILED', '无法创建工作区，请检查家里电脑上的目录权限。');
      }
      const canonical = await realpath(directory);
      const after = await this.#creationStatus();
      if (!after.canCreate || key(path.dirname(canonical)) !== key(checked.creationRoot)) {
        throw failure('WORKSPACE_ROOT_CHANGED', '创建时检测到目录指向变化，已停止登记，请在家里电脑检查。');
      }
      const created = { id: stableId(canonical), name, path: canonical };
      this.#state.created.push(created);
      this.#state.requests.push({ requestId, name, path: canonical });
      try { await this.#save(); }
      catch { throw failure('WORKSPACE_STORE_WRITE_FAILED', '目录已创建，但记录保存失败，请在家里电脑检查。'); }
      const registration = await this.#register(created, requestId);
      const snapshot = await this.#snapshot();
      const workspace = snapshot.workspaces.find(w => key(w.path) === key(canonical));
      return { workspace, ...snapshot, ...registration };
    });
  }
}
