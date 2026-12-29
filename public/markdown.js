export { latestQuestions, readReply, replyText } from './questions.js';
import MarkdownIt from 'markdown-it';
import cjkFriendly from 'markdown-it-cjk-friendly';
import { previewLinkHref, workspaceFilePath, workspaceLinkHref } from './file-preview.js';
import { createScope, evaluateExpression, evaluateStatements } from './chatgpt-expr.js';
const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true }).use(cjkFriendly);
const escapeHtml = markdown.utils.escapeHtml;

function replyLink(href, workspace) {
  if (workspace?.previewPath && /\.(md|markdown)$/i.test(workspace.previewPath)) {
    const target = previewLinkHref(href, workspace.previewPath, workspace.path || '');
    return target ? { href: target, preview: true } : null;
  }
  if (/^https?:\/\//i.test(href)) return { href, download: false };
  const target = workspaceLinkHref(href, workspace?.path || '');
  return target ? { href: target, preview: true } : null;
}

function validSandboxPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/mnt/data/')) return false;
  if (path.endsWith('/') || path.includes('\\') || path.includes('..')) return false;
  if (/[\x00-\x1f\x7f?#]/.test(path)) return false;
  const rest = path.slice('/mnt/data/'.length);
  return rest.length > 0 && rest.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function sandboxFilePath(href) {
  const value = String(href || '').trim();
  if (!/^sandbox:/i.test(value)) return null;
  let path = value.slice('sandbox:'.length);
  try { path = decodeURIComponent(path); } catch { return null; }
  return validSandboxPath(path) ? path : null;
}

function dedentBlockText(text) {
  const lines = String(text || '').split(/\r?\n/);
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return '';
  const indents = lines.filter(line => line.trim()).map(line => /^[ \t]*/.exec(line)[0]);
  if (!indents.length) return lines.join('\n');
  let common = indents[0];
  for (const indent of indents) {
    let i = 0;
    while (i < common.length && i < indent.length && common[i] === indent[i]) i++;
    common = common.slice(0, i);
    if (!common) break;
  }
  if (!common) return lines.join('\n');
  return lines.map(line => (line.startsWith(common) ? line.slice(common.length) : line)).join('\n');
}

function workspacePath(value, workspace) {
  return workspaceFilePath(value, workspace?.path || '');
}

function replyCode(token, workspace) {
  const text = token.content;
  const path = workspacePath(text, workspace);
  if (!path) return `<code>${escapeHtml(text)}</code>`;
  return `<a href="#" data-preview-path="${escapeHtml(path)}">${escapeHtml(text)}</a>`;
}

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const href = token.attrGet('href');
  const sandboxPath = sandboxFilePath(href);
  if (sandboxPath) {
    const name = sandboxPath.split('/').pop();
    token.attrs = token.attrs.filter(([name]) => name !== 'href' && name !== 'title');
    token.attrSet('href', '#');
    token.attrSet('data-cg-sandbox', sandboxPath);
    token.attrSet('class', 'cg-file-link');
    token.attrSet('role', 'button');
    token.attrSet('aria-label', `打开 ${name}`);
    return renderer.renderToken(tokens, index, options);
  }
  const link = replyLink(href, env.workspace);
  if (link) {
    token.attrSet('href', link.href);
    if (link.preview) {
      token.attrSet('data-preview-path', link.href);
      token.attrSet('href', '#');
    }
    else if (link.download) token.attrSet('download', '');
    else {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    }
  } else {
    token.attrs = token.attrs.filter(([name]) => name !== 'href');
    token.attrSet('title', href);
  }
  return renderer.renderToken(tokens, index, options);
};

markdown.renderer.rules.code_inline = (tokens, index, options, env) => replyCode(tokens[index], env.workspace);

// Generated image cards use the authenticated image API. Markdown image URLs
// are shown as links so displaying a reply never fetches third-party images.
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const label = escapeHtml(renderer.renderInlineAsText(token.children || [], options, env) || '图片');
  const link = replyLink(token.attrGet('src'), env.workspace);
  if (!link) return label;
  if (link.preview) return `<a href="#" data-preview-path="${escapeHtml(link.href)}">${label}</a>`;
  const attrs = link.download ? 'download' : 'target="_blank" rel="noopener noreferrer"';
  return `<a href="${escapeHtml(link.href)}" ${attrs}>${label}</a>`;
};

function codeBlock(tokens, index) {
  const token = tokens[index];
  const language = token.info.trim().split(/\s+/, 1)[0];
  const safeLang = /^[A-Za-z0-9+#._-]{1,24}$/.test(language) ? language.toLowerCase() : '';
  return `<figure class="code-block"><figcaption><span>${escapeHtml(language || '代码')}</span><button type="button" class="copy-button">复制</button></figcaption><pre><code${safeLang ? ` data-lang="${safeLang}"` : ''}>${escapeHtml(token.content)}</code></pre></figure>\n`;
}

markdown.renderer.rules.fence = codeBlock;
markdown.renderer.rules.code_block = codeBlock;
markdown.renderer.rules.table_open = () => '<div class="markdown-table" tabindex="0" aria-label="表格"><table>\n';
markdown.renderer.rules.table_close = () => '</table></div>\n';
for (const name of ['th_open', 'td_open']) {
  markdown.renderer.rules[name] = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const align = /^text-align:(left|center|right)$/.exec(token.attrGet('style'));
    token.attrs = align ? [['class', `markdown-align-${align[1]}`]] : null;
    return renderer.renderToken(tokens, index, options);
  };
}

const CHATGPT_COMPONENT_TAGS = new Set([
  'WritingBlock', 'MemoryCite', 'Cite', 'Entity', 'Link',
  'box', 'row', 'grid', 'grid-item', 'card', 'caption', 'title', 'text',
  'list', 'list-item', 'label', 'badge', 'icon', 'divider', 'spacer',
  'radio-group', 'radio', 'button', 'input', 'slider', 'checkbox',
  'Chart', 'AsyncImage', 'AsyncImageGroup', 'svg',
]);
const CHATGPT_SVG_TAGS = new Set([
  'svg', 'path', 'rect', 'circle', 'g', 'defs', 'marker', 'line', 'polyline', 'polygon', 'ellipse',
]);
const CHATGPT_ALL_TAGS = new Set([...CHATGPT_COMPONENT_TAGS, ...CHATGPT_SVG_TAGS]);

function chatGptAttrText(node, name) {
  const value = node?.attrs?.[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function chatGptAttrBool(node, name) {
  const value = node?.attrs?.[name];
  return value === true
    || (typeof value === 'object' && value !== null)
    || (typeof value === 'string' && !/^(?:false|0|off)$/i.test(value));
}

function chatGptAttrNumber(node, name, min, max) {
  const raw = node?.attrs?.[name];
  if (raw === undefined || raw === null || raw === '') return null;
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function resolveChatGptAttrs(attrs, scope) {
  const resolved = {};
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'expression' in value) {
      const evaluated = evaluateExpression(value.expression, scope);
      if (evaluated !== undefined) resolved[name] = evaluated;
    } else {
      resolved[name] = value;
    }
  }
  return resolved;
}

function findChatGptTagEnd(text, start) {
  let quote = '';
  let braces = 0;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{') { braces++; continue; }
    if (ch === '}') { if (braces > 0) braces--; continue; }
    if (ch === '>' && braces === 0) return i;
    if (ch === '<' && braces === 0) return -1;
  }
  return -1;
}

function parseChatGptAttrs(source) {
  const attrs = {};
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i++;
    if (i >= source.length) break;
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_:.-]*/.exec(source.slice(i));
    if (!nameMatch) { i++; continue; }
    const name = nameMatch[0];
    i += name.length;
    while (i < source.length && /\s/.test(source[i])) i++;
    if (source[i] !== '=') { attrs[name] = true; continue; }
    i++;
    while (i < source.length && /\s/.test(source[i])) i++;
    if (source[i] === '"' || source[i] === "'") {
      const quote = source[i++];
      let value = '';
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < source.length) value += source[++i];
        else value += source[i];
        i++;
      }
      i++;
      attrs[name] = value;
      continue;
    }
    if (source[i] === '{') {
      const start = i;
      let depth = 0;
      let quote = '';
      for (; i < source.length; i++) {
        const ch = source[i];
        if (quote) {
          if (ch === '\\') i++;
          else if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) { i++; break; }
        }
      }
      const inner = source.slice(start + 1, i - 1).trim();
      if (/^-?\d+(?:\.\d+)?$/.test(inner)) attrs[name] = inner;
      else if (inner === 'true' || inner === 'false') attrs[name] = inner === 'true';
      else if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
        attrs[name] = inner[0] === '"' ? (() => { try { return JSON.parse(inner); } catch { return ''; } })() : inner.slice(1, -1);
      } else attrs[name] = { expression: inner };
      continue;
    }
    const start = i;
    while (i < source.length && !/\s/.test(source[i])) i++;
    attrs[name] = source.slice(start, i);
  }
  return attrs;
}

function isMarkdownTableLineAt(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return text.slice(lineStart, index).trimStart().startsWith('|');
}

function findSvelteBlockEnd(text, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseSvelteBlock(raw) {
  const content = raw.slice(1, -1).trim();
  if (content.startsWith('#each')) {
    const rest = content.slice(5).trim();
    const match = /^([\s\S]+?)\s+as\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*$/.exec(rest);
    if (!match) return null;
    return { kind: 'each', expr: match[1].trim(), item: match[2], index: match[3] || null };
  }
  if (content.startsWith('#if')) return { kind: 'if', expr: content.slice(3).trim() };
  if (content.startsWith(':else if')) return { kind: 'elseIf', expr: content.slice(8).trim() };
  if (content === ':else') return { kind: 'else' };
  if (content === '/each') return { kind: 'close', name: 'each' };
  if (content === '/if') return { kind: 'close', name: 'if' };
  if (content.startsWith('@body')) return { kind: 'body', source: content.slice(5).trim() };
  if (content.startsWith('@html')) return { kind: 'html', expr: content.slice(5).trim() };
  return null;
}

function tokenizeChatGpt(text) {
  const tokens = [];
  let i = 0;
  let textStart = 0;
  let hasComponent = false;
  const flushText = end => {
    if (end > textStart) tokens.push({ type: 'text', text: text.slice(textStart, end) });
  };
  while (i < text.length) {
    if (text.startsWith('```', i)) {
      const end = text.indexOf('```', i + 3);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i) { i = end + 1; continue; }
    }
    if (text[i] === '<') {
      const match = /^<\/?([A-Za-z][A-Za-z0-9:_-]*)/.exec(text.slice(i));
      if (match && CHATGPT_ALL_TAGS.has(match[1])) {
        if (isMarkdownTableLineAt(text, i)) {
          hasComponent = true;
          i++;
          continue;
        }
        const closing = text[i + 1] === '/';
        const end = findChatGptTagEnd(text, i);
        if (end > i) {
          flushText(i);
          const raw = text.slice(i, end + 1);
          const selfClosing = /\/\s*>$/.test(raw);
          const attrStart = match[0].length;
          const attrEnd = raw.length - (selfClosing ? 2 : 1);
          const attrs = closing ? {} : parseChatGptAttrs(raw.slice(attrStart, Math.max(attrStart, attrEnd)));
          tokens.push({ type: 'tag', name: match[1], closing, selfClosing, attrs });
          hasComponent = true;
          i = end + 1;
          textStart = i;
          continue;
        }
      }
    }
    if (text[i] === '{') {
      const end = findSvelteBlockEnd(text, i);
      if (end > i) {
        const block = parseSvelteBlock(text.slice(i, end + 1));
        if (block) {
          flushText(i);
          tokens.push({ type: 'block', ...block });
          hasComponent = true;
          i = end + 1;
          textStart = i;
          continue;
        }
      }
    }
    i++;
  }
  flushText(text.length);
  return { tokens, hasComponent };
}

function buildChatGptTree(tokens) {
  const root = { type: 'root', name: 'root', attrs: {}, children: [] };
  const stack = [{ kind: 'root', children: root.children }];
  const current = () => stack[stack.length - 1];
  for (const token of tokens) {
    if (token.type === 'text') {
      current().children.push({ type: 'text', text: token.text });
      continue;
    }
    if (token.type === 'block') {
      if (token.kind === 'each') {
        const node = { type: 'each', expr: token.expr, item: token.item, index: token.index, children: [] };
        current().children.push(node);
        stack.push({ kind: 'each', children: node.children });
      } else if (token.kind === 'if') {
        const node = { type: 'if', branches: [{ expr: token.expr, children: [] }] };
        current().children.push(node);
        stack.push({ kind: 'if', node, children: node.branches[0].children });
      } else if (token.kind === 'elseIf' || token.kind === 'else') {
        const frame = [...stack].reverse().find(item => item.kind === 'if');
        if (frame) {
          const branch = { expr: token.kind === 'elseIf' ? token.expr : null, children: [] };
          frame.node.branches.push(branch);
          frame.children = branch.children;
        }
      } else if (token.kind === 'close') {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].kind === token.name) { stack.length = i; break; }
        }
      } else if (token.kind === 'body') {
        current().children.push({ type: 'body', source: token.source });
      }
      continue;
    }
    if (token.closing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].kind === 'tag' && stack[i].name === token.name) { stack.length = i; break; }
      }
      continue;
    }
    const node = { type: 'element', name: token.name, attrs: token.attrs, children: [] };
    current().children.push(node);
    if (!token.selfClosing) stack.push({ kind: 'tag', name: token.name, children: node.children });
  }
  return root;
}

function chatGptPlainText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  return (node.children || []).map(chatGptPlainText).join('');
}

function chatGptWritingTitle(node) {
  const attr = chatGptAttrText(node, 'title').trim();
  if (attr) return attr.slice(0, 120);
  const plain = chatGptPlainText(node);
  const heading = /^#{1,6}\s+(.+)$/m.exec(plain);
  if (heading) return heading[1].trim().slice(0, 120);
  const firstLine = plain.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  return firstLine.replace(/[#*_`>~-]+/g, '').trim().slice(0, 120) || '写作内容';
}

function chatGptGapClass(node) {
  const gap = chatGptAttrNumber(node, 'gap', 0, 6);
  return gap === null ? '' : ` cg-gap-${gap}`;
}

function chatGptChildren(node, context) {
  return (node.children || []).map(child => renderChatGptNode(child, context)).join('');
}

function stringifyInterpolated(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return ''; }
}

function substituteInterpolations(text, scope) {
  const source = String(text || '');
  let out = '';
  let i = 0;
  let inFence = false;
  while (i < source.length) {
    if (i === 0 || source[i - 1] === '\n') {
      const lineEnd = source.indexOf('\n', i);
      const line = source.slice(i, lineEnd < 0 ? source.length : lineEnd);
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        out += line;
        i = lineEnd < 0 ? source.length : lineEnd;
        continue;
      }
    }
    if (inFence) { out += source[i++]; continue; }
    if (source[i] === '`') {
      const end = source.indexOf('`', i + 1);
      if (end > i) { out += source.slice(i, end + 1); i = end + 1; continue; }
    }
    if (source[i] === '{') {
      const end = findSvelteBlockEnd(source, i);
      if (end > i) {
        const content = source.slice(i + 1, end).trim();
        if (content && !/^[#/:@]/.test(content)) {
          const value = evaluateExpression(content, scope);
          if (value !== undefined) {
            out += stringifyInterpolated(value);
            i = end + 1;
            continue;
          }
        }
      }
    }
    out += source[i++];
  }
  return out;
}

function inlineTextClasses(attrs) {
  const classes = ['cg-text'];
  const color = String(attrs.color || '');
  if (color === 'secondary') classes.push('cg-muted');
  if (color === 'success') classes.push('cg-success');
  if (color === 'warning') classes.push('cg-warning');
  if (color === 'danger') classes.push('cg-danger');
  if (attrs.size === 'sm') classes.push('cg-small');
  return classes.join(' ');
}

function iconGlyph(name) {
  return ({
    'arrow-right': '→', 'arrow-down': '↓', 'arrow-up': '↑', 'arrow-left': '←',
    folder: '▸', lock: '🔒', square: '■', check: '✓',
  })[name] || '';
}

function protectInlineTableComponents(text) {
  return String(text || '').split('\n').map(line => {
    if (!line.trimStart().startsWith('|')) return line;
    let out = line.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/g, (_, attrSource, body) => {
      const attrs = parseChatGptAttrs(attrSource);
      return `\uE000cgtext:${inlineTextClasses(attrs)}\uE001${body}\uE000/cgtext\uE001`;
    });
    out = out.replace(/<badge\b[^>]*>([\s\S]*?)<\/badge>/g, '\uE000cgbadge\uE001$1\uE000/cgbadge\uE001');
    out = out.replace(/<caption\b[^>]*>([\s\S]*?)<\/caption>/g, '\uE000cgcaption\uE001$1\uE000/cgcaption\uE001');
    out = out.replace(/<label\b[^>]*>([\s\S]*?)<\/label>/g, '\uE000cglabel\uE001$1\uE000/cglabel\uE001');
    out = out.replace(/<icon\b([^>]*)\/?\s*>/g, (_, attrSource) => {
      const attrs = parseChatGptAttrs(attrSource);
      return `\uE000cgicon:${escapeHtml(iconGlyph(String(attrs.name || '')))}\uE001`;
    });
    return out;
  }).join('\n');
}

function restoreInlineTableComponents(html) {
  return String(html || '')
    .replace(/\uE000cgtext:([a-z0-9 -]*)\uE001/g, '<span class="$1">')
    .replaceAll('\uE000/cgtext\uE001', '</span>')
    .replaceAll('\uE000cgbadge\uE001', '<span class="cg-badge">')
    .replaceAll('\uE000/cgbadge\uE001', '</span>')
    .replaceAll('\uE000cgcaption\uE001', '<span class="cg-caption">')
    .replaceAll('\uE000/cgcaption\uE001', '</span>')
    .replaceAll('\uE000cglabel\uE001', '<span class="cg-label">')
    .replaceAll('\uE000/cglabel\uE001', '</span>')
    .replace(/\uE000cgicon:([^\uE001]*)\uE001/g, '<span class="cg-icon" aria-hidden="true">$1</span>');
}

const SVG_ATTRS = new Set([
  'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r',
  'rx', 'ry', 'd', 'points', 'fill', 'fillOpacity', 'fillRule', 'fill-rule', 'stroke',
  'strokeWidth', 'strokeOpacity', 'strokeDasharray', 'strokeLinecap', 'strokeLinejoin',
  'opacity', 'transform', 'fontSize', 'fontWeight', 'fontFamily', 'textAnchor',
  'dominantBaseline', 'clipRule', 'clip-rule', 'markerEnd', 'markerStart', 'id',
  'defs', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'preserveAspectRatio',
]);

function svgAttrName(name) {
  if (name === 'viewBox' || name === 'preserveAspectRatio') return name;
  return name.replace(/[A-Z]/g, ch => '-' + ch.toLowerCase());
}

function renderSvgNode(node, context) {
  const attrs = resolveChatGptAttrs(node.attrs, context.scope);
  const parts = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (!SVG_ATTRS.has(key) || /^on/i.test(key)) continue;
    if (value === false || value === null || value === undefined || typeof value === 'object') continue;
    const name = svgAttrName(key);
    if (value === true) { parts.push(name); continue; }
    parts.push(`${name}="${escapeHtml(String(value))}"`);
  }
  const suffix = parts.length ? ' ' + parts.join(' ') : '';
  if (node.name === 'text') {
    const inner = substituteInterpolations(chatGptPlainText(node), context.scope);
    return `<text${suffix}>${escapeHtml(inner)}</text>`;
  }
  const inner = (node.children || []).map(child => {
    if (child.type === 'text') return escapeHtml(substituteInterpolations(child.text || '', context.scope));
    return renderChatGptNode(child, { ...context, svg: true });
  }).join('');
  return `<${node.name}${suffix}>${inner}</${node.name}>`;
}

function renderChatGptNode(node, context) {
  if (node.type === 'root') return chatGptChildren(node, context);
  if (node.type === 'text') {
    const rawText = substituteInterpolations(node.text || '', context.scope);
    if (context.svg) return escapeHtml(rawText);
    const text = context.inline ? rawText.replace(/\s*\n\s*/g, ' ') : dedentBlockText(rawText);
    if (!text.trim()) return context.inline ? text : '';
    const safeText = protectInlineTableComponents(text);
    const rendered = context.inline
      ? markdown.renderInline(safeText, { workspace: context.workspace })
      : markdown.render(safeText, { workspace: context.workspace });
    return restoreInlineTableComponents(rendered);
  }
  if (node.type === 'body') {
    evaluateStatements(node.source, context.scope);
    return '';
  }
  if (node.type === 'each') {
    const value = evaluateExpression(node.expr, context.scope);
    const items = Array.isArray(value) ? value
      : (value && typeof value === 'object' && Number.isFinite(Number(value.length)) ? Array.from(value) : []);
    return items.map((item, index) => {
      const childScope = createScope(context.scope);
      childScope[node.item] = item;
      if (node.index) childScope[node.index] = index;
      return chatGptChildren(node, { ...context, scope: childScope });
    }).join('');
  }
  if (node.type === 'if') {
    for (const branch of node.branches) {
      if (branch.expr === null || evaluateExpression(branch.expr, context.scope)) {
        return chatGptChildren({ children: branch.children }, context);
      }
    }
    return '';
  }
  const { name } = node;
  const attrs = resolveChatGptAttrs(node.attrs, context.scope);
  const resolved = { ...node, attrs };
  const childInline = { ...context, inline: true };
  const childBlock = { ...context, inline: false };
  if (context.svg && (CHATGPT_SVG_TAGS.has(name) || name === 'text')) return renderSvgNode(node, context);
  if (name === 'svg') return `<div class="cg-svg">${renderSvgNode(node, context)}</div>`;
  if (name === 'MemoryCite' || name === 'Cite') return '';
  if (name === 'icon') {
    const glyph = iconGlyph(String(attrs.name || ''));
    return glyph ? `<span class="cg-icon" aria-hidden="true">${escapeHtml(glyph)}</span>` : '';
  }
  if (name === 'WritingBlock') {
    const variant = chatGptAttrText(resolved, 'variant');
    const body = chatGptChildren(resolved, childBlock);
    if (variant === 'chat_message') return `<div class="cg-writing-inline">${body}</div>`;
    const title = chatGptWritingTitle(resolved);
    return `<div class="cg-writing-artifact"><button type="button" class="cg-writing-card" data-cg-artifact-open aria-label="打开附件：${escapeHtml(title)}"><span class="cg-writing-icon" aria-hidden="true">▤</span><span class="cg-writing-copy"><span class="cg-writing-title">${escapeHtml(title)}</span><span class="cg-writing-hint">ChatGPT 附件</span></span><span class="cg-writing-open" aria-hidden="true">打开 ›</span></button><template class="cg-writing-template"><div class="cg-writing-body">${body}</div></template></div>`;
  }
  if (name === 'Entity') {
    const value = chatGptAttrText(resolved, 'value');
    return escapeHtml(value || chatGptPlainText(resolved));
  }
  if (name === 'Link') {
    const href = chatGptAttrText(resolved, 'url') || chatGptAttrText(resolved, 'href');
    const label = chatGptChildren(resolved, childInline) || escapeHtml(href);
    if (/^https?:\/\//i.test(href)) return `<a class="cg-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    return label;
  }
  if (name === 'box' || name === 'card' || name === 'grid' || name === 'grid-item' || name === 'row') {
    const classes = [`cg-${name}`];
    if (chatGptAttrBool(resolved, 'border')) classes.push('cg-bordered');
    if (chatGptAttrText(resolved, 'background')) classes.push('cg-surface');
    if (chatGptAttrText(resolved, 'align') === 'center') classes.push('cg-align-center');
    if (name === 'grid') {
      const columns = chatGptAttrNumber(resolved, 'columns', 1, 4);
      if (columns) classes.push(`cg-cols-${columns}`);
    }
    if (name === 'box' || name === 'row' || name === 'card') classes.push(...chatGptGapClass(resolved).trim().split(/\s+/).filter(Boolean));
    if (name === 'box') {
      const padding = chatGptAttrNumber(resolved, 'padding', 0, 6);
      if (padding !== null) classes.push(`cg-pad-${padding}`);
      const radius = chatGptAttrText(resolved, 'radius');
      if (['lg', 'xl', 'full'].includes(radius)) classes.push(`cg-radius-${radius}`);
    }
    return `<div class="${classes.join(' ')}">${chatGptChildren(resolved, name === 'row' ? childInline : childBlock)}</div>`;
  }
  if (name === 'title') {
    const size = chatGptAttrText(resolved, 'size');
    return `<div class="cg-title${size ? ` cg-title-${escapeHtml(size.replace(/[^a-z0-9-]/gi, '').slice(0, 12))}` : ''}">${chatGptChildren(resolved, childInline)}</div>`;
  }
  if (name === 'caption') return `<div class="cg-caption">${chatGptChildren(resolved, childInline)}</div>`;
  if (name === 'label') return `<span class="cg-label">${chatGptChildren(resolved, childInline)}</span>`;
  if (name === 'text') {
    const classes = ['cg-text'];
    if (chatGptAttrText(resolved, 'color') === 'secondary') classes.push('cg-muted');
    if (chatGptAttrText(resolved, 'color') === 'success') classes.push('cg-success');
    if (chatGptAttrText(resolved, 'color') === 'warning') classes.push('cg-warning');
    if (chatGptAttrText(resolved, 'color') === 'danger') classes.push('cg-danger');
    if (chatGptAttrText(resolved, 'size') === 'sm') classes.push('cg-small');
    return `<span class="${classes.join(' ')}">${chatGptChildren(resolved, childInline)}</span>`;
  }
  if (name === 'list') {
    const tag = chatGptAttrText(resolved, 'marker') === 'number' ? 'ol' : 'ul';
    return `<${tag} class="cg-list">${chatGptChildren(resolved, childBlock)}</${tag}>`;
  }
  if (name === 'list-item') return `<li class="cg-list-item">${chatGptChildren(resolved, childInline)}</li>`;
  if (name === 'badge') return `<span class="cg-badge">${chatGptChildren(resolved, childInline)}</span>`;
  if (name === 'divider') return '<hr class="cg-divider">';
  if (name === 'spacer') return '<div class="cg-spacer" aria-hidden="true"></div>';
  if (name === 'radio-group') return `<div class="cg-radio-group">${chatGptChildren(resolved, childBlock)}</div>`;
  if (name === 'radio') {
    const label = chatGptChildren(resolved, childInline) || escapeHtml(chatGptAttrText(resolved, 'value'));
    return `<div class="cg-radio"><span class="cg-radio-mark" aria-hidden="true">○</span><span class="cg-radio-label">${label}</span></div>`;
  }
  if (name === 'button') {
    const label = chatGptChildren(resolved, childInline) || escapeHtml(chatGptAttrText(resolved, 'label') || chatGptAttrText(resolved, 'value'));
    return label ? `<span class="cg-button">${label}</span>` : '';
  }
  if (name === 'slider') {
    const min = Number(attrs.min ?? 0);
    const max = Number(attrs.max ?? 100);
    const step = Number(attrs.step ?? 1);
    const value = Number(attrs.value ?? min);
    const safe = [min, max, step, value].every(Number.isFinite);
    if (!safe || max <= min) return '';
    return `<div class="cg-slider"><input type="range" min="${min}" max="${max}" step="${step}" value="${Math.min(max, Math.max(min, value))}" disabled aria-label="滑块"></div>`;
  }
  if (name === 'input' || name === 'checkbox') {
    const label = chatGptChildren(resolved, childInline) || escapeHtml(chatGptAttrText(resolved, 'label') || chatGptAttrText(resolved, 'value'));
    return label ? `<span class="cg-control">${label}</span>` : '';
  }
  if (name === 'Chart') return '<div class="cg-chart-placeholder">图表</div>';
  if (name === 'AsyncImage' || name === 'AsyncImageGroup') return '<span class="cg-image-placeholder">图片</span>';
  return chatGptChildren(resolved, context);
}

export function renderReply(text, workspace) {
  const source = String(text ?? '');
  const parsed = tokenizeChatGpt(source);
  if (!parsed.hasComponent) return markdown.render(source, { workspace });
  const tree = buildChatGptTree(parsed.tokens);
  return renderChatGptNode(tree, { inline: false, workspace, scope: createScope(null) });
}

let highlightModulePromise = null;
let highlightStylesPromise = null;

function loadHighlightStyles() {
  if (highlightStylesPromise) return highlightStylesPromise;
  if (typeof document === 'undefined' || document.getElementById('diff2html-stylesheet')) {
    highlightStylesPromise = Promise.resolve();
    return highlightStylesPromise;
  }
  highlightStylesPromise = new Promise(resolve => {
    const link = document.createElement('link');
    link.id = 'diff2html-stylesheet';
    link.rel = 'stylesheet';
    link.href = '/diff2html.min.css?v=diff-hl-20261225-1';
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener('error', () => resolve(), { once: true });
    document.head.append(link);
  });
  return highlightStylesPromise;
}

export function loadDiffRenderer() {
  return loadHighlightStyles().then(() => import('/diff.bundle.js?v=diff-hl-20261225-1'));
}

export function highlightElementInPlace(codeElement) {
  if (!codeElement || codeElement.dataset.highlighted === 'true') return Promise.resolve(false);
  const lang = codeElement.dataset.lang || '';
  if (!lang) return Promise.resolve(false);
  const rawText = codeElement.textContent || '';
  if (rawText.length > 100_000) return Promise.resolve(false);
  if (!highlightModulePromise) {
    highlightModulePromise = import('/highlight.bundle.js?v=diff-hl-20261225-1').catch(() => null);
  }
  return highlightModulePromise.then(mod => {
    if (!mod || codeElement.dataset.highlighted === 'true' || codeElement.textContent !== rawText) return false;
    const html = mod.highlightCode(rawText, lang);
    if (!html) return false;
    codeElement.innerHTML = html;
    codeElement.dataset.highlighted = 'true';
    return true;
  });
}

export function enhanceCodeBlocks(root) {
  if (typeof document === 'undefined' || !root?.querySelectorAll) return;
  const blocks = [...root.querySelectorAll('pre > code[data-lang]:not([data-highlighted])')].slice(0, 30);
  if (!blocks.length) return;
  Promise.all(blocks.map(block => highlightElementInPlace(block))).catch(() => {});
}

export function highlightCodeText(text, filename = '') {
  const value = String(text ?? '');
  if (value.length > 100_000) return Promise.resolve(null);
  const ext = (String(filename).split('.').pop() || '').toLowerCase();
  if (!ext || ext === String(filename).toLowerCase()) return Promise.resolve(null);
  if (!highlightModulePromise) {
    highlightModulePromise = import('/highlight.bundle.js?v=diff-hl-20261225-1').catch(() => null);
  }
  return highlightModulePromise.then(mod => mod?.highlightCode(value, ext) || null).catch(() => null);
}
