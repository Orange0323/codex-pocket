# Codex Pocket 公开路线图与待办

> 本文件面向开源社区，只列功能、健壮性与安全改进项，不包含任何个人机器路径、账号信息或内部运维记录。
> 依据与取舍详见调研论文：[docs/remote-codex-access-research.md](docs/remote-codex-access-research.md)。

## 第一梯队：安全前置项与高频阅读体验

- [x] **修复 Cloudflare Tunnel 下的登录限流 IP 识别**：仅在本机回环来源时读取并校验 `CF-Connecting-IP`，登录密码校验改为异步 scrypt，失败记录增加过期清理与容量上限；单测覆盖独立访客限流与直连回退。
- [x] **接入 `diff2html` 渲染文件变更（Diff 预览）**（已完成，见 `public/diff.js`）：
  - 同时消费 `fileChange.changes`、`item/fileChange/patchUpdated` 与 `turn/diff/updated` 聚合 diff；
  - 为裸 `@@` hunk 补齐 `--- a/<path>` / `+++ b/<path>` 文件头，`add`/`delete` 原文按行补 `+`/`-` 并生成 `/dev/null` 头；
  - 懒加载 `diff.bundle.js`（约 67.8 KB 原始体积）与 `diff2html.min.css`，关闭内置 `highlightCode`；CSS 适配浅/深色高对比主题；统一 `line-by-line` 并限制单文件 1,200 行、单回合 40 文件；静态资源白名单与 XSS/对比度测试均已通过。
- [x] **按需接入 `highlight.js` 代码块语法高亮**（已完成，见 `public/highlight.js`）：仅打包 `highlight.js/lib/core` + 18 种常用语言（`highlight.bundle.js` 约 100.5 KB 原始体积，按需懒加载）；输出纯 `<span class>` 兼容 `style-src 'self'`；未知语言或超过 100,000 字符的代码块安全回退纯文本转义；`npm.cmd run build:markdown` 一并构建并提交 bundle。

## 第二梯队：不受信任设备临时访问闭环

- [ ] **一次性临时访问链接 + 二维码（`uqr`）与短时效会话**：
  - 已登录设备可生成一次性票据（服务端只存 SHA-256 哈希，2–5 分钟有效，核销即焚）；
  - 票据放在 URL fragment（`#t=...`）避免进入反向代理/Cloudflare 访问日志，前端读取后立即 `history.replaceState` 清除并 POST 兑换；
  - 兑换后可选择签发 **8 小时 / 1 天 / 30 天** 有效期的会话（覆盖 `auth.mjs` 默认固定 30 天逻辑）；
  - 增加“退出其他所有设备”按钮；明确保持工作台为个人单用户/共享凭据模型，不做多租户承诺。
- [ ] **分享前明确权限风险提示**：在临时会话与权限切换界面提示“持有本工作台会话的访问者可在所选权限下发起 Codex 任务”，避免在公用电脑上误开 `danger-full-access` 后忘记退出。

## 第三梯队：协议健壮性与可选通知

- [ ] **协议契约快照与入站参数校验**：使用 `codex app-server generate-json-schema`（draft-07）生成协议 Schema 快照纳入 CI 对比，升级 Codex 时提前发现字段变更；服务端按需引入 `ajv`（仅服务端依赖）收敛浏览器 RPC 入参白名单校验。后端下发给前端的事件保持宽松解析，不因未知新增字段丢弃推送。
- [ ] **非共享模式下的写锁冲突只读降级**：当 Pocket 未连入共享桥（退回私有 `app-server`）且 `thread/resume` 返回 `already has an active writer` 时，参考 `yunhaoli24/codex-gateway` 的思路降级为只读快照预览并显示明确提示，不自动强抢或创建分支。共享模式仍保持直接读写同一后端。
- [x] **长会话首屏与滚动分页**：ChatGPT 聊天页首屏仅渲染最近 1 轮，向上滚动自动按 5 轮加载更早历史，并保留“加载更早记录”按钮兜底；附件卡片在桌面右侧面板 / 移动端抽屉展开。
- [x] **长会话完成事件增量刷新**：ChatGPT 回答完成时仅广播最后变更的 turn，前端增量合并，不再把完整历史重新灌回页面或清空节点缓存。
- [x] **静态资源安全缓存与预压缩**：公共资源使用内容 ETag/304 与 Brotli/Gzip 预压缩，HTML、API 和私人资源继续 `no-store`。
- [x] **ChatGPT 列表缓存与增量事件**：列表/模型/项目增加 30 秒服务端缓存与并发合并，手动刷新强制穿透；会话开始、完成、改名、归档仅更新受影响条目。
- [ ] **RPC 面收敛**：复核前端 WebSocket RPC 白名单，确保高风险后端接口不直接透传给浏览器。
- [ ] **可选 Web Push 任务完成/审批提醒（`web-push`）**：仅在完成桌面浏览器与 iOS 16.4+ 主屏 PWA 到达率实测后合入。通知文案只写“有任务/审批待处理”（不含命令与文件路径），点击仅打开对应会话页，**绝不提供 URL 一键批准**；文档注明国内 Android Chrome 依赖 FCM、无代理网络下可能收不到系统推送。不引入需要额外 App 和境外 `ntfy.sh` 转发的 ntfy。

## 明确不做（架构与安全红线）

- [ ] 不为公网页面接入无审批、无沙箱的本机网页 PTY（`node-pty` + xterm）：这会绕过 Codex 自身的审批与沙箱模型，不适合不受信任设备临时访问。
- [ ] 不通过解包修改官方 Desktop `app.asar` 或伪装 Electron 主进程来提供网页 UI：避免每次桌面端升级重打补丁，也避免破坏来源认证与安全边界。
- [ ] 不在网页端重实现官方云端 Remote Control 私有协议作为主通道：保持公网段由用户自己的域名/隧道控制，国内网络直连更可控。

## 贡献验收基线

提交 PR 前请在本地运行并通过：

```powershell
npm.cmd run check
npm.cmd test
node scripts/check-browser-interactions.mjs
node scripts/check-browser-interactions.mjs --mobile
git diff --check
```

请勿在提交中包含 `config.json`、`.data/`、访问密码、隧道 Token、真实会话导出或含个人路径的截图。
