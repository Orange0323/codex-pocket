import { html, parse } from 'diff2html';

const MAX_FILES = 40;
const MAX_LINES_PER_FILE = 1200;
const MAX_PATCH_CHARS = 512 * 1024;

export function diffKindType(kind) {
  if (typeof kind === 'string') return kind.toLowerCase();
  if (kind && typeof kind.type === 'string') return kind.type.toLowerCase();
  return 'update';
}

export function shortDisplayPath(filePath, root = '') {
  const raw = String(filePath || '').replaceAll('\\', '/');
  const cleanRoot = String(root || '').replaceAll('\\', '/').replace(/\/+$/, '');
  if (cleanRoot && raw.toLowerCase().startsWith((cleanRoot + '/').toLowerCase())) return raw.slice(cleanRoot.length + 1);
  return raw;
}

function normalizeBodyLines(text, prefix) {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  if (!raw) return { lines: [], count: 0 };
  const parts = raw.split('\n');
  if (parts.length && parts.at(-1) === '') parts.pop();
  const capped = parts.slice(0, MAX_LINES_PER_FILE);
  return { lines: capped.map(line => `${prefix}${line}`), count: parts.length };
}

function looksLikeUnifiedBody(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').filter(line => line && !line.startsWith('@@') && line !== '\\ No newline at end of file');
  if (!lines.length) return false;
  return lines.every(line => line[0] === '+' || line[0] === '-' || line[0] === ' ');
}

export function changeToUnifiedDiff(change, root = '') {
  if (!change || typeof change !== 'object') return null;
  const filePath = shortDisplayPath(change.path || change.filePath || change.name || '', root);
  if (!filePath || /[\r\n\0]/.test(filePath)) return null;
  const kind = diffKindType(change.kind ?? change.type);
  const movePath = change.kind?.move_path || change.move_path || change.movePath || '';
  const safeMove = movePath ? shortDisplayPath(movePath, root).replace(/[\r\n\0]/g, '') : '';
  const body = String(change.diff ?? change.unified_diff ?? change.content ?? '');
  if (body.length > MAX_PATCH_CHARS) return { path: filePath, kind, skipped: true, reason: 'diff 过大，请查看工作区文件。' };
  const cleanPath = filePath.replace(/^b\//, '');

  if (kind === 'add' && !/^\s*@@/m.test(body)) {
    const { lines, count } = normalizeBodyLines(body, '+');
    const header = `--- /dev/null\n+++ b/${cleanPath}\n@@ -0,0 +1,${Math.min(lines.length, MAX_LINES_PER_FILE)} @@`;
    return { path: cleanPath, kind, patch: header + '\n' + lines.join('\n') + '\n', truncated: count > MAX_LINES_PER_FILE };
  }
  if (kind === 'delete' && !/^\s*@@/m.test(body)) {
    const { lines, count } = normalizeBodyLines(body, '-');
    const header = `--- a/${cleanPath}\n+++ /dev/null\n@@ -1,${Math.min(lines.length, MAX_LINES_PER_FILE)} +0,0 @@`;
    return { path: cleanPath, kind, patch: header + '\n' + lines.join('\n') + '\n', truncated: count > MAX_LINES_PER_FILE };
  }

  const bodyClean = body.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (/^---\s+/m.test(bodyClean) && /^\+\+\+\s+/m.test(bodyClean)) {
    return { path: cleanPath, kind, patch: bodyClean + '\n', truncated: false };
  }
  const lines = bodyClean ? bodyClean.split('\n') : [];
  const trimmed = lines.slice(0, MAX_LINES_PER_FILE);
  if (kind === 'update' && !looksLikeUnifiedBody(trimmed.join('\n'))) {
    return { path: cleanPath, kind, rawText: body, truncated: lines.length > MAX_LINES_PER_FILE };
  }
  if (!trimmed.length || !trimmed.some(l => l.startsWith('@@'))) {
    return { path: cleanPath, kind, rawText: body, truncated: false };
  }
  const oldName = kind === 'update' ? cleanPath : cleanPath;
  const newName = safeMove || cleanPath;
  return {
    path: newName,
    oldPath: oldName,
    kind,
    patch: `--- a/${oldName}\n+++ b/${newName}\n${trimmed.join('\n')}\n`,
    truncated: lines.length > MAX_LINES_PER_FILE,
  };
}

export function renderUnifiedHtml(unifiedDiff, { fileName = '文件' } = {}) {
  if (typeof unifiedDiff !== 'string' || !unifiedDiff.trim()) return '';
  try {
    const parsed = parse(unifiedDiff).slice(0, 1);
    if (!parsed.length || !parsed[0].blocks?.length) return '';
    return html(parsed, {
      drawFileList: false,
      outputFormat: 'line-by-line',
      highlightCode: false,
      matching: 'none',
    });
  } catch {
    return '';
  }
}

export function buildFileDiffSections(changes, { root = '', fileName = '' } = {}) {
  if (!Array.isArray(changes) || !changes.length) return [];
  return changes.slice(0, MAX_FILES).map((change, index) => {
    const norm = changeToUnifiedDiff(change, root);
    const rawPath = String(change?.path || change?.filePath || `${fileName || '变更'} ${index + 1}`);
    const kind = norm?.kind || diffKindType(change?.kind ?? change?.type);
    const base = {
      path: shortDisplayPath(rawPath, root) || `变更 ${index + 1}`,
      kind,
      truncated: Boolean(norm?.truncated),
      skipped: Boolean(norm?.skipped),
      reason: norm?.reason || '',
    };
    if (!norm?.patch) return { ...base, html: '', raw: norm?.rawText ?? String(change?.diff ?? '') };
    const rendered = renderUnifiedHtml(norm.patch);
    return { ...base, html: rendered, raw: rendered ? '' : norm.patch };
  });
}

export function buildAggregatedDiffSections(diffText) {
  if (typeof diffText !== 'string' || !diffText.trim()) return [];
  const clean = diffText.replace(/\r\n?/g, '\n');
  try {
    const files = parse(clean).slice(0, MAX_FILES);
    return files.map((file, index) => {
      const rawPath = file.newName && file.newName !== '/dev/null' ? file.newName : (file.oldName || `变更 ${index + 1}`);
      const rendered = html([file], { drawFileList: false, outputFormat: 'line-by-line', highlightCode: false, matching: 'none' });
      return {
        path: rawPath,
        kind: file.isNew ? 'add' : file.isDeleted ? 'delete' : 'update',
        truncated: false,
        skipped: false,
        reason: '',
        html: rendered,
        raw: rendered ? '' : clean,
      };
    });
  } catch {
    return [];
  }
}
