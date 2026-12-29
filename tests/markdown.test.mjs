import test from 'node:test';
import assert from 'node:assert/strict';
import { renderReply } from '../public/markdown.bundle.js';
import { buildAggregatedDiffSections, buildFileDiffSections, changeToUnifiedDiff } from '../public/diff.js';
import { highlightCode } from '../public/highlight.js';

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
  assert.match(html, /<pre><code data-lang="html">&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /data-lang="[^"]*\s[^"]*"/);
});

test('code blocks carry sanitized language labels and highlight.js stays inside safe spans', async () => {
  const { renderReply: bundledRender } = await import('../public/markdown.js');
  assert.doesNotMatch(bundledRender('```js\nalert(1)\n```'), /<script\b/);
  const html = bundledRender('```js\nconst answer = 42; // note\n```');
  assert.match(html, /data-lang="js"/);
  const highlighted = highlightCode('const answer = 42; // note', 'js');
  assert.match(highlighted, /hljs-keyword/);
  assert.match(highlighted, /hljs-number/);
  assert.doesNotMatch(highlighted, /<script|style=|onerror=/i);
  const malicious = highlightCode('<img src=x onerror=alert(1)>', 'html');
  assert.ok(!malicious.includes('<img'), 'tags inside code must be escaped');
  assert.equal(highlightCode('x'.repeat(100_001), 'js'), null);
  assert.equal(highlightCode('plain', 'not-a-real-language'), null);
});

test('Codex fileChange payloads normalize into real unified diffs for add, update, delete and XSS content', () => {
  const root = 'D:\\Brain\\00_tools\\demo';
  const added = changeToUnifiedDiff({ path: `${root}\\src\\hello.js`, kind: { type: 'add' }, diff: 'const x = 1;\nconsole.log(x);\n' }, root);
  assert.match(added.patch, /^--- \/dev\/null\n\+\+\+ b\/src\/hello\.js/);
  assert.equal(added.path, 'src/hello.js');

  const updated = changeToUnifiedDiff({
    path: `${root}\\src\\hello.js`,
    kind: { type: 'update', move_path: null },
    diff: '@@ -1 +1 @@\n-const x = 1;\n+const x = 2; // <script>alert(1)</script>\n',
  }, root);
  const sections = buildFileDiffSections([
    { path: `${root}\\src\\hello.js`, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new <img src=x onerror=alert(1)>\n' },
    { path: `${root}\\src\\new.js`, kind: { type: 'add' }, diff: 'line1\nline2\n' },
    { path: `${root}\\old.txt`, kind: { type: 'delete' }, diff: 'gone\n' },
    { path: `${root}\\renamed-new.js`, kind: { type: 'update', move_path: `${root}\\renamed-old.js` }, diff: '@@ -1 +1 @@\n-a\n+b\n' },
  ], { root });
  assert.equal(sections.length, 4);
  assert.ok(sections.every(s => s.html.includes('d2h-wrapper')));
  assert.match(sections[0].html, /&lt;img src=x onerror=alert\(1\)&gt;|&lt;img/);
  assert.ok(!sections.some(s => /<img\b|<script\b|style="/i.test(s.html)), 'diff HTML must not contain raw tags or inline styles');
  assert.equal(sections[1].path, 'src/new.js');
  assert.equal(sections[2].kind, 'delete');
});

test('turn-level aggregated diff renders into per-file sections', () => {
  const diff = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1 +1 @@',
    '-let a = 1;',
    '+let a = 2;',
    'diff --git a/b.js b/b.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/b.js',
    '@@ -0,0 +1 @@',
    '+export default 1;',
    '',
  ].join('\n');
  const sections = buildAggregatedDiffSections(diff);
  assert.equal(sections.length, 2);
  assert.ok(sections.every(s => s.html.includes('d2h-diff-table')));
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

test('ChatGPT WritingBlock cards open as right-panel artifacts while MemoryCite markers are removed', () => {
  const html = renderReply([
    '前言',
    '',
    '<WritingBlock id="w1" variant="standard" title="写给陈龙 <script>alert(1)</script>">',
    '# 第一版',
    '',
    '**正文**',
    '</WritingBlock>',
    '<MemoryCite />',
  ].join('\n'));
  assert.match(html, /<div class="cg-writing-artifact"><button type="button" class="cg-writing-card" data-cg-artifact-open aria-label="打开附件：/);
  assert.match(html, /class="cg-writing-title">写给陈龙 &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/span>/);
  assert.match(html, /<template class="cg-writing-template"><div class="cg-writing-body"><h1>第一版<\/h1>[\s\S]*<strong>正文<\/strong>[\s\S]*<\/div><\/template>/);
  assert.doesNotMatch(html, /<\/?WritingBlock|MemoryCite|<script\b/i);

  const inline = renderReply('<WritingBlock variant="chat_message">直接显示</WritingBlock><MemoryCite />');
  assert.match(inline, /<div class="cg-writing-inline"><p>直接显示<\/p>\s*<\/div>/);
  assert.doesNotMatch(inline, /cg-writing-artifact|cg-writing-card|MemoryCite/);
});

test('ChatGPT rich components render a safe static DOM without executable attributes or URLs', () => {
  const html = renderReply([
    '<box border={true} background="surface" padding={2} gap={2} onClick="alert(1)" style="background:red">',
    '  <title size="lg;color:red" onClick={alert(2)}>安全 <script>alert(3)</script></title>',
    '  <row gap={2}><badge>标签</badge><label>字段</label></row>',
    '  <button label="点我" onClick={alert(4)}>点我</button>',
    '  <input value="只读" onClick={alert(5)} />',
    '  <Link url="javascript:alert(6)">危险链接</Link>',
    '  <Link url="https://example.com/?a=1&b=2">安全链接</Link>',
    '</box>',
  ].join('\n'));
  assert.match(html, /class="cg-box cg-bordered cg-surface cg-gap-2 cg-pad-2"/);
  assert.match(html, /class="cg-title cg-title-lgcolorred"/);
  assert.match(html, /class="cg-badge">标签<\/span>/);
  assert.match(html, /class="cg-label">字段<\/span>/);
  assert.match(html, /class="cg-button">点我<\/span>/);
  assert.match(html, /class="cg-control">只读<\/span>/);
  assert.match(html, /<a class="cg-link" href="https:\/\/example\.com\/\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">安全链接<\/a>/);
  assert.match(html, /危险链接/);
  assert.doesNotMatch(html, /<script\b|\bon\w+\s*=|style=|javascript:|href="[^"]*alert/i);
});

test('component-looking markup inside code stays literal and unsupported rich blocks degrade safely', () => {
  const code = renderReply('```html\n<WritingBlock title="x">正文</WritingBlock>\n<MemoryCite />\n```');
  assert.match(code, /<pre><code data-lang="html">&lt;WritingBlock title=&quot;x&quot;&gt;正文&lt;\/WritingBlock&gt;/);
  assert.doesNotMatch(code, /cg-writing-block|<MemoryCite/);

  const placeholders = renderReply([
    '<Entity value="陈龙" />',
    '<Chart />',
    '<AsyncImage url="https://example.com/private.png" />',
    '<AsyncImageGroup><AsyncImage /></AsyncImageGroup>',
    '<svg><path d="M0 0" /></svg>',
    '<MemoryCite />',
  ].join('\n'));
  assert.match(placeholders, /陈龙/);
  assert.match(placeholders, /图表/);
  assert.match(placeholders, /图片/);
  assert.match(placeholders, /<svg><path d="M0 0"><\/path><\/svg>/);
  assert.doesNotMatch(placeholders, /private\.png|MemoryCite|AsyncImage|\bon\w+\s*=|style=/);
});

test('ChatGPT table cells keep inline component text inside the table', () => {
  const html = renderReply([
    '| 编号 | 事项 | 意见 |',
    '| --- | --- | --- |',
    '| ① | Raw Token | <text color="warning">暂缓</text> |',
    '| ② | 18项预注册 | <text color="success">同意</text> |',
  ].join('\n'));
  assert.equal((html.match(/<tr>/g) || []).length, 3);
  assert.match(html, /<span class="cg-text cg-warning">暂缓<\/span>/);
  assert.match(html, /<span class="cg-text cg-success">同意<\/span>/);
  assert.doesNotMatch(html, /&lt;text|\{/);
});

test('ChatGPT each/if blocks and reactive state render static values', () => {
  const html = renderReply([
    '{@body const [samples,setSamples]=DIL.useState(4580)}',
    '<card gap={3}>',
    '  <title>资源估算</title>',
    '  {#each [{n:"甲",v:1},{n:"乙",v:2}] as d,i}',
    '    <box><caption>{i + 1}. {d.n}</caption><text>{d.v * 10}</text></box>',
    '  {/each}',
    '  {#if samples > 1000}<caption>大样本 {samples.toLocaleString()}</caption>{:else}<caption>小样本</caption>{/if}',
    '</card>',
  ].join('\n'));
  assert.doesNotMatch(html, /\{#each|\{@body|\{d\.|\{samples|\{i \+ 1\}/);
  assert.match(html, /1\. 甲/);
  assert.match(html, /2\. 乙/);
  assert.match(html, /10/);
  assert.match(html, /20/);
  assert.match(html, /大样本 4,580/);
});

test('ChatGPT dynamic SVG renders sanitized static markup', () => {
  const html = renderReply([
    '<svg viewBox="0 0 100 20" width="100%">',
    '  {#each [{x:4,c:"#6489bd"},{x:54,c:"#94a3b8"}] as d,i}',
    '    <rect x={d.x + i} y="2" width="20" height="10" fill={d.c} onclick="alert(1)" />',
    '  {/each}',
    '</svg>',
  ].join('\n'));
  assert.match(html, /<div class="cg-svg"><svg viewBox="0 0 100 20" width="100%">/);
  assert.match(html, /<rect x="4" y="2" width="20" height="10" fill="#6489bd"><\/rect>/);
  assert.match(html, /<rect x="55" y="2" width="20" height="10" fill="#94a3b8"><\/rect>/);
  assert.doesNotMatch(html, /\bonclick|\{#each|\{d\./);
});

test('ChatGPT sandbox file links render as interactive file entries instead of indented code blocks', () => {
  const raw = [
    '<row align="start">',
    '  <icon name="file-text" size="3xl" color="#159b83"/>',
    '  <box flex={1} gap={1}>',
    '    **[2612290931_v1_A_request.md](sandbox:/mnt/data/2612290931_v1_A_request.md)**',
    '    <caption>任务编号：2612290931 · v1 · CPU / 静态分析</caption>',
    '  </box>',
    '</row>',
  ].join('\n');
  const html = renderReply(raw);
  assert.doesNotMatch(html, /code-block|<pre><code/);
  assert.match(html, /data-cg-sandbox="\/mnt\/data\/2612290931_v1_A_request\.md"/);
  assert.match(html, /class="cg-file-link"/);
  assert.match(html, /role="button"/);
  assert.match(html, /aria-label="打开 2612290931_v1_A_request\.md"/);
  assert.match(html, /任务编号：2612290931 · v1 · CPU \/ 静态分析/);
  assert.doesNotMatch(html, /href="sandbox:/i);

  const chinese = renderReply('**[Heart-VLM-项目与实验介绍-2026-12-28.md](sandbox:/mnt/data/Heart-VLM-项目与实验介绍-2026-12-28.md)**');
  assert.match(chinese, /data-cg-sandbox="\/mnt\/data\/Heart-VLM-项目与实验介绍-2026-12-28\.md"/);
  assert.match(chinese, /aria-label="打开 Heart-VLM-项目与实验介绍-2026-12-28\.md"/);

  const fenced = renderReply([
    '<box>',
    '  ```js',
    '  const answer = 42;',
    '  ```',
    '</box>',
  ].join('\n'));
  assert.match(fenced, /<pre><code data-lang="js">const answer = 42;/);

  const unsafe = renderReply([
    '[越界](sandbox:/mnt/data/../secret.txt)',
    '[反斜杠](sandbox:/mnt/data/a\\\\b.txt)',
    '[目录](sandbox:/mnt/data/)',
    '[其他目录](sandbox:/etc/passwd)',
  ].join('\n\n'));
  assert.doesNotMatch(unsafe, /data-cg-sandbox/);
});
