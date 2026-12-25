import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import powershell from 'highlight.js/lib/languages/powershell';
import json from 'highlight.js/lib/languages/json';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import markdown from 'highlight.js/lib/languages/markdown';
import diff from 'highlight.js/lib/languages/diff';
import sql from 'highlight.js/lib/languages/sql';
import rust from 'highlight.js/lib/languages/rust';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('json', json);
hljs.registerLanguage('css', css);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('csharp', csharp);
hljs.registerLanguage('go', go);
hljs.registerLanguage('java', java);
hljs.registerLanguage('yaml', yaml);

const ALIASES = new Map(Object.entries({
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript',
  py: 'python', python3: 'python',
  sh: 'bash', shell: 'bash', zsh: 'bash',
  ps1: 'powershell', pwsh: 'powershell', 'powershell': 'powershell',
  html: 'xml', vue: 'xml', svelte: 'xml',
  md: 'markdown',
  yml: 'yaml',
  'c++': 'cpp', 'c#': 'csharp', cs: 'csharp', golang: 'go',
}));
const SUPPORTED = new Set([...hljs.listLanguages()]);
const MAX_HIGHLIGHT_CHARS = 100_000;

export function highlightCode(text, language = '') {
  const value = String(text ?? '');
  if (value.length > MAX_HIGHLIGHT_CHARS) return null;
  const raw = String(language || '').trim().toLowerCase();
  const mapped = ALIASES.get(raw) || raw;
  if (!mapped || !SUPPORTED.has(mapped)) return null;
  try {
    return hljs.highlight(value, { language: mapped, ignoreIllegals: true }).value;
  } catch {
    return null;
  }
}
