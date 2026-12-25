import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveCodexBinary } from '../lib/codex-binary.mjs';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const MAX_FRAME = 128 * 1024 * 1024;
const ENDPOINT_FILE_NAME = 'bridge-endpoint.json';

function defaultStateDir(env = process.env) {
  const codexHome = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || '.', '.codex');
  return path.join(codexHome, 'pocket-shared-bridge');
}

function resolveRealCli(env = process.env) {
  const explicit = (env.POCKET_BRIDGE_REAL_CLI || '').trim();
  if (explicit && existsSync(explicit)) return explicit;
  const resolved = resolveCodexBinary('');
  return resolved || 'codex';
}

function findCommandLineArgs(argv) {
  return argv.findIndex(a => a === 'app-server');
}

function hasListenArg(args) {
  for (const a of args) if (a === '--listen' || a.startsWith('--listen=')) return true;
  return false;
}

function findNodeReplBinary(env = process.env) {
  const fromNode = (env.CODEX_MCP_NODE_PATH || '').trim();
  if (fromNode) {
    const sibling = path.join(path.dirname(fromNode), 'node_repl.exe');
    if (existsSync(sibling)) return sibling;
  }
  const rootDir = path.join(env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'runtimes', 'cua_node');
  try {
    let best = null;
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(rootDir, entry.name, 'bin', 'node_repl.exe');
      if (!existsSync(candidate)) continue;
      const mtime = statSync(candidate).mtimeMs;
      if (!best || mtime > best.mtime) best = { path: candidate, mtime };
    }
    return best?.path || null;
  } catch { return null; }
}

function hasArgPair(args, flag, value) {
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === flag && args[i + 1] === value) return true;
  }
  return false;
}

/**
 * Desktop marks CODEX_CLI_PATH as source="override" and skips three native-only settings:
 *   1) CODEX_APP_RUNTIME_CLI_PATH points at the wrapper instead of the real codex.exe
 *   2) CODEX_MCP_NODE_PATH may be omitted
 *   3) getAppServerArgs() skips --plugin-mcp-launch-cwd / --mcp-launch-cwd (computer-use / node_repl)
 * Restore them so the shared backend is identical to Desktop's native stdio backend.
 */
export function buildBackendLaunch(argv, env = process.env) {
  const appIdx = findCommandLineArgs(argv);
  const filtered = argv.filter(a => a !== '--stdio');
  const restored = [...filtered];
  const codexHome = (env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || '.', '.codex'));
  const nodeRepl = findNodeReplBinary(env);
  if (nodeRepl && path.isAbsolute(codexHome)) {
    const pluginSpecs = [
      ['--plugin-mcp-launch-cwd', 'unified-computer-use@openai-bundled', 'cua_repl', codexHome],
      ['--mcp-launch-cwd', 'node_repl', nodeRepl, codexHome],
      ['--mcp-launch-cwd', 'artifact_session', nodeRepl, codexHome],
    ];
    for (const [flag, scope, a1, a2] of pluginSpecs) {
      if (!hasArgPair(restored, flag, scope)) {
        restored.push(flag, scope, a1, a2);
      }
    }
  }

  const nextEnv = { ...env };
  nextEnv.CODEX_APP_RUNTIME_CLI_PATH = resolveRealCli(nextEnv);
  if (!nextEnv.CODEX_MCP_NODE_PATH && nodeRepl) nextEnv.CODEX_MCP_NODE_PATH = path.join(path.dirname(nodeRepl), 'node.exe');
  delete nextEnv.CODEX_CLI_PATH;
  return { args: restored, env: nextEnv, url: null };
}

async function allocatePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function openWs(url, timeoutMs = 5000) {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { agent: false, handshakeTimeout: timeoutMs, maxPayload: MAX_FRAME, perMessageDeflate: false });
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error('WebSocket connect timeout'));
    }, timeoutMs);
    ws.once('open', () => {
      clearTimeout(timer);
      ws.off('error', reject);
      resolve(ws);
    });
    ws.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  renameSync(tmp, file);
}

export function publishEndpoint(stateDir, record) {
  writeJsonAtomic(path.join(stateDir, ENDPOINT_FILE_NAME), record);
  writeFileSync(path.join(stateDir, 'bridge-url.txt'), record.url + '\n', 'utf8');
}

export function ensureEndpointPublished(stateDir, record) {
  try {
    const file = path.join(stateDir, ENDPOINT_FILE_NAME);
    if (existsSync(file)) {
      try {
        const current = JSON.parse(readFileSync(file, 'utf8'));
        if (current?.url !== record.url) return false;
        const urlFile = path.join(stateDir, 'bridge-url.txt');
        if (!existsSync(urlFile) || readFileSync(urlFile, 'utf8').trim() !== record.url) {
          writeFileSync(urlFile, record.url + '\n', 'utf8');
        }
        return true;
      } catch {
        // A torn or malformed record is replaced by the live bridge below.
      }
    }
    publishEndpoint(stateDir, record);
    return true;
  } catch {
    return false;
  }
}

export function startEndpointHeartbeat(stateDir, record, intervalMs = 5000) {
  const timer = setInterval(() => ensureEndpointPublished(stateDir, record), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function withdrawEndpoint(stateDir, url) {
  try {
    const file = path.join(stateDir, ENDPOINT_FILE_NAME);
    if (existsSync(file)) {
      const current = JSON.parse(readFileSync(file, 'utf8'));
      if (current.url === url) {
        unlinkSync(file);
        const urlFile = path.join(stateDir, 'bridge-url.txt');
        if (existsSync(urlFile) && readFileSync(urlFile, 'utf8').trim() === url) unlinkSync(urlFile);
      }
    }
  } catch {}
}

export function readBridgeEndpoint(stateDir) {
  try {
    const file = path.join(stateDir, ENDPOINT_FILE_NAME);
    if (!existsSync(file)) return null;
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (!record?.url || typeof record.url !== 'string' || !record.url.startsWith('ws://127.0.0.1:')) return null;
    return record;
  } catch { return null; }
}

function runPassthrough(realCli, argv) {
  return new Promise(resolve => {
    const child = spawn(realCli, argv, {
      cwd: process.cwd(),
      env: process.env,
      stdio: 'inherit',
      windowsHide: true,
      shell: false,
    });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code !== null && code !== undefined ? code : 1));
  });
}

/**
 * One Desktop bridge session:
 *   Desktop GUI <--stdio--> this bridge <--WS--> codex app-server --listen ws://127.0.0.1:<port>
 * Lifecycle invariant: the backend never outlives its bridge, and if the bridge fails before
 * reading any GUI stdin it falls back to native stdio so Desktop can always start.
 */
async function runBridge(argv, stateDir) {
  const realCli = resolveRealCli(process.env);
  const port = await allocatePort();
  const url = `ws://127.0.0.1:${port}`;
  const base = buildBackendLaunch(argv, process.env);
  const finalArgs = hasListenArg(argv)
    ? base.args
    : base.args.slice(0, findCommandLineArgs(base.args) + 1).concat(['--listen', url], base.args.slice(findCommandLineArgs(base.args) + 1));
  const env = base.env;
  const child = spawn(realCli, finalArgs, {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
  });

  let childClosed = false;
  let stopping = false;
  const childClosedPromise = new Promise(resolve => {
    child.once('close', code => {
      childClosed = true;
      resolve(code);
    });
  });
  child.on('error', () => {});

  let stopEndpointHeartbeat = () => {};
  const stopBackend = async () => {
    if (stopping) return;
    stopping = true;
    stopEndpointHeartbeat();
    stopEndpointHeartbeat = () => {};
    withdrawEndpoint(stateDir, url);
    if (childClosed) return;
    try { child.kill('SIGKILL'); } catch {}
    await Promise.race([childClosedPromise, new Promise(r => setTimeout(r, 2000))]);
  };

  process.on('exit', () => { try { if (!childClosed) child.kill('SIGKILL'); } catch {} });
  process.on('SIGTERM', async () => { await stopBackend(); process.exit(143); });
  process.on('SIGINT', async () => { await stopBackend(); process.exit(130); });
  process.on('SIGHUP', async () => { await stopBackend(); process.exit(129); });

  child.stderr.on('data', chunk => { try { process.stderr.write(chunk); } catch {} });
  child.stdout.on('data', chunk => { try { process.stderr.write(chunk); } catch {} });

  const deadline = Date.now() + 20000;
  let ws = null;
  while (Date.now() < deadline) {
    if (childClosed) break;
    try { ws = await openWs(url, 2000); break; }
    catch { await new Promise(r => setTimeout(r, 150)); }
  }
  if (!ws) {
    await stopBackend();
    process.stderr.write('[pocket-bridge] backend WebSocket unavailable, falling back to native stdio\n');
    return await runPassthrough(realCli, argv);
  }

  const endpointRecord = {
    url,
    port,
    pid: child.pid,
    bridgePid: process.pid,
    startedAt: new Date().toISOString(),
  };
  publishEndpoint(stateDir, endpointRecord);
  stopEndpointHeartbeat = startEndpointHeartbeat(stateDir, endpointRecord);

  let stdinEnded = false;
  let writeChain = Promise.resolve();

  const enqueueSend = text => {
    writeChain = writeChain.then(async () => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('bridge websocket not open');
      ws.send(text);
    }).catch(err => {
      try { process.stderr.write(`[pocket-bridge] send failed: ${err.message}\n`); } catch {}
    });
  };

  const handleWsMessage = data => {
    try {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
      for (const line of lines) process.stdout.write(line + '\n');
    } catch {}
  };

  ws.on('message', handleWsMessage);
  ws.on('error', () => {});
  ws.on('close', () => {
    if (stopping || stdinEnded) return;
    // Attempt a bounded reconnect if the backend process is still alive.
    if (childClosed) {
      stopBackend().then(() => process.exit(1));
      return;
    }
    (async () => {
      for (let i = 0; i < 20 && !stopping && !childClosed; i++) {
        try {
          const next = await openWs(url, 2000);
          next.on('message', handleWsMessage);
          next.on('error', () => {});
          next.on('close', () => { if (!stopping && !childClosed) stopBackend().then(() => process.exit(1)); });
          ws = next;
          return;
        } catch { await new Promise(r => setTimeout(r, 250)); }
      }
      if (!stopping) await stopBackend().then(() => process.exit(1));
    })();
  });

  let stdinBuf = '';
  process.stdin.on('data', chunk => {
    stdinBuf += chunk.toString('utf8');
    if (Buffer.byteLength(stdinBuf, 'utf8') > MAX_FRAME) {
      stdinBuf = '';
      stopBackend().then(() => process.exit(1));
      return;
    }
    let idx;
    while ((idx = stdinBuf.indexOf('\n')) !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      if (line) enqueueSend(line);
    }
  });
  process.stdin.on('end', () => { stdinEnded = true; stopBackend().then(() => process.exit(0)); });
  process.stdin.on('error', () => { stopBackend().then(() => process.exit(0)); });
  process.stdin.resume();

  const exitCode = await childClosedPromise;
  await stopBackend();
  process.exitCode = exitCode !== null && exitCode !== undefined ? exitCode : 0;
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  const stateDir = (env.POCKET_BRIDGE_STATE_DIR || '').trim() || defaultStateDir(env);
  const appIdx = findCommandLineArgs(argv);
  if (appIdx === -1 || argv.includes('--print-startup-config') || argv.includes('--startup-oauth')) {
    process.exitCode = await runPassthrough(resolveRealCli(env), argv);
    return;
  }
  try {
    await runBridge(argv, stateDir);
  } catch (error) {
    try { process.stderr.write(`[pocket-bridge] bridge failed (${String(error?.message || error).slice(0, 200)}), fallback to native stdio\n`); } catch {}
    process.exitCode = await runPassthrough(resolveRealCli(env), argv);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).toLowerCase()) {
  main().then(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 1500).unref();
  }).catch(() => process.exit(1));
}
