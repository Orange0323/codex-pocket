export function previewLinkHref(href, fromPath, root) {
  let target;
  try { target = decodeURIComponent(href); }
  catch { return null; }
  target = target.split(/[?#]/, 1)[0].replaceAll('\\', '/');
  if (!target || target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.includes(':') || target.includes('\0')) return null;
  const from = fromPath.split('/');
  from.pop();
  const rootParts = root.replaceAll('\\', '/').split('/').filter(Boolean);
  const parts = [...rootParts, ...from];
  for (const part of target.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length <= rootParts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length > rootParts.length ? parts.slice(rootParts.length).join('/') : null;
}
