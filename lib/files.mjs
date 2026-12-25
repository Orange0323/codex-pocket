import { lstat, realpath, opendir, mkdir, open, unlink } from 'node:fs/promises';
import { resolve, relative, sep, join, basename, extname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PREVIEW_TEXT_LIMIT, PREVIEW_BINARY_LIMIT, previewKind, isPreviewableText } from './file-preview.mjs';

export const UPLOAD_LIMIT = 25 * 1024 * 1024;
export const CHAT_FILES_DIR = 'chat-files';
const DOWNLOAD_LIMIT = 250 * 1024 * 1024;
const CHAT_TEXT_LIMIT = 32 * 1024;
const chatTextFile = /\.(txt|md|csv|tsv|json|xml|ya?ml|log)$/i;
const forbidden = /^(?:\.data|\.git|\.codex|\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.env(?:\..*)?|credentials(?:\.json)?|auth\.json|access\.txt)$/i;
const inside = (root, target) => { const r = relative(root, target); return !r || (r !== '..' && !r.startsWith('..' + sep) && !/^(?:[A-Za-z]:|[\\/])/.test(r)); };
function invalid(message = '文件路径不可用或不允许访问') { throw Object.assign(new Error(message), { status: 400, publicMessage: message }); }
function segments(value) {
  if (typeof value !== 'string' || value.length > 2000 || /[\\:\x00-\x1f]/.test(value) || value.startsWith('/')) invalid();
  const parts = value ? value.split('/') : [];
  if (parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p) || /[<>"|?*]/.test(p) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(p))) invalid();
  return parts;
}

// All transfers are restricted to a registered workspace, with no link traversal.
export class WorkspaceFiles {
  constructor({ root, dataDir, workspace, privateRoot }) {
    this.workspace = workspace;
    this.privateRoot = privateRoot && resolve(privateRoot);
    this.uploading = 0;
    this.blocked = [resolve(dataDir), resolve(root, 'config.json'), resolve(homedir(), 'AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev')];
  }
  protect(target) {
    if (target.split(/[\\/]/).some(p => forbidden.test(p)) || this.blocked.some(p => inside(p, target))) invalid();
  }
  async location(workspaceId, rel = '') {
    const parts = segments(rel);
    const directory = (await this.workspace(workspaceId)).path;
    const root = await realpath(directory);
    if (this.privateRoot) {
      // A chat can use its exact private folder, with the usual checks on every child.
      if (!inside(this.privateRoot, root) || !relative(this.privateRoot, root) || relative(directory, root)) invalid();
    } else this.protect(root);
    let target = root;
    for (const part of parts) {
      target = join(target, part);
      if (this.privateRoot) { if (forbidden.test(part)) invalid(); }
      else this.protect(target);
      if ((await lstat(target)).isSymbolicLink()) invalid('暂不支持通过符号链接或目录联接传输文件');
    }
    const canonical = await realpath(target);
    if (!inside(root, canonical)) invalid();
    if (!this.privateRoot) this.protect(canonical);
    return { root, target: canonical, rel: parts.join('/') };
  }
  async listUploads(workspaceId) {
    let folders;
    try { folders = await this.list(workspaceId, '.pocket-uploads'); }
    catch (error) {
      if (error.code === 'ENOENT') return { path: '', entries: [], truncated: false, uploadLimit: UPLOAD_LIMIT };
      throw error;
    }
    const results = await Promise.all(folders.entries.filter(entry => entry.directory).map(entry => this.list(workspaceId, entry.path)));
    return { path: '', entries: results.flatMap(result => result.entries.filter(entry => !entry.directory)), truncated: folders.truncated, uploadLimit: UPLOAD_LIMIT };
  }
  async list(workspaceId, rel = '') {
    const { target } = await this.location(workspaceId, rel);
    const entries = [];
    const dir = await opendir(target);
    let truncated = false;
    for await (const entry of dir) {
      if (entries.length >= 500) { truncated = true; break; }
      try {
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        const checked = await this.location(workspaceId, path);
        const stat = await lstat(checked.target);
        if ((!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink > 1)) continue;
        entries.push({ name: entry.name, path, directory: stat.isDirectory(), size: stat.size });
      } catch { /* Hide inaccessible and protected entries. */ }
    }
    entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN'));
    return { path: rel, entries, truncated, uploadLimit: UPLOAD_LIMIT };
  }
  async upload(workspaceId, name, source) {
    if (segments(name).length !== 1 || name.length > 150 || forbidden.test(name)) invalid('文件名无效');
    if (this.uploading >= 3) invalid('正在上传其他文件，请稍后再试');
    this.uploading++;
    let handle, target;
    try {
      const { root } = await this.location(workspaceId);
      const parent = join(root, '.pocket-uploads');
      await mkdir(parent, { recursive: false }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      await this.location(workspaceId, '.pocket-uploads');
      const id = randomUUID();
      await mkdir(join(parent, id));
      const rel = `.pocket-uploads/${id}/${name}`;
      await this.location(workspaceId, `.pocket-uploads/${id}`);
      target = join(parent, id, name);
      handle = await open(target, 'wx', 0o600);
      let size = 0;
      for await (const chunk of source) {
        size += chunk.length;
        if (size > UPLOAD_LIMIT) invalid('单个文件不能超过 25 MB');
        await handle.writeFile(chunk);
      }
      await handle.close(); handle = null;
      return { name, path: rel, size };
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if (target) await unlink(target).catch(() => {});
      throw error;
    } finally { this.uploading--; }
  }
  async read(workspaceId, rel) {
    const { target } = await this.location(workspaceId, rel);
    const handle = await open(target, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1 || stat.size > DOWNLOAD_LIMIT) invalid('仅支持下载 250 MB 以内的普通文件');
      return { handle, name: basename(target), size: stat.size };
    } catch (error) { await handle.close(); throw error; }
  }
  async preview(workspaceId, rel) {
    const { target } = await this.location(workspaceId, rel);
    const handle = await open(target, 'r');
    let streaming = false;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1 || stat.size > PREVIEW_BINARY_LIMIT) invalid('仅支持预览 25 MB 以内的普通文件');
      const headerSize = Math.min(stat.size, 12);
      const header = Buffer.alloc(headerSize);
      if (headerSize) await handle.read(header, 0, headerSize, 0);
      const name = basename(target);
      const kind = previewKind(name, header);
      if (kind === 'unsupported') invalid('此文件类型暂不支持预览，可下载后查看');
      if (kind === 'text') {
        const size = Math.min(stat.size, PREVIEW_TEXT_LIMIT);
        const buffer = Buffer.alloc(size);
        const { bytesRead } = size ? await handle.read(buffer, 0, size, 0) : { bytesRead: 0 };
        const bytes = buffer.subarray(0, bytesRead);
        if (!isPreviewableText(bytes)) invalid('文件内容不是可预览文本');
        const truncated = stat.size > bytesRead;
        return { kind: 'text', name, size: stat.size, truncated,
          text: new TextDecoder().decode(bytes, { stream: truncated }) };
      }
      streaming = true; // The caller owns the binary stream until completion.
      return { kind, name, size: stat.size, handle };
    } finally {
      if (!streaming) await handle.close();
    }
  }
  async inputs(workspaceId, paths) {
    if (!Array.isArray(paths) || paths.length > 8 || !paths.every(p => typeof p === 'string')) invalid('每条消息最多附加 8 个文件');
    const files = [], images = [];
    let textBudget = this.privateRoot ? CHAT_TEXT_LIMIT : 0;
    for (const path of paths) {
      const { target } = await this.location(workspaceId, path);
      const stat = await lstat(target);
      if (!stat.isFile() || stat.nlink > 1 || stat.size > UPLOAD_LIMIT) invalid('附件不可用或超过 25 MB');
      const entry = { name: basename(target), path: target };
      if (textBudget && chatTextFile.test(entry.name)) {
        const file = await this.read(workspaceId, path);
        try {
          const buffer = Buffer.alloc(Math.min(file.size, textBudget));
          const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, 0);
          entry.text = new TextDecoder().decode(buffer.subarray(0, bytesRead), { stream: bytesRead < file.size });
          if (bytesRead < file.size) entry.truncated = true;
          textBudget -= bytesRead;
        } finally { await file.handle.close(); }
      }
      files.push(entry);
      if (/^\.(png|jpe?g|webp|gif)$/i.test(extname(target))) images.push({ type: 'localImage', path: target });
    }
    return { files, images };
  }
}
