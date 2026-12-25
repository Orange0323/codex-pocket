import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveCodexBinary } from './codex-binary.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const MAX_WS_MESSAGE = 128 * 1024 * 1024;

function defaultBridgeStateDir() {
  if (process.env.POCKET_BRIDGE_STATE_DIR) return process.env.POCKET_BRIDGE_STATE_DIR;
  const codexHome = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.codex');
  return path.join(codexHome, 'pocket-shared-bridge');
}

export function readBridgeUrl(stateDir = defaultBridgeStateDir()) {
  try {
    const file = path.join(stateDir, 'bridge-endpoint.json');
    if (!existsSync(file)) return null;
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof record?.url !== 'string' || !record.url.startsWith('ws://127.0.0.1:')) return null;
    // Never trust stale records whose backend process is dead (Windows signal 0 check).
    if (record.pid) {
      try { process.kill(Number(record.pid), 0); } catch (e) { if (e.code === 'ESRCH') return null; }
    }
    return record.url;
  } catch { return null; }
}

const MAX_LINE = 32 * 1024 * 1024;

function launchCommand(codexBin, env) {
  let binary = resolveCodexBinary(codexBin);
  if (!binary && process.platform === 'win32') {
    const candidate = path.join(env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (!env.APPDATA || !existsSync(candidate)) {
      throw new Error('未找到本机 Codex CLI。请先安装 Codex，或在 config.json 中指定 codexBin 的绝对路径。');
    }
    binary = candidate;
  }
  binary ||= 'codex';
  if (codexBin && !path.isAbsolute(codexBin)) {
    throw new Error('codexBin 必须是 .js、.mjs 或可执行文件的绝对路径。');
  }
  if (/\.(?:cmd|bat|ps1)$/i.test(binary)) {
    throw new Error('请将 codexBin 指向 codex.js 或 codex.exe，不能使用命令行包装脚本。');
  }
  // Desktop profiles can contain effort values newer than the installed CLI.
  // Scope the compatible baseline to this process; each web turn may override it.
  const args = ['app-server', '--listen', 'stdio://', '-c', 'model_reasoning_effort="medium"'];
  return /\.(?:m?js|cjs)$/i.test(binary)
    ? { command: process.execPath, args: [binary, ...args] }
    : { command: binary, args };
}

/** One private stdio session; this class never exposes credentials or retries a turn. */
export class AppServer extends EventEmitter {
  constructor({ codexBin = '', cwd, proxyUrl, env, startupTimeoutMs = 15000, preferBridge = false, bridgeStateDir = defaultBridgeStateDir() } = {}) {
    super();
    this.options = { codexBin, cwd, proxyUrl, env, startupTimeoutMs, preferBridge, bridgeStateDir };
    this._mode = 'private';
    this._ws = null;
    this._wsGeneration = 0;
    this._bridgeTimer = null;
    this._reconnecting = false;
    this._connected = false;
    this._lastError = '';
    this._child = null;
    this._pending = new Map();
    this._nextId = 1;
    this._starting = null;
    this._closing = null;
    this._intentionalClose = false;
    this._stderrFlags = new Set();
  }

  get connected() { return this._connected; }
  get lastError() { return this._lastError; }
  get mode() { return this._mode; }
  get shared() { return this._connected && this._mode === 'shared'; }

  setMode(mode) {
    if (this._mode === mode) return;
    this._mode = mode;
  }

  start() {
    if (this._connected) return Promise.resolve();
    if (this._starting) return this._starting;
    this._starting = this._start().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _start() {
    if (this._closing) await this._closing;
    this._lastError = '';
    if (this.options.preferBridge) {
      const url = readBridgeUrl(this.options.bridgeStateDir);
      if (url) {
        try {
          await this._connectBridge(url);
          this._scheduleBridgeMonitor();
          return;
        } catch (error) {
          // Fall back to private stdio so Pocket stays usable while Desktop is offline.
          try { this._teardownWs(); } catch {}
          this._lastError = '';
        }
      }
      this._scheduleBridgeMonitor();
    }
    await this._startPrivate();
  }

  async _startPrivate() {
    this._intentionalClose = false;
    this._stderrFlags.clear();
    try {
      const env = { ...process.env, ...this.options.env };
      // A gateway password must not become available to Codex shell tools.
      delete env.POCKET_PASSWORD;
      if (this.options.proxyUrl) {
        for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
          env[key] = this.options.proxyUrl;
        }
        env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
      }
      if (env.CODEX_CLI_PATH && /codex-pocket-launcher\.exe$/i.test(env.CODEX_CLI_PATH)) {
        if (env.POCKET_BRIDGE_REAL_CLI) env.CODEX_CLI_PATH = env.POCKET_BRIDGE_REAL_CLI;
        else delete env.CODEX_CLI_PATH;
      }
      let codexBin = this.options.codexBin;
      if (codexBin && /codex-pocket-launcher\.exe$/i.test(codexBin)) {
        codexBin = env.POCKET_BRIDGE_REAL_CLI || '';
      }
      const { command, args } = launchCommand(codexBin, env);
      const child = spawn(command, args, {
        cwd: this.options.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
      this._child = child;
      this._exitPromise = new Promise(resolve => child.once('close', resolve));
      let buffer = '';
      let bufferBytes = 0;
      let discarding = false;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (discarding) {
          const end = chunk.indexOf('\n');
          if (end < 0) return;
          chunk = chunk.slice(end + 1); discarding = false;
        }
        buffer += chunk;
        bufferBytes += Buffer.byteLength(chunk, 'utf8');
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const rawLine = buffer.slice(0, newline);
          const lineBytes = Buffer.byteLength(rawLine, 'utf8');
          const line = rawLine.trim();
          buffer = buffer.slice(newline + 1);
          bufferBytes -= lineBytes + 1;
          if (lineBytes > MAX_LINE) {
            this._oversized(line.slice(0, 1024));
            continue;
          }
          if (line) this._receive(line);
        }
        if (bufferBytes > MAX_LINE) {
          this._oversized(buffer.slice(0, 1024));
          buffer = '';
          bufferBytes = 0;
          discarding = true;
        }
      });
      // Retain only categories. Raw stderr can contain account or provider data.
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        const sample = chunk.slice(0, 8192);
        if (/permission denied|access is denied|拒绝访问|os error 5/i.test(sample)) this._stderrFlags.add('permission');
        if (/unknown (?:argument|command)|unrecognized|unexpected argument/i.test(sample)) this._stderrFlags.add('version');
        if (/not logged in|authentication required|please (?:log|sign) in/i.test(sample)) this._stderrFlags.add('login');
      });
      child.stdin.on('error', () => this._fail('与 Codex 的本地连接已关闭。'));
      child.on('error', error => {
        const cause = error.code === 'ENOENT' ? '未找到程序或工作目录' : error.code === 'EACCES' ? '没有运行权限' : '无法启动进程';
        this._fail(`Codex CLI 启动失败：${cause}。请在本机终端检查 codex --version 和工作目录。`);
      });
      child.on('close', (code, signal) => {
        if (this._child !== child) return;
        this._child = null;
        if (this._intentionalClose) {
          this._connected = false;
          this._rejectAll(new Error('Codex 服务已关闭。'));
          this.emit('status', { connected: false, error: this._lastError });
        } else {
          const detail = this._stderrFlags.has('permission')
            ? '请检查 Codex 配置和数据目录的访问权限。'
            : this._stderrFlags.has('version')
              ? '本机 Codex CLI 可能不支持当前 app-server 接口。'
              : this._stderrFlags.has('login')
                ? '请先在家里电脑运行 codex login。'
                : '请在本机终端运行 codex app-server 检查配置与登录状态。';
          this._fail(this._lastError || `Codex 服务已退出（${signal || code || 0}）。${detail}`);
        }
      });
      await this.request('initialize', {
        clientInfo: { name: 'codex_pocket_local', title: 'Codex Pocket', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      }, { timeoutMs: this.options.startupTimeoutMs });
      this._write({ method: 'initialized' });
      this._connected = true;
      this.emit('status', { connected: true, error: '' });
    } catch (error) {
      this._fail(error.message || 'Codex 初始化失败。');
      await this.close();
      throw new Error(this._lastError);
    }
  }


  async _connectBridge(url) {
    this._teardownWs();
    this._intentionalClose = false;
    const generation = ++this._wsGeneration;
    const ws = new WebSocket(url, { agent: false, handshakeTimeout: 5000, maxPayload: MAX_WS_MESSAGE, perMessageDeflate: false });
    this._ws = ws;
    this._child = null;
    ws.on('message', raw => {
      if (this._ws !== ws) return;
      try { this._receive(raw.toString()); } catch {}
    });
    ws.on('close', () => {
      if (this._ws !== ws || this._intentionalClose || generation !== this._wsGeneration) return;
      this._fail('与桌面共享后端的连接已断开，正在重连。');
      this._teardownWs();
      // If a private stdio backend is running (Desktop closed), keep it alive as fallback until bridge returns.
      if (this._child && this._child.exitCode === null) {
        this._connected = false;
        this.emit('status', { connected: false, error: this._lastError, mode: this._mode });
      }
      this._scheduleBridgeReconnect();
    });
    ws.on('error', error => {
      if (this._ws !== ws) return;
      this._lastError = `连接桌面共享后端失败：${error.message}`;
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('共享后端连接超时')), 6000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', error => { clearTimeout(timer); reject(error); });
    });
    if (this._closing) throw new Error('Codex 服务正在关闭');
    this._connected = false;
    await this.request('initialize', {
      clientInfo: { name: 'codex_pocket_local', title: 'Codex Pocket', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }, { timeoutMs: this.options.startupTimeoutMs });
    this._write({ method: 'initialized' });
    this._connected = true;
    this._mode = 'shared';
    this._lastError = '';
    this.emit('status', { connected: true, error: '', mode: 'shared' });
  }

  _teardownWs() {
    const ws = this._ws;
    this._ws = null;
    this._wsGeneration++;
    if (ws) {
      try { ws.removeAllListeners('message'); ws.on('error', () => {}); ws.close(); } catch {}
      try { ws.terminate(); } catch {}
    }
  }

  _scheduleBridgeMonitor() {
    if (this._bridgeTimer) return;
    this._bridgeTimer = setInterval(() => this._tickBridgeMonitor().catch(() => {}), 5000);
    if (this._bridgeTimer.unref) this._bridgeTimer.unref();
  }

  _scheduleBridgeReconnect() {
    this._scheduleBridgeMonitor();
    this._tickBridgeMonitor().catch(() => {});
  }

  async _tickBridgeMonitor() {
    if (this._intentionalClose || this._closing || this._reconnecting) return;
    this._reconnecting = true;
    try {
      const url = readBridgeUrl(this.options.bridgeStateDir);
      const sameUrl = u1 => { try { return new URL(u1).href === new URL(url).href; } catch { return u1 === url; } };
      if (url && this._mode === 'shared' && this._connected && this._ws?.url && sameUrl(this._ws.url)) return;
      if (url) {
        const previousMode = this._mode;
        if (this._child && this._child.exitCode === null) {
          // Private stdio was running as fallback; stop it BEFORE joining Desktop's shared backend
          // so two processes never hold the same thread writer.
          const prevChild = this._child;
          this._child = null;
          try { prevChild.stdin.end(); } catch {}
          await new Promise(resolve => {
            const t = setTimeout(() => {
              try { prevChild.kill('SIGKILL'); } catch {}
              resolve();
            }, 2500);
            prevChild.once('close', () => { clearTimeout(t); resolve(); });
          });
          this._rejectAll(new Error('正在切换到桌面共享后端，请重试当前操作。'));
        }
        await this._connectBridge(url);
        if (previousMode !== 'shared') this.emit('threads/reset', { mode: 'shared' });
      } else if (this._mode === 'shared') {
        // A missing endpoint file alone is not proof that the live backend disappeared.
        // Keep an established shared connection so Pocket never splits into a private backend
        // and creates a second writer for the same threads.
        if (this._connected && this._ws?.readyState === WebSocket.OPEN) return;
        // Desktop closed or bridge went away: fall back to private stdio.
        this._teardownWs();
        this._connected = false;
        this._mode = 'private';
        this.emit('threads/reset', { mode: 'private' });
        await this._startPrivate().catch(error => this._fail(error.message));
        this.emit('status', { connected: this._connected, error: this._lastError, mode: this._mode });
      } else if (!this._connected && !this._child) {
        await this._startPrivate().catch(() => {});
      }
    } catch (error) {
      this._lastError = `桌面共享后端重连失败：${error.message}`;
    } finally {
      this._reconnecting = false;
    }
  }

  request(method, params = {}, { timeoutMs = 60000 } = {}) {
    if (this._mode === 'shared' || (!this._child && this._ws)) {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('桌面共享后端连接中，请稍候重试。'));
      }
    } else if (!this._child || this._child.exitCode !== null || this._child.killed) {
      return Promise.reject(new Error('Codex 服务未连接。请先在本机检查服务状态。'));
    }
    if (!this._connected && method !== 'initialize') {
      return Promise.reject(new Error('Codex 尚未完成初始化。'));
    }
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        const error = new Error(`Codex 请求超时（${method}）。请求可能已被接收，请先检查会话，不要重复提交。`);
        error.code = 'RPC_TIMEOUT';
        reject(error);
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(error);
      }
    });
  }

  respond(id, result) {
    this._write({ id, result });
  }

  respondError(id, message, code = -32601) {
    this._write({ id, error: { code, message } });
  }

  _write(message) {
    const payload = JSON.stringify(message);
    if (this._ws && (this._mode === 'shared' || !this._child)) {
      if (this._ws.readyState !== WebSocket.OPEN) throw new Error('桌面共享后端的连接已断开。');
      this._ws.send(payload);
      return;
    }
    if (!this._child?.stdin.writable) throw new Error('与 Codex 的本地连接已关闭。');
    this._child.stdin.write(`${payload}\n`);
  }

  _receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id')) {
        this.emit('request', { id: message.id, method: message.method, params: message.params ?? {} });
      } else {
        this.emit('notification', { method: message.method, params: message.params ?? {} });
      }
      return;
    }
    const pending = this._pending.get(message.id);
    if (!pending) return;
    this._pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(typeof message.error.message === 'string' ? message.error.message : 'Codex 请求失败。');
      error.code = message.error.code;
      pending.reject(error);
    } else pending.resolve(message.result);
  }

  _rejectAll(error) {
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this._pending.clear();
  }
  _oversized(prefix) {
    const error = Object.assign(new Error('此段历史或工具输出超过 32 MB，请缩小分页或在桌面查看；模型服务仍在运行。'), { code: 'RESPONSE_TOO_LARGE' });
    // Our numeric response IDs are serialized first by app-server. Drain the
    // oversized line without retaining it or terminating unrelated live turns.
    const match = /^\s*\{\s*"id"\s*:\s*(\d+)\s*[,}]/.exec(prefix);
    const pending = match && this._pending.get(Number(match[1]));
    if (pending) { this._pending.delete(Number(match[1])); clearTimeout(pending.timer); pending.reject(error); }
    else if (!/^\s*\{\s*"method"\s*:/.test(prefix)) this._rejectAll(error);
  }

  _fail(message) {
    this._lastError = message;
    this._connected = false;
    this._rejectAll(new Error(message));
    this.emit('status', { connected: false, error: message });
  }

  close() {
    if (this._closing) return this._closing;
    this._closing = this._close().finally(() => { this._closing = null; });
    return this._closing;
  }

  async _close() {
    this._intentionalClose = true;
    this._connected = false;
    if (this._bridgeTimer) { clearInterval(this._bridgeTimer); this._bridgeTimer = null; }
    this._rejectAll(new Error('Codex 服务已关闭。'));
    this._teardownWs();
    const child = this._child;
    if (!child) return;
    // EOF lets the real app-server shut down its own tasks first.
    child.stdin.end();
    const exited = await Promise.race([
      this._exitPromise.then(() => true),
      new Promise(resolve => { const timer = setTimeout(() => resolve(false), 1200); timer.unref(); }),
    ]);
    if (exited || !child.pid || this._child !== child) return;
    if (process.platform === 'win32') {
      // Kill only the exact process tree created above, with no command shell.
      await new Promise(resolve => {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
        killer.once('error', resolve);
        killer.once('close', resolve);
      });
    } else child.kill('SIGKILL');
    await this._exitPromise;
  }
}
