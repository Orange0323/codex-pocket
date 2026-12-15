import http from 'node:http';

const GROUP = 'CODEX-Pocket';
const AUTO_GROUP = 'CODEX-Pocket-Auto';
const DEFAULT_PIPE = '\\\\.\\pipe\\verge-mihomo';
const RESERVED = new Set(['GLOBAL', 'DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'DNS']);
const GROUP_TYPES = new Set(['SELECTOR', 'URLTEST', 'FALLBACK', 'LOADBALANCE', 'RELAY']);

function error(code, message) { return Object.assign(new Error(message), { code }); }
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function safeName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f]|:\/\/|(?:password|token|secret)=/i.test(value);
}
function members(group, proxies) {
  const nodes = [];
  const seen = new Set();
  for (const name of group.all) {
    if (!safeName(name) || RESERVED.has(name.toUpperCase()) || seen.has(name) || !Object.hasOwn(proxies, name)) continue;
    const proxy = proxies[name];
    if (!record(proxy) || typeof proxy.type !== 'string' || !/^[A-Za-z][A-Za-z0-9 -]{0,63}$/.test(proxy.type)) continue;
    const type = proxy.type.toUpperCase();
    if (RESERVED.has(type) || GROUP_TYPES.has(type) || Array.isArray(proxy.all)) continue;
    const node = { name, type: proxy.type };
    if (typeof proxy.alive === 'boolean') node.alive = proxy.alive;
    const history = Array.isArray(proxy.history) ? proxy.history : [];
    const delay = history.at(-1)?.delay;
    if (Number.isInteger(delay) && delay >= 0 && delay <= 65535) node.delay = delay;
    nodes.push(node);
    seen.add(name);
  }
  // Only the dedicated URL-test subgroup may appear as a selectable group.
  const auto = proxies[AUTO_GROUP];
  if (group.all.includes(AUTO_GROUP) && record(auto) && auto.type === 'URLTest'
    && Array.isArray(auto.all) && auto.all.length && auto.all.every(name => seen.has(name))) {
    nodes.unshift({
      name: AUTO_GROUP, type: 'URLTest', candidateCount: auto.all.length,
      activeNode: auto.all.includes(auto.now) ? auto.now : null,
    });
  }
  return nodes;
}

/** A deliberately narrow local Mihomo client. No generic API forwarding. */
export class ClashClient {
  #pipe;
  #enabled;
  #timeoutMs;
  #maxResponseBytes;
  #transport;
  #selecting = false;

  constructor({ pipe = DEFAULT_PIPE, group = GROUP, enabled = false, timeoutMs = 3000, maxResponseBytes = 2 * 1024 * 1024, transport = http.request } = {}) {
    // Reject remote UNC hosts, URLs, filesystem paths and pipe subpaths.
    if (typeof pipe !== 'string' || !/^\\\\\.\\pipe\\[A-Za-z0-9_.-]{1,128}$/.test(pipe)) {
      throw error('CLASH_CONFIG', 'Clash 控制接口必须是本机 Windows 命名管道。');
    }
    if (group !== GROUP) throw error('CLASH_CONFIG', '只能控制 CODEX-Pocket 专用节点组。');
    if (typeof enabled !== 'boolean' || !Number.isInteger(timeoutMs) || timeoutMs < 10 || timeoutMs > 30000
      || !Number.isInteger(maxResponseBytes) || maxResponseBytes < 256 || maxResponseBytes > 8 * 1024 * 1024
      || typeof transport !== 'function') throw error('CLASH_CONFIG', 'Clash 本机连接配置无效。');
    this.#pipe = pipe;
    this.#enabled = enabled;
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
    // Dependency injection is for trusted local tests, never loaded from browser input.
    this.#transport = transport;
  }

  #empty() { return { enabled: this.#enabled, available: false, mode: null, group: GROUP, current: null, nodes: [] }; }

  #request(method, endpoint, value) {
    const groupPath = `/proxies/${encodeURIComponent(GROUP)}`;
    if (!((method === 'GET' && ['/configs', '/proxies', groupPath].includes(endpoint))
      || (method === 'PUT' && endpoint === groupPath))) throw error('CLASH_OPERATION', '不支持此 Clash 操作。');
    return new Promise((resolve, reject) => {
      let settled = false;
      let request;
      let timer;
      const finish = (failure, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (failure) reject(failure); else resolve(result);
      };
      const body = value === undefined ? null : JSON.stringify(value);
      try {
        request = this.#transport({
          socketPath: this.#pipe,
          hostname: 'localhost',
          path: endpoint,
          method,
          agent: false,
          headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) },
        }, response => {
          const chunks = [];
          let bytes = 0;
          response.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > this.#maxResponseBytes) {
              finish(error('CLASH_RESPONSE_TOO_LARGE', 'Clash 返回的数据超过限制。'));
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', () => finish(error('CLASH_UNAVAILABLE', 'Clash 本机连接中断。')));
          response.on('aborted', () => finish(error('CLASH_UNAVAILABLE', 'Clash 本机连接中断。')));
          response.on('end', () => {
            if (response.statusCode === 404) return finish(error('CLASH_GROUP_MISSING', '未找到 CODEX-Pocket 节点组，请先在家里电脑配置分流。'));
            if (response.statusCode === 401 || response.statusCode === 403) return finish(error('CLASH_DENIED', '无法访问 Clash 本机控制接口。'));
            if (response.statusCode < 200 || response.statusCode >= 300) return finish(error('CLASH_API_ERROR', 'Clash 未能完成此操作。'));
            if (response.statusCode === 204) return finish(null, {});
            let result;
            try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
            catch { return finish(error('CLASH_INVALID_RESPONSE', 'Clash 返回了无效数据。')); }
            if (!record(result)) return finish(error('CLASH_INVALID_RESPONSE', 'Clash 返回了无效数据。'));
            finish(null, result);
          });
        });
        request.on('error', () => finish(error('CLASH_UNAVAILABLE', '无法连接家里电脑上的 Clash，请检查 Clash 是否正在运行。')));
        timer = setTimeout(() => {
          finish(error('CLASH_TIMEOUT', 'Clash 本机接口响应超时，请稍后重试。'));
          request.destroy();
        }, this.#timeoutMs);
        if (body) request.write(body);
        request.end();
      } catch {
        finish(error('CLASH_UNAVAILABLE', '无法连接家里电脑上的 Clash，请检查本机控制接口。'));
        request?.destroy();
      }
    });
  }

  #validateGroup(group) {
    if (!record(group) || group.type !== 'Selector' || !Array.isArray(group.all) || group.all.length > 10000) {
      throw error('CLASH_GROUP_TYPE', 'CODEX-Pocket 必须配置为手动选择节点组。');
    }
    return group;
  }

  async #read() {
    const [config, payload, group] = await Promise.all([
      this.#request('GET', '/configs'),
      this.#request('GET', '/proxies'),
      this.#request('GET', `/proxies/${encodeURIComponent(GROUP)}`),
    ]);
    if (!record(payload.proxies)) throw error('CLASH_INVALID_RESPONSE', 'Clash 返回了无效节点列表。');
    this.#validateGroup(group);
    return { mode: ['rule', 'global', 'direct'].includes(config.mode) ? config.mode : 'unknown', proxies: payload.proxies, group };
  }

  #view({ mode, proxies, group }) {
    const nodes = members(group, proxies);
    return { enabled: true, available: true, mode, group: GROUP, current: nodes.some(n => n.name === group.now) ? group.now : null, nodes };
  }

  async status() {
    if (!this.#enabled) return this.#empty();
    try { return this.#view(await this.#read()); }
    catch (failure) { return { ...this.#empty(), error: failure.message }; }
  }

  async select(name) {
    if (!this.#enabled) throw error('CLASH_DISABLED', '尚未启用网页节点切换。');
    if (!safeName(name) || RESERVED.has(name.toUpperCase())) throw error('CLASH_NODE_INVALID', '请选择专用节点组中的代理节点。');
    if (this.#selecting) throw error('CLASH_BUSY', '正在切换节点，请等待完成。');
    this.#selecting = true;
    try {
      const snapshot = await this.#read();
      if (!members(snapshot.group, snapshot.proxies).some(node => node.name === name)) {
        throw error('CLASH_NODE_INVALID', '该节点不在 CODEX-Pocket 专用节点组中。');
      }
      await this.#request('PUT', `/proxies/${encodeURIComponent(GROUP)}`, { name });
      const confirmed = this.#validateGroup(await this.#request('GET', `/proxies/${encodeURIComponent(GROUP)}`));
      if (confirmed.now !== name || !confirmed.all.includes(name)) {
        throw error('CLASH_SELECTION_UNCONFIRMED', '未能确认节点切换结果，请刷新状态后再试。');
      }
      return this.#view({ ...snapshot, group: confirmed });
    } finally { this.#selecting = false; }
  }
}
