import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const threadPattern = new RegExp(`^${uuid}$`, 'i');
const imagePattern = new RegExp(`^exec-${uuid}\\.png$`, 'i');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

function unavailable() {
  return Object.assign(new Error('图片原文件不存在或无法读取。'), { status: 404, publicMessage: '图片原文件不存在或无法读取。' });
}

// Read only Codex's generated PNGs for an already authorized thread.
export class GeneratedImages {
  constructor(root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')) {
    this.root = resolve(root);
  }

  item(threadId, item) {
    if (item?.type !== 'imageGeneration') return item;
    const { id, type, status, savedPath } = item;
    const name = typeof savedPath === 'string' ? basename(savedPath) : '';
    const valid = status === 'completed' && threadPattern.test(threadId) && imagePattern.test(name) &&
      isAbsolute(savedPath) && samePath(resolve(savedPath), join(this.root, threadId, name));
    // The browser gets the image via HTTP. Keep image bytes and native paths off the socket.
    return { id, type, status, ...(valid ? { image: { name } } : {}) };
  }

  async directory(threadId) {
    if (!threadPattern.test(threadId) || (await lstat(this.root)).isSymbolicLink()) throw unavailable();
    const root = await realpath(this.root);
    const directory = join(root, threadId);
    if (!(await lstat(directory)).isDirectory() || !samePath(await realpath(directory), directory)) throw unavailable();
    return directory;
  }

  async list(threadId) {
    try {
      const entries = await readdir(await this.directory(threadId), { withFileTypes: true });
      return entries.filter(entry => entry.isFile() && imagePattern.test(entry.name)).map(({ name }) => ({ name }));
    } catch { return []; }
  }

  async read(threadId, name) {
    if (!imagePattern.test(name)) throw unavailable();
    let handle;
    try {
      const target = join(await this.directory(threadId), name);
      const entry = await lstat(target);
      if (!entry.isFile() || entry.nlink !== 1 || !samePath(await realpath(target), target)) throw unavailable();
      handle = await open(target, 'r');
      const file = await handle.stat();
      if (!file.isFile() || file.nlink !== 1 || file.ino !== entry.ino || file.dev !== entry.dev) throw unavailable();
      const header = Buffer.alloc(pngSignature.length);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || !header.equals(pngSignature)) throw unavailable();
      return { handle, name, size: file.size };
    } catch {
      await handle?.close().catch(() => {});
      throw unavailable();
    }
  }
}
