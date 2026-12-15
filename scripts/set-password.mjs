// Local administration only. Read a password from stdin, never a command argument.
// Restart the workbench after this operation to invalidate all existing sessions.
import { writeFile, rename, mkdir } from 'node:fs/promises';
import { randomBytes, scryptSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

if (!process.argv.includes('--stdin')) throw new Error('Use --stdin and supply the new password through standard input. Restart the server afterwards.');
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
if (password.length < 8 || password.length > 256 || /[\r\n\0]/.test(password)) throw new Error('Password must contain 8–256 characters on one line.');
const dataDir = join(dirname(dirname(fileURLToPath(import.meta.url))), '.data');
await mkdir(dataDir, { recursive: true });
const salt = randomBytes(32).toString('hex');
const record = { salt, hash: scryptSync(password, salt, 64).toString('hex') };
const file = join(dataDir, 'auth.json');
await writeFile(file + '.tmp', JSON.stringify(record), { mode: 0o600 });
await rename(file + '.tmp', file);
await writeFile(join(dataDir, 'access.txt'), password + '\n', { mode: 0o600 });
console.log('Password updated. Restart the workbench to apply it and expire existing sessions.');
