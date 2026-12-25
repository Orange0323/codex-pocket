# Codex Pocket (Orange0323 Fork)

> 本仓库是 [chenhongbo311/codex-pocket](https://github.com/chenhongbo311/codex-pocket) 的个人贡献分支（Fork），包含独立的界面、文件预览、模型同步与「Desktop / 手机 / 网页同会话共享后端」等增强功能。
> 感谢原作者 [chenhongbo311](https://github.com/chenhongbo311) 的原始 Codex Pocket 项目。
> 共享 Desktop 后端的透明 stdio ↔ WebSocket 桥接设计参考了开源项目 [WGooold/Orbis](https://github.com/WGooold/Orbis)（MIT License）的 `codex-desktop-bridge` 思路，代码为本仓库独立实现。

---

# Codex Pocket

Codex Pocket 把本机的 Codex app-server 接到浏览器。可以在手机或电脑上继续已有任务、创建工作区、处理审批、查看流式回复、上传文件和下载生成的图片。也可以切到聊天模式，直接提问。

```text
浏览器 ── HTTP / WebSocket ── Node.js 网关 ── stdio ── Codex app-server
                               │
                               ├── 本机工作区、聊天附件与会话索引
                               └── 可选的 Clash Verge 本机接口
```

项目面向个人自托管，主要开发和测试环境为 Windows 11。每位开发者在自己的电脑上运行一份，使用自己的 Codex 登录和工作台密码。克隆仓库不会同步原部署的项目、聊天、账号、隧道或代理设置。

## 本机快速启动

准备 Git、Node.js 22 或更高版本、npm 和支持 `app-server` 的 Codex CLI。在 GitHub 仓库的 **Code** 菜单复制克隆地址，克隆后在项目根目录打开 PowerShell。

**1. 检查本机 Codex**

如果已经安装兼容版本，直接运行 `codex.cmd --version` 和 `codex.cmd login status`。需要安装时，可使用以下已在项目中验证过的版本。全局安装会更新这台电脑上通过 npm 安装的 Codex。

```powershell
npm.cmd install --global @openai/codex@0.177.4
codex.cmd login
codex.cmd login status
```

**2. 安装依赖并启动工作台**

```powershell
npm.cmd ci
Copy-Item -LiteralPath config.example.json -Destination config.json
npm.cmd start
```

复制配置只在首次安装时执行。打开 [本机工作台](http://127.0.0.1:8787/)，在另一个本机终端查看首次生成的访问密码。

```powershell
Get-Content -LiteralPath .data\access.txt
```

进入工作台后，先在默认工作区创建对话，确认模型列表正常。用 `Ctrl+C` 停止前台服务。使用其他 npm 安装目录时，在 `config.json` 里填写 `codexBin`，指向 `codex.js` 或 `codex.exe` 的绝对路径。不能填 `.cmd`、`.bat` 或 `.ps1`。可用以下命令查找 npm 安装的入口。

```powershell
Join-Path (npm.cmd root -g) '@openai\codex\bin\codex.js'
```

## 配置与权限

默认只监听本机回环地址。`config.json` 使用 UTF-8 JSON，修改后需重启工作台。Windows 路径可以用正斜杠，例如 `D:/Projects/demo`。

| 字段 | 用途 |
| --- | --- |
| `host`、`port` | 默认 `127.0.0.1` 和 `8787`，端口也可用 `PORT` 设置 |
| `codexBin` | 留空时 Windows 查找默认 npm 全局目录，其他平台使用 PATH 中的 `codex`。Windows 桌面运行时目录缺少 `codex-code-mode-host.exe` 时，会自动改用同级 `bin` 下最新且同时包含两类可执行文件的完整运行时 |
| `defaultModel` | 覆盖模型目录自带的默认项；填写 `model/list` 返回的 `model` 或 `id` |
| `defaultEffort` | 默认模型首次打开时的思考强度，例如 `ultra`；仅在默认模型声明支持该项时生效 || `defaultModel` | 模型目录自带的默认项；填写 `model/list` 返回的 `model` 或 `id` |
| `defaultEffort` | 默认模型首次打开时的思考强度（例如 `ultra`），仅当默认模型声明支持该值时生效 |
| `publicOrigin` | 本机开发留空，远程使用时填写准确的 HTTPS 站点源，例如 `https://pocket.example.com`。可用 `POCKET_PUBLIC_ORIGIN` 覆盖 |
| `proxyUrl` | 指定 Codex 子进程的代理，留空时保留进程原有环境。可用 `POCKET_PROXY_URL` 覆盖 |
| `workspaces` | 固定工作区列表，包含唯一的 `id`、显示名称 `name` 和目录 `path`。相对路径从项目根目录计算 |
| `syncCodexWorkspaces` | 同步本机 Codex 项目列表。关闭此项仅影响项目同步，历史会话有独立的读取逻辑 |
| `allowWorkspaceCreation`、`workspaceCreationRoot` | 允许从网页新建目录，并指定存放位置，默认在 `workspaces/` 下 |
| `sandbox` | 新任务默认权限为 `read-only`，还支持 `workspace-write` 和 `danger-full-access` |
| `clash.enabled` | 默认关闭。安装和本机聊天均不依赖 Clash |

**工作台密码是一台电脑上所有网页操作共用的凭据。** 登录者可以查看已同步的会话和工作区，并能在界面选择完全访问。完全访问会关闭对应任务的逐项审批。默认只读控制的是模型任务，网页上传、下载和创建工作区有各自的逻辑。请只让可信的使用者访问部署，给协作者分享源码即可。

登录有效期从成功登录起为 30 天。可用 `POCKET_PASSWORD` 在启动时覆盖文件密码。本机换密码可通过标准输入向 `node scripts/set-password.mjs --stdin` 传入一行 8 至 256 个字符的密码，然后重启工作台。不要把密码写入命令参数、代码、截图或问题报告。

## 会话与文件

- **选择题**会出现在输入框上方。点选或填写各题后点「提交回答」。普通请求直接回传给 Codex，消息中的异步提问会回复到正在进行的任务或在本轮结束后继续同一会话。提交不会自动附上输入框里的草稿或文件。仅查看桌面历史时须先接管会话。
- **工作区模式**支持普通对话、计划、持续目标 `/goal`、工具审批和选择题。可用模型、思考强度和 Fast 选项随本机 Codex 版本和账号权限变化。
- **聊天模式**使用同一个 Codex 后端。每次聊天有自己的 `.data/chat-files/<会话目录>/`，无需选择项目。聊天记录不会自动写入 ChatGPT 网页版会话列表。
- **桌面历史**会分页读取对话和执行详情。接管原会话前，请先结束桌面上正在执行的任务。希望保留原进度时可用分支续聊。避免在两个入口同时操作同一会话。
- **运行中引导**：任务运行时仍可输入、粘贴附件并发送消息，网关会通过 Codex `turn/steer` 把内容送入当前回合；连按 `Esc` 两次停止当前任务。模型和权限等回合级设置仍锁定到任务结束。
- **命令与技能**：在输入框键入 `/` 可筛选 `Compact`、`/goal` 和 App Server 返回的已启用技能。`/compact` 只在会话空闲且输入框没有附加文字或附件时调用原生 `thread/compact/start`；运行中、失败或未知命令会明确报错，不会降级成普通模型消息。技能由网关按当前工作区解析，浏览器不会取得本机技能路径。
- **线程占用**：每个 Codex 会话在顶栏显示“Pocket 占用中”或“已让给本机”。点击关闭会调用 App Server `thread/unsubscribe`，释放后本机 Codex 可继续；点击切回 Pocket 会要求确认本机任务已停止，并保留强制接管与分支续聊选项。同一线程始终只允许一个写入者。
- **文件**从工作区上传时保存到 `.pocket-uploads/<随机目录>/`。常规文件接口单文件上传上限 25 MiB，下载上限 250 MiB；桌面端文件面板停靠在右侧并让会话区缩窄，可只读预览文本、Markdown、常见图片和 PDF；Markdown 内的相对链接可继续打开，回复中的工作区行内路径及 Markdown 显式链接都会打开只读预览，Windows 路径可用正斜杠或反斜杠，末尾 `:行号` 会在打开预览时移除。生成的图片有独立的预览和原图下载接口。
- **额度**顶栏同时显示 5 小时与本周剩余百分比及各自重置时间；完整窗口信息可在额度面板查看。- **本地数据**包含 `.data/` 中的登录信息、会话元数据、诊断记录和附件。完整对话由本机 Codex 管理。`config.json`、`.data/`、`.tools/`、`workspaces/`、截图和本机密钥文件均应留在本地。

## 二次开发

| 要改的功能 | 代码入口 |
| --- | --- |
| 启动、配置、服务装配 | `server.mjs` |
| Codex 进程、协议与流式事件 | `lib/appserver.mjs`、`lib/gateway.mjs` |
| 登录、来源检查与会话 | `lib/auth.mjs`、`lib/gateway.mjs` |
| 项目、历史同步、接管和分支 | `lib/projects.mjs`、`lib/workspaces.mjs`、`lib/history.mjs` |
| 文件、只读预览和生成图片 | `lib/files.mjs`、`lib/file-preview.mjs`、`lib/generated-images.mjs` |
| 前端交互、布局、移动端样式 | `public/app.js`、`public/index.html`、`public/styles.css` |
| Markdown 渲染 | `public/markdown.js`，修改后重建并提交 `public/markdown.bundle.js` |
| 可选的节点控制 | `lib/clash.mjs` 和 `scripts/clash-pocket-extension.js` |

建议在单独的分支开发。常规修改可以先离线跑语法检查和单元测试，无需登录或发送模型请求。

```powershell
git switch -c feature/my-change
npm.cmd run check
npm.cmd test
```

修改 Markdown 渲染器或依赖后先运行 `npm.cmd run build:markdown`，再重新测试。`public/fonts/` 包含中文字体子集及其 `OFL.txt`，重新生成字体时可参考 `scripts/build-webfont.py`。

可选联调步骤如下。

- `node scripts/check-browser-interactions.mjs` 使用本机 Edge、临时配置和模拟后端检查页面交互。
- `node scripts/smoke.mjs` 在本机服务已启动且 Codex 已登录时检查工作台登录、WebSocket、账号和模型列表。加 `--turn` 会发出真实的模型请求。
- `node scripts/smoke-history.mjs --read-catalog` 读取本机最近的桌面会话样本。历史、网络诊断脚本可能输出本地目录、会话编号和节点名称，分享日志前请脱敏。

提交前用 `git status --short` 和 `git diff --cached` 确认变更范围。无需提交本机 CLI、运行日志、生成的协议目录或个人工作区。

## 可选部署

**Windows 后台运行**使用 `.\scripts\start.ps1`，停止时使用 `.\scripts\stop.ps1 -ServerOnly`。后台日志在 `.data/server.stdout.log` 和 `.data/server.stderr.log`。前台和后台不能同时占用同一个端口。

**远程访问**需要反向代理或隧道转发 HTTP 和 WebSocket 到本机端口，保留访问域名并使用 HTTPS。固定域名需自行配置隧道并同步设置 `publicOrigin`。不要把隧道令牌或凭据文件放进仓库。临时测试可用 `.\scripts\install-cloudflared.ps1` 下载并校验 Windows x64 版 cloudflared，随后运行 `.\scripts\start-public.ps1`。后者会创建公网入口、修改本机配置并重启脚本管理的工作台。测试结束用 `.\scripts\stop.ps1 -TunnelOnly` 关闭隧道。临时地址变化后需更新来源设置。

**Clash Verge** 支持通过本机命名管道管理 `CODEX-Pocket` 选择组。参考 `clash-rules.example.yaml` 和 `scripts/clash-pocket-extension.js` 按自己的网络合并配置。扩展可创建 `127.0.0.1:7898` 专用监听器，确认它可用后再设置 `proxyUrl` 和 `clash.enabled`。`localGroup`、`preferred` 和 `cloudflaredPath` 均为可选本机参数。`apply-clash-extension.ps1 -ProfileId <脚本编号>` 会备份并写入指定扩展，`enable-clash-rule.py` 会修改本机配置。普通开发无需执行这些脚本。

## 常见问题

重载运行中的部署时，不要让重启进程停在 Pocket 自己的进程树里：`stop.ps1` 会拒绝从 Pocket 自身进程树内部执行，并提示改用 `restart-codex.ps1 -ScheduleInSeconds 45`。应由运行在进程树之外的统一重载入口完成停止、启动和 PID 校验。

| 现象 | 先检查 |
| --- | --- |
| 没有模型或显示后端未连接 | 查看启动日志、`codex.cmd login status` 和 `codexBin`。旧版 CLI 可能缺少项目或目标接口 |
| 登录提示来源未授权 | 用 `http://127.0.0.1:8787/` 进行本机测试。远程访问核对浏览器的 HTTPS 域名、`publicOrigin` 以及代理转发的 Host |
| 页面打开后无法收发消息 | 确认代理支持 `/ws` 的 WebSocket 升级，并检查本机 `/health` 和服务日志 |
| 无法创建工作区 | 检查创建开关、目标根目录和文件系统权限。桌面注册结果和本机目录创建结果可以分别查看 |


## 共享 Desktop 后端模式（Desktop / 手机 / Pocket 同会话免接管）

启用后，Codex Desktop、手机 ChatGPT Codex 和 Pocket 连到**同一个 `app-server` 进程**，不再各起一个后端互抢写锁：

- Desktop 通过 `HKCU\Environment\CODEX_CLI_PATH` 指向 `bridge/bin/codex-pocket-launcher.exe`（原生 PE 启动器，隐藏窗口调用 `bridge/desktop-bridge.mjs`）。
- 非交互 `app-server`（如 `--print-startup-config`）原样透传 stdio；交互 `app-server` 由桥启动真实的 `codex.exe app-server --listen ws://127.0.0.1:<动态端口>`，桥在 Desktop stdio 与后端 WS 之间双向转发，并把端点写入 `~/.codex/pocket-shared-bridge/bridge-endpoint.json`。
- 桥补齐 `CODEX_CLI_PATH` 模式下被 Desktop 跳过的 `--plugin-mcp-launch-cwd` / `--mcp-launch-cwd`（computer-use、node_repl）参数和 `CODEX_APP_RUNTIME_CLI_PATH`，保证插件和运行时与原生一致。
- Pocket 优先连接 `bridge-endpoint.json` 中的 WS（`sharedBackend: true`）：打开桌面会话无需接管、不 fork、释放不 `thread/unsubscribe`；一端改模型另一端通过 `thread/settings/updated` 实时同步；一端正在跑回合时另一端发消息自动走 `turn/steer` 引导而不是开并发回合。
- Desktop 未运行或桥断开时，Pocket 自动回退到自有 stdio `app-server`（5 秒巡检，桥恢复后先停私有子进程再切回共享，避免双进程同时持锁）。桥退出时自动杀掉后端并清除端点文件，不留孤儿进程。
- 统一入口为你本机的重启脚本（例如 `%USERPROFILE%\.codex\remote-watchdog\restart-codex.ps1`）：
  - 开启并重启 Desktop + Pocket：加 `-Scope All`（脚本会自动写入 `CODEX_CLI_PATH` / `POCKET_BRIDGE_REAL_CLI` 并触发系统环境广播）。
  - 一键回退原生 Desktop：加 `-Scope Desktop -DisableDesktopBridge`（恢复原始 `CODEX_CLI_PATH`，Pocket 5 秒内自动回退独立后端）。

## 环境变量补充

- `POCKET_CHATGPT_LOGIN_URL`（可选）：远程 Chromium 的访问地址，仅用于「聊天」页未登录时提示你前往登录，不会泄露凭据。
