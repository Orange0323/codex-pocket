# Codex Pocket（共享后端增强版）

面向 **OpenAI Codex** 的自托管 Web 工作台，支持通过公网隧道将家庭 / 办公主机上的 Codex 能力安全开放到任意设备的浏览器，并实现 **Codex Desktop、移动端 ChatGPT（Remote Control）与浏览器 Web 端对同一会话的并发访问与状态同步**。

> **项目来源与许可说明**
> - 本仓库基于 [chenhongbo311/codex-pocket](https://github.com/chenhongbo311/codex-pocket) 二次开发（独立公开仓库，非 GitHub Fork 挂载状态），上游仓库版权归原作者所有。
> - 桌面端透明桥接的设计参考了 [WGooold/Orbis](https://github.com/WGooold/Orbis)（MIT License）`codex-desktop-bridge` 的 stdio ↔ WebSocket 转发模型；本仓库中的桥接器与原生启动器为独立实现。
> - 本仓库以 [MIT License](./LICENSE) 开源。

## 核心问题与设计

Codex 桌面客户端与第三方 Web 网关默认各自拉起独立的 `codex app-server` 进程。由于线程写锁（writer lock）和会话订阅状态绑定在单个后端进程内，多个进程操作同一 `threadId` 时会产生写锁竞争（`already has an active writer`）或要求用户在两端之间手动切换会话归属。

本项目通过在 `app-server` 启动链中引入一层**透明 stdio ↔ WebSocket 桥接器（Transparent Bridge）**，使桌面 GUI 与 Pocket 网关连接到**同一个后端进程实例**，从根源上消除跨进程写锁冲突：

1. **进程与传输拓扑**：通过用户级环境变量 `CODEX_CLI_PATH` 指定原生 PE 启动器（`bridge/bin/codex-pocket-launcher.exe`，无控制台窗口、逐字保留命令行参数）。启动器拉起桥接脚本 `bridge/desktop-bridge.mjs`；对于交互式 `app-server` 请求，桥接器以 `ws://127.0.0.1:<动态端口>` 启动官方 Codex 后端，将桌面 GUI 的标准输入输出（stdio）帧透明转发至该 WebSocket，并向文件系统原子写入连接端点（`~/.codex/pocket-shared-bridge/bridge-endpoint.json`）。
2. **多客户端并发与事件一致性**：Pocket 网关作为附加客户端通过本地 WebSocket 接入同一 `app-server` 实例并执行 `thread/resume` 订阅。同一实例内的多个连接共享线程运行时状态：模型配置变更通过 `thread/settings/updated` 广播同步，回合执行事件（`turn/*`、`item/*`）实时推送给已订阅连接。移动端 ChatGPT Codex 仍经官方 Remote Control 通道接入同一后端实例，三者互不抢占写锁。若一端在回合运行中发送消息，网关自动将请求转换为 `turn/steer` 注入当前活动回合，避免并发 `turn/start`。
3. **运行时参数兼容性**：针对 Codex Desktop 在检测到 `CODEX_CLI_PATH`（`source="override"`）时会省略部分插件启动参数的行为，桥接器在启动真实后端前自动补全 `unified-computer-use`（computer-use）、`node_repl`、`artifact_session` 等 `--plugin-mcp-launch-cwd` 参数及 `CODEX_APP_RUNTIME_CLI_PATH` / `CODEX_MCP_NODE_PATH`，确保桌面端插件与 MCP 运行时行为与原生启动完全一致。
4. **降级与高可用**：Desktop 未运行或桥接端点不可达时，Pocket 自动回退至自有 stdio 子进程，保证 Web 端独立可用；内置 5 秒状态巡检，在桥接端点恢复时先停止本地私有后端再平滑接入共享后端，避免双进程持有写锁。桥接器与桌面 GUI 的 stdio 断开时自动回收后端子进程，不遗留孤儿进程。
5. **安全与审批隔离**：后端服务发起的审批 / 交互请求按连接定向路由至对应客户端。Pocket 不会代替桌面端或移动端回合应答或拒绝审批；仅处理当前网页会话实际发起或明确归属的请求。公网暴露建议叠加 Cloudflare Access 前置身份认证与 Pocket 自身密码校验。

## 调研结论与产品定位（精简版）

> 完整论文（含 15 个开源项目源码对比、官方写锁与 Remote Control 协议核验、真机踩坑证据、候选模块体积与安全评估）见 **[《面向公网浏览器的 Codex 平行镜像访问：透明桥共享后端的设计、竞品调研与实证》](docs/remote-codex-access-research.md)**；可认领的后续模块见 [TODO.md](TODO.md)。

本项目调研了 GitHub 上 15 个远程 Codex / Agent 访问相关仓库，并核对了 OpenAI 官方 `openai/codex` 源码。核心事实与选型结论如下：

- **为什么别的网页入口会和桌面端“抢会话”**：官方 `app-server` 的线程写锁（`$CODEX_HOME/thread-writer-locks/<id>.lock`）是**跨进程 OS 排他文件锁**；同一后端进程内的多个客户端连接共享写者，而两个独立 `app-server` 进程 `resume` 同一线程必然冲突（`already has an active writer`）。另外，`thread/unsubscribe` 后默认还要等待 60 秒空闲卸载才真正释放锁。
- **为什么 Pocket 不直接走官方 Remote Control**：官方 Remote Control 走 `chatgpt.com` 云端中继与私有 WS v3 配对协议。对第三方网页而言，重实现它不仅维护成本高，在国内无代理网络下还会把公网链路绑回境外云端。Pocket 让手机继续走官方 Remote Control 接入共享后端，浏览器走你自己的公网域名接入**同一个后端进程**，两条链路在后端内汇合。

| 方案 | 它主要解决什么问题 | 与 Pocket 的关键差异 |
| --- | --- | --- |
| [WGooold/Orbis](https://github.com/WGooold/Orbis)（MIT，63★） | 用手机原生 App 遥控电脑上的 Codex/Claude 等 Agent；其 ADR-0022 提出了 `CODEX_CLI_PATH` 透明桥思路 | 远程端依赖已配对的 iOS/Android App；Pocket 借鉴透明桥思路独立实现，**远程端只需普通浏览器** |
| [try2love/codex-mobile-bridge](https://github.com/try2love/codex-mobile-bridge)（AGPL-3.0，278★） | 用一个统一网关和 App/Web 管理 Codex、Claude、DSH 等多种 Agent 及多机环境 | 自管进程/IPC 多路接入，部分 Desktop 持有会话仍无法释放写锁；**AGPL 许可与较重体系不适合直接并入 Pocket** |
| [Emanuele-web04/remodex](https://github.com/Emanuele-web04/remodex)（Apache-2.0，3,357★） | 用 iOS App 通过 E2EE 与 Relay 远程操控 Mac 上的 Codex | 仅 iOS 前端，写锁靠 owner/follower 显式交接而非无感平行共享 |
| [morewebs/RMA](https://github.com/morewebs/RMA)（MPL-2.0，40★） | 多 Agent 跨设备 E2EE 工作台与二维码临时访客配对 | 二维码访客**只能发纯文本、不能审批/看文件**；Pocket 后续借鉴其 fragment 密钥设计但保留完整会话能力 |
| [yunhaoli24/codex-gateway](https://github.com/yunhaoli24/codex-gateway)（MIT，41★） | 浏览器经 SSH 管理多台 Linux/macOS 服务器上的 Codex 会话 | 撞写锁时降级只读，不共享本机 Windows Desktop；Pocket 借鉴其冲突降级与状态重同步思路 |
| [0xcaff/codex-web](https://github.com/0xcaff/codex-web)（无 LICENSE 文件，363★） | 在浏览器里运行解包打补丁后的官方桌面客户端界面 | 每次桌面端升级需重打 19 个补丁；无认证且暴露文件根目录，不适合公网 |

**定位结论**：Orbis 是「用手机 App 遥控电脑 Agent」，Mobile Bridge 是「用一个统一 App/网关管所有 AI 编程工具」；**Codex Pocket 是「让浏览器成为官方 Codex Desktop 的平行镜像入口」——挂到公网后，任何设备打开浏览器就能接着桌面端的同一个会话干活，互不抢锁、模型同步，不用在电脑上装两套体系，也不用掏手机 App 账号。** 面向国内用户，公网段支持 Cloudflare Tunnel + Access + 免费域名 DPDNS（0 成本）或自有域名/VPS（付费更稳），不依赖境外 Agent 中继。

## 架构拓扑

```text
任意设备浏览器（手机 / 平板 / PC，经 HTTPS + WebSocket）
        │
        ▼
Cloudflare Tunnel / Access（可选，公网接入与身份认证）
        │
        ▼
Pocket Web 网关（Node.js，127.0.0.1:8787）
        │ 本地 WebSocket（JSON-RPC）
        ▼
Codex app-server 共享后端进程（ws://127.0.0.1:<动态端口>）
        ▲                                  ▲
        │ stdio ↔ WS 透明桥                 │ 官方 Remote Control（云端中继）
Codex Desktop GUI                    移动端 ChatGPT / Codex

（Desktop 未运行时：Pocket 网关自动回退到自有 stdio 子进程）
```

## 主要特性

- **多终端共享同一会话**：浏览器端直接打开桌面端会话继续对话，无需接管确认、不创建分支（Fork）、不触发 `unsubscribe` 踢出桌面端；模型与推理强度双向实时同步。
- **公网远程访问（自带完整部署指南）**：支持 Cloudflare Tunnel 将本机服务安全映射到公网，支持免费域名 DPDNS + Cloudflare Access 的零成本方案，也支持自有域名或 VPS 自建方案（见下文「公网远程访问方案推荐」）。
- **内联文件与代码预览**：会话回复中的工作区路径、显式 Markdown 链接（含 Windows 盘符、反斜杠及 `:行号` 后缀）可直接打开只读内联预览；支持文本、Markdown、代码、图片和 PDF，Markdown 内相对链接可连续跳转。
- **文件 Diff 预览与按需代码高亮**：自动把 `fileChange.changes` 和 `turn/diff/updated` 渲染成 GitHub 风格行内 Diff（支持新增/删除/修改、文件重命名、浅/深色高对比主题），对话代码块与代码文件预览支持 18 种常用语言的 `highlight.js` 语法高亮；两者均按需懒加载、纯 CSS class 配色（无内联样式），兼容严格 CSP。
- **斜杠命令与技能面板（`/`）**：输入 `/` 弹出命令与技能候选菜单（支持键盘导航与过滤）。`/compact` 直接调用 app-server 原生协议 `thread/compact/start`（不作为普通文本发给模型，不会误消耗大上下文 token），严格限制空闲且输入框无附加文本时使用；技能通过 `skills/list` 读取并在服务端解析真实路径后传递结构化 `SkillUserInput`。
- **Codex 会话分区**：复用 Codex 原生 `threadSection/*` 与 `thread/section/move` 协议，与桌面端共用同一套分区和会话归属；支持新建、重命名、排序、折叠、删除分区，以及把会话移入 / 移出分区。内置 `Pinned` 分区受保护；旧版后端不支持分区协议时自动隐藏入口，不影响原有会话列表。
- **交互体验对齐主流客户端**：支持运行中发送引导消息（Steer）、双击 `Esc` 停止当前任务、内联对话重命名、归档 / 取消归档、问题卡片（Questions）交互、按会话持久化模型选择、5 小时与本周双额度窗口及重置时间显示。
- **两套外观**：默认是受 Codex Desktop 启发的紧凑工作台，侧栏「外观」可切换到 Claude 风格。两套共用 ChatGPT 式扁平贴边侧边栏布局（Claude 保留暖沙与桃沙配色），均支持浅色和深色，风格与明暗独立保存在当前浏览器；品牌区与启动页采用克制的 Codex 字标和加载环。
- **ChatGPT 网页会话桥接（可选）**：「聊天」页可通过本地远程 Chromium 的 CDP 桥接读取和回复 `chatgpt.com` 真实网页会话，与 Codex 编码会话列表相互隔离。聊天页采用独立实现的官方 ChatGPT 风格布局与浅/深色主题：768px 消息列、用户气泡、模型胶囊菜单、无冗余输入框提示行；`WritingBlock` 以附件卡片呈现并在桌面右侧面板 / 移动端抽屉只读展开。长对话首屏仅返回最近 1 轮，向上滚动自动按 5 轮分页，按列表版本校验的本地缓存让二次打开无需重复下载数 MB 的历史 JSON。

项目面向个人自托管，主要开发与验证环境为 Windows 11（Windows Store 版 Codex Desktop）。每位部署者在本机使用自己的 Codex 登录凭据和工作台访问密码，仓库不包含任何个人配置、会话数据或隧道凭据。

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
- **聊天模式（ChatGPT 桥接）**：切到「聊天」页可直接查看、流式收发本机已登录的 `chatgpt.com` 真实网页会话（通过本地远程 Chromium 的 CDP 桥接访问后端接口，不在前端暴露 Cookie；需先在远程 Chromium 登录 ChatGPT，可设可选环境变量 `POCKET_CHATGPT_LOGIN_URL` 作为登录入口提示）。聊天会话与 Codex 编码会话完全隔离，每个会话有自己的附件目录 `.data/chat-files/`。
- **桌面历史与共享后端**：默认开启共享 Desktop 后端模式。桥接启用时 Pocket 与 Codex Desktop、手机 ChatGPT Codex 连入同一个后端进程，点开桌面历史会话即可直接继续，无需接管、不会 fork 分支，模型双向同步；一端在跑任务时另一端发送消息会自动以 `turn/steer` 引导进当前回合。Desktop 未开启时自动回退独立后端。
- **运行中引导与模型切换**：任务运行时仍可输入、粘贴附件并发送消息，网关会通过 Codex `turn/steer` 把内容送入当前回合；若目标回合恰好结束，会自动清理状态并作为新回合发出而不丢消息。连按 `Esc` 两次停止当前任务。Codex 会话运行中也可切换模型/推理强度/Fast，设置写入后从下一回合生效；访问权限档位仍在任务结束后调整。
- **命令与技能**：在输入框键入 `/` 可筛选 `Compact`、`/goal` 和 App Server 返回的已启用技能。`/compact` 只在会话空闲且输入框没有附加文字或附件时调用原生 `thread/compact/start`；运行中、失败或未知命令会明确报错，不会降级成普通模型消息。技能由网关按当前工作区解析，浏览器不会取得本机技能路径。
- **线程占用（仅在未启用共享后端时显示）**：未连接桌面共享桥时，顶栏显示“Pocket 占用中”或“已让给本机”，可通过释放 / 接管切换写入者。共享后端连接正常时占用开关和接管弹窗会自动隐藏。
- **文件**从工作区上传时保存到 `.pocket-uploads/<随机目录>/`。常规文件接口单文件上传上限 25 MiB，下载上限 250 MiB；桌面端文件面板停靠在右侧并让会话区缩窄，可只读预览文本、Markdown、常见图片和 PDF；Markdown 内的相对链接可继续打开，回复中的工作区行内路径及 Markdown 显式链接都会打开只读预览，Windows 路径可用正斜杠或反斜杠，末尾 `:行号` 会在打开预览时移除。生成的图片有独立的预览和原图下载接口。
- **额度**：顶栏同时显示 5 小时与本周剩余百分比及各自重置时间；完整窗口信息可在额度面板查看。
- **本地数据**包含 `.data/` 中的登录信息、会话元数据、诊断记录和附件。完整对话由本机 Codex 管理。`config.json`、`.data/`、`.tools/`、`workspaces/`、截图和本机密钥文件均应留在本地。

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
| 文件 Diff 与语法高亮 | `public/diff.js`、`public/highlight.js`，修改后运行 `npm.cmd run build:markdown` 并提交三个 bundle 与 `diff2html.min.css` |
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

**远程访问**需要反向代理或隧道转发 HTTP 和 WebSocket 到本机端口，保留访问域名并使用 HTTPS。固定域名需自行配置隧道并同步设置 `publicOrigin`。不要把隧道令牌或凭据文件放进仓库。

### 公网远程访问方案推荐（免费 / 付费任选）

Pocket 是把家里的 Codex 开放给公网浏览器使用的入口，**强烈建议开启 HTTPS + 强认证**。下面三种方案按预算和需求自由选择：

#### 方案一：0 成本免费方案（推荐个人自用）—— Cloudflare Tunnel + Cloudflare Access + 免费域名（DPDNS）

适用于希望以零授权成本实现公网安全访问的场景：域名注册、隧道转发与 Access 认证均可使用免费额度。

1. **免费域名（DPDNS）**：
   - 到 [DigitalPlat FreeDomain（DPDNS）](https://dash.domain.digitalplat.org/) 注册一个免费的 `xxx.dpdns.org` 二级域名。
   - 在 Cloudflare 控制台 **Add site（添加站点）** 填入该域名，选择 **Free（免费计划）**，拿到 Cloudflare 分配的两个 Nameserver 地址。
   - 回 DPDNS 面板把 NS 记录改成这两个地址，等几分钟到几小时生效后，域名即可托管在 Cloudflare 免费版上。
   - *如果你已经有自己的域名，直接接入 Cloudflare 免费计划即可，跳过本步。*
2. **免费隧道（Cloudflare Tunnel）**：
   - 家里电脑安装 `cloudflared`（仓库自带 `scripts/install-cloudflared.ps1`，或 `winget install Cloudflare.cloudflared`）。
   - 创建隧道并绑定子域名（例如 `pocket.yourname.dpdns.org`）：

     ```powershell
     cloudflared tunnel login
     cloudflared tunnel create codex-pocket
     cloudflared tunnel route dns codex-pocket pocket.yourname.dpdns.org
     ```

   - 将隧道指向本机 `http://127.0.0.1:8787`（Cloudflare Tunnel 原生支持 WebSocket，无需公网 IP、无需开放路由器端口，家宽 NAT 后也能穿透）。可配置为开机自启服务。
3. **免费身份认证（Cloudflare Access，Zero Trust）—— 强烈推荐**：
   - 打开 Cloudflare **Zero Trust → Access → Applications → Add an application → Self-hosted**。
   - Application domain 填你的 Pocket 域名（如 `pocket.yourname.dpdns.org`）。
   - 新建 Policy：Action 选 `Allow`，Include 选 **Emails** 填你自己的邮箱，登录方式用 **One-time PIN（邮箱一次性验证码）** 或 Google / GitHub 登录。
   - 效果：未授权用户在到达 Pocket 应用登录页之前即被 Access 拦截，需先完成邮箱一次性验证码验证；验证通过后再输入 Pocket 自身工作台密码，构成双层身份认证。Cloudflare Zero Trust 免费版支持最多 50 个用户，对个人自托管场景免费。
4. **同步 Pocket 的 `config.json`**：

   ```json
   {
     "publicOrigin": "https://pocket.yourname.dpdns.org",
     "host": "127.0.0.1",
     "port": 8787
   }
   ```

   重启 Pocket 后，在任何设备浏览器打开该 HTTPS 地址即可远程使用家里的 Codex。

#### 方案二：临时快速测试（0 配置、即用即关）

只想临时验证公网连通性，可用 Cloudflare Quick Tunnel：

```powershell
./scripts/install-cloudflared.ps1
./scripts/start-public.ps1
```

- 自动生成 `https://xxx.trycloudflare.com` 临时公网地址并写入 `config.json` 的 `publicOrigin`。
- **注意**：Quick Tunnel 域名每次重启都会变，且没有 Cloudflare Access 前置保护（仅有 Pocket 自身密码），**只适合短时测试**。测完用 `./scripts/stop.ps1 -TunnelOnly` 关闭隧道。

#### 方案三：付费 / 自有域名方案（长期稳定）

如果你有预算或者想长期稳定使用，也可以选下面任意一种：

1. **购买自有域名 + Cloudflare（推荐，一年几十元人民币）**：在任意域名商购买自己的域名（`.com` / `.cn` 等），NS 托管到 Cloudflare（仍用免费套餐），之后流程与方案一完全一致，域名例如 `codex.你的域名.com`。不受免费二级域名规则变动影响，长期使用最省心。
2. **自有 VPS / 云服务器 + 域名（备选，按服务器计费）**：如果你有自己的云服务器，也可以不用 Cloudflare：
   - 在 VPS 上用 Caddy / Nginx 配置 HTTPS（Caddy 自动签 Let's Encrypt 证书），反代到家中的 Pocket；若用 Nginx 需开启 `Upgrade` / `Connection` 以支持 `/ws` WebSocket。
   - 通过 Tailscale / WireGuard / frp 打通家里电脑与 VPS 的内网通道，Pocket 继续只监听 `127.0.0.1`，`publicOrigin` 填 `https://codex.你的域名.com`。
   - 注意：此方案没有 Cloudflare Access 前置认证，请务必设置高强度 `POCKET_PASSWORD`（或在 Nginx/Caddy 层额外加 Basic Auth）。

> **安全提醒**：不要把 `cloudflared` 的 credentials 文件、隧道 Token、工作台密码或 `.data/access.txt` 提交到仓库。公网长期运行建议至少开启「Pocket 密码 + HTTPS」，最好叠加 Cloudflare Access。
临时测试可用 `.\scripts\install-cloudflared.ps1` 下载并校验 Windows x64 版 cloudflared，随后运行 `.\scripts\start-public.ps1`。后者会创建公网入口、修改本机配置并重启脚本管理的工作台。测试结束用 `.\scripts\stop.ps1 -TunnelOnly` 关闭隧道。临时地址变化后需更新来源设置。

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
- **手动开启 / 关闭（适用于任何克隆本仓库的人，无需本机定制脚本）**：
  1. 先编译或直接使用自带的启动器 `bridge/bin/codex-pocket-launcher.exe`（如需重新编译，用 MSVC 运行 `bridge/native/build-launcher.ps1`）。
  2. 设置用户环境变量，把桌面端 CLI 指向启动器并指定真实 Codex 路径：
     ```powershell
     $bridgeExe = (Resolve-Path './bridge/bin/codex-pocket-launcher.exe').Path
     # 找到你本机真实的 codex.exe（Windows Store 版通常在 %LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe）
     $realCodex = (Get-ChildItem "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
     [Environment]::SetEnvironmentVariable('POCKET_BRIDGE_REAL_CLI', $realCodex, 'User')
     [Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $bridgeExe, 'User')
     ```
  3. 重启一次 Codex Desktop（完全退出后重开）以及 Pocket（`npm.cmd start`），Pocket 会自动连入共享后端（`/health` 返回 `sharedBackend: true`）。
  4. **回退原生模式**：执行 `[Environment]::SetEnvironmentVariable('CODEX_CLI_PATH', $null, 'User')` 和 `[Environment]::SetEnvironmentVariable('POCKET_BRIDGE_REAL_CLI', $null, 'User')`，重启 Desktop 即可，Pocket 5 秒内自动切回独立后端。
- 若配置了本机统一重启脚本（例如 `%USERPROFILE%\.codex\remote-watchdog\restart-codex.ps1`）：
  - 开启并重启 Desktop + Pocket：加 `-Scope All`（脚本会自动写入 `CODEX_CLI_PATH` / `POCKET_BRIDGE_REAL_CLI` 并触发系统环境广播）。
  - 一键回退原生 Desktop：加 `-Scope Desktop -DisableDesktopBridge`（恢复原始 `CODEX_CLI_PATH`，Pocket 5 秒内自动回退独立后端）。

## 环境变量补充

- `POCKET_CHATGPT_LOGIN_URL`（可选）：远程 Chromium 的访问地址，仅用于「聊天」页未登录时提示你前往登录，不会泄露凭据。
