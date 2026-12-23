import assert from 'node:assert/strict';
import { renderReply } from '../public/markdown.bundle.js';

const workspace = { id: 'ws', path: 'D:/Brain' };
const html = renderReply('路径 `D:/Brain/00_tools/006_codex-pocket/docs/preview-link-sample.md` 和普通 `code`', workspace);
assert.match(html, /data-preview-path="00_tools\/006_codex-pocket\/docs\/preview-link-sample\.md"/);
assert.match(html, /<code>code<\/code>/);
console.log({ workspaceCodePathIsClickable: true, ordinaryCodePreserved: true });
