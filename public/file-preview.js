function resolveWorkspaceHref(href, root, { fromPath = '', allowRelative = true } = {}) {
  if (typeof href !== 'string' || typeof root !== 'string' || !root.trim()) return null;
  let target;
  try {
    target = decodeURIComponent(href).trim();
  } catch {
    return null;
  }
  target = target.split(/[?#]/, 1)[0].replace(/:\d+(?::\d+)?$/, '');
  if (!target || target.includes('\0')) return null;
  target = target.replaceAll('\\', '/');

  const rawRoot = root.trim().replaceAll('\\', '/');
  const normalizedRoot = rawRoot === '/' ? '/' : rawRoot.replace(/\/+$/, '');
  if (!normalizedRoot) return null;
  const windowsPath = /^[A-Za-z]:(?:\/|$)/.test(normalizedRoot) || normalizedRoot.startsWith('//');
  const fold = (value) => windowsPath ? value.toLowerCase() : value;
  const windowsAbsolute = /^[A-Za-z]:\//.test(target);
  if (!windowsAbsolute && /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const absolute = windowsAbsolute || target.startsWith('/');
  let relative;
  const parts = [];
  if (absolute) {
    const rootPrefix = normalizedRoot.endsWith('/') ? normalizedRoot : normalizedRoot + '/';
    if (!fold(target).startsWith(fold(rootPrefix))) return null;
    relative = target.slice(rootPrefix.length);
  } else {
    if (!allowRelative) return null;
    relative = target;
    parts.push(...fromPath.replaceAll('\\', '/').split('/').filter((part) => part && part !== '.'));
    parts.pop();
    if (parts.some((part) => part === '..' || part.includes(':'))) return null;
  }

  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part.includes(':')) return null;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length ? parts.join('/') : null;
}

export function previewLinkHref(href, fromPath, root) {
  return resolveWorkspaceHref(href, root, { fromPath, allowRelative: true });
}

export function workspaceLinkHref(href, root) {
  return resolveWorkspaceHref(href, root, { allowRelative: true });
}

export function workspaceFilePath(value, root) {
  return resolveWorkspaceHref(value, root, { allowRelative: false });
}
