import fs from 'node:fs';
import path from 'node:path';

function fileMtime(statSync, filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    const value = Number(stat.mtimeMs);
    return Number.isFinite(value) ? value : 0;
  } catch {
    return null;
  }
}

export function resolveCodexBinary(codexBin, options = {}) {
  const platform = options.platform ?? process.platform;
  if (!codexBin || platform !== 'win32') return codexBin;

  const paths = options.pathImpl ?? path.win32;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readdirSync = options.readdirSync ?? fs.readdirSync;
  const statSync = options.statSync ?? fs.lstatSync;

  if (!paths.isAbsolute(codexBin) || paths.basename(codexBin).toLowerCase() !== 'codex.exe') return codexBin;

  const runtimeDir = paths.dirname(codexBin);
  const hostPath = paths.join(runtimeDir, 'codex-code-mode-host.exe');
  if (existsSync(codexBin) && existsSync(hostPath)) return codexBin;

  const runtimeRoot = paths.dirname(runtimeDir);
  if (paths.basename(runtimeRoot).toLowerCase() !== 'bin') return codexBin;

  let entries;
  try {
    entries = readdirSync(runtimeRoot, { withFileTypes: true });
  } catch {
    return codexBin;
  }

  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryDir = paths.join(runtimeRoot, entry.name);
    const candidate = paths.join(entryDir, 'codex.exe');
    const candidateHost = paths.join(entryDir, 'codex-code-mode-host.exe');
    const exeTime = fileMtime(statSync, candidate);
    const hostTime = fileMtime(statSync, candidateHost);
    if (exeTime === null || hostTime === null) continue;
    const mtime = Math.max(exeTime, hostTime);
    if (!best || mtime > best.mtime || (mtime === best.mtime && candidate < best.binary)) {
      best = { binary: candidate, mtime };
    }
  }

  return best?.binary ?? codexBin;
}
