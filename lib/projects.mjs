import path from 'node:path';

function normalized(value) {
  const result = path.resolve(value);
  return process.platform === 'win32' ? result.toLowerCase() : result;
}

/** Narrow adapter to the installed Codex project's experimental API. */
export class CodexProjects {
  constructor(backend) { this.backend = backend; }

  async list() {
    if (!this.backend.connected) throw new Error('Codex 项目服务暂未连接，使用本机登记记录。');
    const projects = [];
    const seen = new Set();
    let cursor;
    do {
      const result = await this.backend.request('project/list', { limit: 100, sortKey: 'position', sortDirection: 'asc', ...(cursor ? { cursor } : {}) }, { timeoutMs: 10000 });
      if (!Array.isArray(result?.data)) throw new Error('Codex 返回了无效的项目列表。');
      for (const project of result.data) {
        if (typeof project.id !== 'string' || typeof project.name !== 'string' || !Array.isArray(project.roots)) throw new Error('Codex 项目信息不完整。');
        const rootPaths = project.roots.map(root => root.path).filter(root => typeof root === 'string' && path.isAbsolute(root));
        if (rootPaths.length) projects.push({ id: project.id, name: project.name, rootPaths });
      }
      cursor = result.nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor) || projects.length > 10000)) throw new Error('Codex 项目分页异常。');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return projects;
  }

  async register({ name, path: workspacePath, requestId }) {
    if (!this.backend.connected) throw new Error('文件夹已创建，Codex 暂未连接；请稍后重试登记。');
    const result = await this.backend.request('project/create', {
      idempotencyKey: `codex-pocket:${requestId}`,
      name,
      roots: [{ path: workspacePath }],
    }, { timeoutMs: 20000 });
    const project = result?.project;
    if (typeof project?.id !== 'string' || !Array.isArray(project.roots)
      || !project.roots.some(root => typeof root.path === 'string' && normalized(root.path) === normalized(workspacePath))) {
      throw new Error('文件夹已创建，尚未确认 Codex 项目登记结果；请使用同一次请求重试。');
    }
    return { projectId: project.id };
  }
}
