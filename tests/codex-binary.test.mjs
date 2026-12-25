import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveCodexBinary } from '../lib/codex-binary.mjs';

const root = 'C:\\Users\\Example\\AppData\\Local\\OpenAI\\Codex\\bin';

function runtime(name) {
  const directory = path.win32.join(root, name);
  return {
    directory,
    codex: path.win32.join(directory, 'codex.exe'),
    host: path.win32.join(directory, 'codex-code-mode-host.exe'),
  };
}

function memoryFs(entries, mtimes) {
  const files = new Set();
  for (const [name, present] of Object.entries(entries)) {
    const directory = runtime(name);
    if (present.codex) files.add(directory.codex);
    if (present.host) files.add(directory.host);
  }
  return {
    platform: 'win32',
    pathImpl: path.win32,
    existsSync: filePath => files.has(filePath),
    readdirSync: directory => {
      assert.equal(directory, root);
      return Object.keys(entries).map(name => ({ name, isDirectory: () => !entries[name].link }));
    },
    statSync: filePath => ({ isFile: () => files.has(filePath), mtimeMs: mtimes[filePath] ?? 0 }),
  };
}

test('keeps an explicitly configured complete Windows runtime', () => {
  const old = runtime('old');
  const latest = runtime('latest');
  const options = memoryFs(
    { old: { codex: true, host: true }, latest: { codex: true, host: true } },
    { [old.codex]: 10, [old.host]: 10, [latest.codex]: 20, [latest.host]: 20 },
  );
  assert.equal(resolveCodexBinary(old.codex, options), old.codex);
});

test('selects the newest complete sibling when the configured runtime lacks the code-mode host', () => {
  const broken = runtime('broken');
  const older = runtime('older');
  const newer = runtime('newer');
  const options = memoryFs(
    {
      broken: { codex: true, host: false },
      older: { codex: true, host: true },
      newer: { codex: true, host: true },
    },
    {
      [broken.codex]: 300,
      [older.codex]: 100,
      [older.host]: 100,
      [newer.codex]: 200,
      [newer.host]: 250,
    },
  );
  assert.equal(resolveCodexBinary(broken.codex, options), newer.codex);
});

test('falls back to a complete sibling when the configured executable is already gone', () => {
  const missing = runtime('missing');
  const available = runtime('available');
  const options = memoryFs(
    {
      missing: { codex: false, host: false },
      available: { codex: true, host: true },
    },
    { [available.codex]: 20, [available.host]: 30 },
  );
  assert.equal(resolveCodexBinary(missing.codex, options), available.codex);
});

test('a leftover host without codex.exe is incomplete and directory links are skipped', () => {
  const broken = runtime('broken');
  const available = runtime('available');
  const linked = runtime('linked');
  const options = memoryFs(
    { broken: { host: true }, available: { codex: true, host: true }, linked: { codex: true, host: true, link: true } },
    { [available.codex]: 10, [linked.codex]: 30 },
  );
  assert.equal(resolveCodexBinary(broken.codex, options), available.codex);
});

test('keeps the configured path when no complete sibling exists', () => {
  const broken = runtime('broken');
  const options = memoryFs({ broken: { codex: true, host: false } }, { [broken.codex]: 10 });
  assert.equal(resolveCodexBinary(broken.codex, options), broken.codex);
});

test('does not inspect non-desktop executables, non-bin layouts, or other platforms', () => {
  let reads = 0;
  const options = {
    platform: 'win32',
    pathImpl: path.win32,
    existsSync: () => false,
    readdirSync: () => {
      reads += 1;
      return [];
    },
    statSync: () => ({ mtimeMs: 0 }),
  };
  assert.equal(resolveCodexBinary('C:\\tools\\codex.cmd', options), 'C:\\tools\\codex.cmd');
  assert.equal(
    resolveCodexBinary('C:\\tools\\nested\\codex.exe', options),
    'C:\\tools\\nested\\codex.exe',
  );
  assert.equal(
    resolveCodexBinary('C:\\Users\\Example\\AppData\\Local\\OpenAI\\Codex\\bin\\old\\codex.exe', {
      ...options,
      platform: 'linux',
    }),
    'C:\\Users\\Example\\AppData\\Local\\OpenAI\\Codex\\bin\\old\\codex.exe',
  );
  assert.equal(reads, 0);
});
