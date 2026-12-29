export { latestQuestions, readReply, replyText } from './questions.js';
import MarkdownIt from 'markdown-it';
import cjkFriendly from 'markdown-it-cjk-friendly';
import { previewLinkHref, workspaceFilePath, workspaceLinkHref } from './file-preview.js';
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
  return value === true || (typeof value === 'string' && !/^(?:false|0|off)$/i.test(value));
}

function chatGptAttrNumber(node, name, min, max) {
  const raw = chatGptAttrText(node, name).trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.round(value)));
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
      } else attrs[name] = { expression: true };
      continue;
    }
    const start = i;
    while (i < source.length && !/\s/.test(source[i])) i++;
    attrs[name] = source.slice(start, i);
  }
  return attrs;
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
    i++;
  }
  flushText(text.length);
  return { tokens, hasComponent };
}

function buildChatGptTree(tokens) {
  const root = { name: 'root', attrs: {}, children: [] };
  const stack = [root];
  for (const token of tokens) {
    if (token.type === 'text') {
      stack[stack.length - 1].children.push({ type: 'text', text: token.text });
      continue;
    }
    if (token.closing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].name === token.name) { stack.length = i; break; }
      }
      continue;
    }
    const node = { type: 'element', name: token.name, attrs: token.attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!token.selfClosing) stack.push(node);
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

function renderChatGptNode(node, context) {
  if (node.type === 'text') {
    const rawText = node.text || '';
    const text = context.inline ? rawText : dedentBlockText(rawText);
    if (!text.trim()) return context.inline ? text : '';
    return context.inline
      ? markdown.renderInline(text, { workspace: context.workspace })
      : markdown.render(text, { workspace: context.workspace });
  }
  const { name, attrs } = node;
  const childInline = { ...context, inline: true };
  const childBlock = { ...context, inline: false };
  if (name === 'MemoryCite' || name === 'Cite' || name === 'icon' || CHATGPT_SVG_TAGS.has(name)) return '';
  if (name === 'WritingBlock') {
    const variant = chatGptAttrText(node, 'variant');
    const body = chatGptChildren(node, childBlock);
    if (variant === 'chat_message') return `<div class="cg-writing-inline">${body}</div>`;
    const title = chatGptWritingTitle(node);
    return `<div class="cg-writing-artifact"><button type="button" class="cg-writing-card" data-cg-artifact-open aria-label="打开附件：${escapeHtml(title)}"><span class="cg-writing-icon" aria-hidden="true">▤</span><span class="cg-writing-copy"><span class="cg-writing-title">${escapeHtml(title)}</span><span class="cg-writing-hint">ChatGPT 附件</span></span><span class="cg-writing-open" aria-hidden="true">打开 ›</span></button><template class="cg-writing-template"><div class="cg-writing-body">${body}</div></template></div>`;
  }
  if (name === 'Entity') {
    const value = chatGptAttrText(node, 'value');
    return escapeHtml(value || chatGptPlainText(node));
  }
  if (name === 'Link') {
    const href = chatGptAttrText(node, 'url') || chatGptAttrText(node, 'href');
    const label = chatGptChildren(node, childInline) || escapeHtml(href);
    if (/^https?:\/\//i.test(href)) return `<a class="cg-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    return label;
  }
  if (name === 'box' || name === 'card' || name === 'grid' || name === 'grid-item' || name === 'row') {
    const classes = [`cg-${name}`];
    if (chatGptAttrBool(node, 'border')) classes.push('cg-bordered');
    if (chatGptAttrText(node, 'background')) classes.push('cg-surface');
    if (chatGptAttrText(node, 'align') === 'center') classes.push('cg-align-center');
    if (name === 'grid') {
      const columns = chatGptAttrNumber(node, 'columns', 1, 4);
      if (columns) classes.push(`cg-cols-${columns}`);
    }
    if (name === 'box' || name === 'row' || name === 'card') classes.push(...chatGptGapClass(node).trim().split(/\s+/).filter(Boolean));
    if (name === 'box') {
      const padding = chatGptAttrNumber(node, 'padding', 0, 6);
      if (padding !== null) classes.push(`cg-pad-${padding}`);
      const radius = chatGptAttrText(node, 'radius');
      if (['lg', 'xl', 'full'].includes(radius)) classes.push(`cg-radius-${radius}`);
    }
    return `<div class="${classes.join(' ')}">${chatGptChildren(node, name === 'row' ? childInline : childBlock)}</div>`;
  }
  if (name === 'title') {
    const size = chatGptAttrText(node, 'size');
    return `<div class="cg-title${size ? ` cg-title-${escapeHtml(size.replace(/[^a-z0-9-]/gi, '').slice(0, 12))}` : ''}">${chatGptChildren(node, childInline)}</div>`;
  }
  if (name === 'caption') return `<div class="cg-caption">${chatGptChildren(node, childInline)}</div>`;
  if (name === 'label') return `<span class="cg-label">${chatGptChildren(node, childInline)}</span>`;
  if (name === 'text') {
    const classes = ['cg-text'];
    if (chatGptAttrText(node, 'color') === 'secondary') classes.push('cg-muted');
    if (chatGptAttrText(node, 'size') === 'sm') classes.push('cg-small');
    return `<span class="${classes.join(' ')}">${chatGptChildren(node, childInline)}</span>`;
  }
  if (name === 'list') {
    const tag = chatGptAttrText(node, 'marker') === 'number' ? 'ol' : 'ul';
    return `<${tag} class="cg-list">${chatGptChildren(node, childBlock)}</${tag}>`;
  }
  if (name === 'list-item') return `<li class="cg-list-item">${chatGptChildren(node, childInline)}</li>`;
  if (name === 'badge') return `<span class="cg-badge">${chatGptChildren(node, childInline)}</span>`;
  if (name === 'divider') return '<hr class="cg-divider">';
  if (name === 'spacer') return '<div class="cg-spacer" aria-hidden="true"></div>';
  if (name === 'radio-group') return `<div class="cg-radio-group">${chatGptChildren(node, childBlock)}</div>`;
  if (name === 'radio') {
    const label = chatGptChildren(node, childInline) || escapeHtml(chatGptAttrText(node, 'value'));
    return `<div class="cg-radio"><span class="cg-radio-mark" aria-hidden="true">○</span><span class="cg-radio-label">${label}</span></div>`;
  }
  if (name === 'button') {
    const label = chatGptChildren(node, childInline) || escapeHtml(chatGptAttrText(node, 'label') || chatGptAttrText(node, 'value'));
    return label ? `<span class="cg-button">${label}</span>` : '';
  }
  if (name === 'input' || name === 'slider' || name === 'checkbox') {
    const label = chatGptChildren(node, childInline) || escapeHtml(chatGptAttrText(node, 'label') || chatGptAttrText(node, 'value'));
    return label ? `<span class="cg-control">${label}</span>` : '';
  }
  if (name === 'Chart') return '<div class="cg-chart-placeholder">图表</div>';
  if (name === 'AsyncImage' || name === 'AsyncImageGroup') return '<span class="cg-image-placeholder">图片</span>';
  return chatGptChildren(node, context);
}

export function renderReply(text, workspace) {
  const source = String(text ?? '');
  const parsed = tokenizeChatGpt(source);
  if (!parsed.hasComponent) return markdown.render(source, { workspace });
  const tree = buildChatGptTree(parsed.tokens);
  return renderChatGptNode(tree, { inline: false, workspace });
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
