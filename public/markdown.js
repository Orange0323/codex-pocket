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

export function renderReply(text, workspace) {
  return markdown.render(String(text ?? ''), { workspace });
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
