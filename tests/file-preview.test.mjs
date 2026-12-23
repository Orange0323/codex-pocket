import test from 'node:test';
import assert from 'node:assert/strict';
import { previewKind, isPreviewableText, PREVIEW_TEXT_LIMIT } from '../lib/file-preview.mjs';
import { previewLinkHref, workspaceFilePath } from '../public/file-preview.js';

test('preview kinds are based on known extensions and matching bytes', () => {
  assert.equal(previewKind('notes.md', Buffer.from('# 标题')), 'text');
  assert.equal(previewKind('page.html', Buffer.from('<html>')), 'text');
  assert.equal(previewKind('vector.svg', Buffer.from('<svg>')), 'text');
  assert.equal(previewKind('photo.png', Buffer.from('89504e470d0a1a0a', 'hex')), 'image/png');
  assert.equal(previewKind('photo.jpg', Buffer.from('ffd8ffe000104a46', 'hex')), 'image/jpeg');
  assert.equal(previewKind('animation.webp', Buffer.from('RIFF1234WEBPVP8')), 'image/webp');
  assert.equal(previewKind('paper.pdf', Buffer.from('%PDF-1.7')), 'application/pdf');
  assert.equal(previewKind('renamed.svg', Buffer.from('89504e470d0a1a0a', 'hex')), 'text');
  assert.equal(previewKind('fake.png', Buffer.from('<script>')), 'unsupported');
  assert.equal(previewKind('fake.webp', Buffer.from('RIFF1234AVI ')), 'unsupported');
  assert.equal(previewKind('document.docx', Buffer.from('PK')), 'unsupported');
});

test('text preview rejects binary-like content but accepts source control characters', () => {
  assert.equal(isPreviewableText(Buffer.from('const x = 1;\n\t// 中文')), true);
  assert.equal(isPreviewableText(Buffer.from('line\n'.repeat(100))), true);
  assert.equal(isPreviewableText(Buffer.from([1, 2, 3])), false);
  assert.equal(isPreviewableText(Buffer.alloc(100, 0)), false);
});

test('text preview limit stays small enough for mobile browsers', () => {
  assert.equal(PREVIEW_TEXT_LIMIT, 512 * 1024);
});

test('markdown preview links resolve inside the workspace and escape attempts are rejected', () => {
  const root = 'D:/Brain';
  assert.equal(previewLinkHref('requirements.md', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), '00_tools/006_codex-pocket/docs/requirements.md');
  assert.equal(previewLinkHref('requirements.md:6', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), '00_tools/006_codex-pocket/docs/requirements.md');
  assert.equal(previewLinkHref('../README.md', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), '00_tools/006_codex-pocket/README.md');
  assert.equal(previewLinkHref('..\\README.md:6:12', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), '00_tools/006_codex-pocket/README.md');
  assert.equal(previewLinkHref('D:\\Brain\\00_tools\\007_remote-chromium\\TODO.md:6', 'docs/a.md', root), '00_tools/007_remote-chromium/TODO.md');
  assert.equal(previewLinkHref('d:/brain/00_tools/007_remote-chromium/TODO.md:6:12', 'docs/a.md', root), '00_tools/007_remote-chromium/TODO.md');
  assert.equal(previewLinkHref('../../../../outside.md', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), null);
  assert.equal(previewLinkHref('%2e%2e/%2e%2e/%2e%2e/%2e%2e/outside.md', '00_tools/006_codex-pocket/docs/preview-link-sample.md', root), null);
  assert.equal(previewLinkHref('D:/Brain/../Windows/win.ini', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('D:/Brain2/secret.md', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('/etc/passwd', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('https://example.com', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('C:/Windows/win.ini', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('requirements.md:secret', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('requirements.md\0', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('D:/Brain', 'docs/a.md', root), null);
  assert.equal(previewLinkHref('requirements.md#section', 'docs/a.md', root), 'docs/requirements.md');
});

test('inline code workspace paths require an absolute in-workspace path and ignore line suffixes', () => {
  const root = 'D:\\Brain';
  assert.equal(workspaceFilePath('xhigh', root), null);
  assert.equal(workspaceFilePath('TODO.md:6', root), null);
  assert.equal(workspaceFilePath('D:\\Brain\\00_tools\\007_remote-chromium\\TODO.md:6', root), '00_tools/007_remote-chromium/TODO.md');
  assert.equal(workspaceFilePath('d:/brain/00_tools/007_remote-chromium/TODO.md:6:12', root), '00_tools/007_remote-chromium/TODO.md');
  assert.equal(workspaceFilePath('D:\\Brain2\\TODO.md:6', root), null);
});
