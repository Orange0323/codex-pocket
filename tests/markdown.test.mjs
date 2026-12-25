import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReply } from '../public/markdown.bundle.js';

test('Chinese emphasis, inline code, lists and tables render in the browser bundle', () => {
  const html = renderReply('已配置**「自动优选」**功能。\n\n- **低延迟**\n- 使用 `xhigh`\n\n| 甲 | 乙 |\n| --- | ---: |\n| 1 | 2 |');
  assert.match(html, /已配置<strong>「自动优选」<\/strong>功能/);
  assert.match(html, /<ul>\s*<li><strong>低延迟<\/strong><\/li>\s*<li>使用 <code>xhigh<\/code><\/li>/);
  assert.match(html, /<table>[\s\S]*<th class="markdown-align-right">乙<\/th>/);
  assert.doesNotMatch(html, /style=/);
});

test('reply formatting keeps code, downloads and links safe under the workbench CSP', () => {
  const workspace = { id: 'test', path: 'D:\\Example project' };
  const html = renderReply([
    '[图片](<D:/Example project/示例.png:6>)',
    '[外链](https://example.com/)',
    '[其他目录](C:/Users/example.txt)',
    '![外部图片](https://example.com/pixel.png)',
    '[危险链接](javascript:alert%281%29)',
    '<img src=x onerror=alert(1)>',
    '```html\n<script>alert(1)</script>\n```',
  ].join('\n\n'), workspace);
  assert.match(html, /<a href="#" data-preview-path="示例\.png">图片<\/a>/);
  assert.match(html, /href="https:\/\/example\.com\/" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /download=""/);
  assert.doesNotMatch(html, /<img\b|<script\b|href="(?:javascript:|C:\/)/i);
  assert.match(html, /class="copy-button">复制<\/button>/);
  assert.match(html, /<pre><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('workspace paths in inline code become preview links while ordinary code stays code', () => {
  const workspace = { id: 'test', path: 'D:\\Example project' };
  const html = renderReply('查看 `D:\\Example project\\docs\\guide.md:6` 和 `xhigh`', workspace);
  assert.match(html, /<a href="#" data-preview-path="docs\/guide\.md">D:\\Example project\\docs\\guide\.md:6<\/a>/);
  assert.match(html, /<code>xhigh<\/code>/);
  assert.equal((html.match(/data-preview-path=/g) || []).length, 1);
});

test('explicit Markdown links open Windows and relative workspace paths as inline previews', () => {
  const workspace = { id: 'test', path: 'D:\\Brain' };
  const html = renderReply([
    '[反斜杠](D:\\Brain\\00_tools\\007_remote-chromium\\TODO.md:6)',
    '[尖括号](<D:\\Brain\\00_tools\\007_remote-chromium\\TODO.md:6>)',
    '[正斜杠](d:/brain/00_tools/007_remote-chromium/TODO.md:6:12)',
    '[相对路径](00_tools\\007_remote-chromium\\TODO.md:6)',
    '[外链](https://example.com/file)',
    '[越界](D:\\Brain2\\secret.md)',
    '[文件流](D:\\Brain\\docs\\TODO.md:secret)',
  ].join('\n\n'), workspace);
  assert.equal((html.match(/data-preview-path="00_tools\/007_remote-chromium\/TODO\.md"/g) || []).length, 4);
  assert.equal((html.match(/href="#"/g) || []).length, 4);
  assert.doesNotMatch(html, /download=""/);
  assert.match(html, /<a href="https:\/\/example\.com\/file" target="_blank" rel="noopener noreferrer">外链<\/a>/);
  assert.doesNotMatch(html, /href="[^"]*(?:Brain2|TODO\.md:secret)/);

});
test('relative Markdown images and document links stay in the file preview', () => {
  const html = renderReply('[Notes](../README.md) ![Plot](assets/a%23b.png) ![External](https://example.org/image.png)', { previewPath: 'docs/index.md' });
  assert.match(html, /data-preview-path="README.md"/);
  assert.match(html, /data-preview-path="docs\/assets\/a#b.png"/);
  assert.doesNotMatch(html, /target="_blank"|<img|href="(?!#")/);
});
