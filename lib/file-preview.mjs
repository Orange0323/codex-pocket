import { extname } from 'node:path';

export const PREVIEW_TEXT_LIMIT = 512 * 1024;
export const PREVIEW_BINARY_LIMIT = 25 * 1024 * 1024;

const textExtensions = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log', '.env.example',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.ps1', '.sh', '.bat', '.cmd',
  '.html', '.htm', '.svg', '.css', '.scss', '.less', '.sql', '.graphql', '.proto',
  '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.go', '.rs', '.java', '.kt', '.rb',
  '.php', '.swift', '.lua', '.r', '.m', '.vue', '.svelte', '.gitignore', '.lock',
]);

const binaryTypes = new Map([
  ['.png', { type: 'image/png', bytes: Buffer.from('89504e470d0a1a0a', 'hex') }],
  ['.jpg', { type: 'image/jpeg', bytes: Buffer.from('ffd8ff', 'hex') }],
  ['.jpeg', { type: 'image/jpeg', bytes: Buffer.from('ffd8ff', 'hex') }],
  ['.gif', { type: 'image/gif', bytes: Buffer.from('GIF8') }],
  ['.webp', { type: 'image/webp', bytes: Buffer.from('RIFF') }],
  ['.bmp', { type: 'image/bmp', bytes: Buffer.from('BM') }],
  ['.pdf', { type: 'application/pdf', bytes: Buffer.from('%PDF-') }],
]);

function hasSignature(signature, header) {
  const matched = header.subarray(0, signature.bytes.length).equals(signature.bytes);
  return matched && (signature.type !== 'image/webp' || header.subarray(8, 12).toString('ascii') === 'WEBP');
}

export function previewKind(name, header = Buffer.alloc(0)) {
  const extension = extname(name).toLowerCase();
  if (binaryTypes.has(extension)) {
    const signature = binaryTypes.get(extension);
    return hasSignature(signature, header) ? signature.type : 'unsupported';
  }
  if (textExtensions.has(extension) || !extension) return 'text';
  return 'unsupported';
}

export function isPreviewableText(buffer) {
  if (buffer.includes(0)) return false;
  for (const byte of buffer) if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) return false;
  return true;
}
