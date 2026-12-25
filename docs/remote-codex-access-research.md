# 面向公网浏览器的 Codex 平行镜像访问：透明桥共享后端的设计、竞品调研与实证

- **文档类型**：技术调研与架构论证（Research & Design Note）
- **版本与日期**：v1.0 · 2026-12-25
- **项目仓库**：[Orange0323/codex-pocket](https://github.com/Orange0323/codex-pocket)（MIT，基于 [chenhongbo311/codex-pocket](https://github.com/chenhongbo311/codex-pocket) 二次开发）
- **调研基线**：2026-12-25 通过 GitHub REST API 实时读取的各仓库 HEAD 与 npm registry 元数据；OpenAI 官方协议依据为 `openai/codex` `main@f8cc658` 源码与本机 Codex CLI（`0.180.0-alpha.5.1`）生成的协议类型。

---

## 摘要

在浏览器中远程使用家里或办公室电脑上的 OpenAI Codex，看起来只需要“把 CLI 映射到一个端口，再套一层网页”。但真实落地时，决定体验成败的不是聊天框样式，而是三个底层问题：**线程写锁归属、回合事件订阅与审批路由、公网临时访问的安全边界**。

本文先梳理官方 `app-server` 的进程模型与写锁语义，再对 GitHub 上 **15 个相关开源项目**和 **11 个候选集成模块**做源码级调研，比较它们在“连接后端方式、并发写锁处理、审批归属、Windows 支持、公网与临时访问安全”上的取舍。调研发现：现有项目要么面向原生手机 App 遥控（Orbis、Remodex），要么用统一网关管理多套自起的 Agent 进程（Mobile Bridge、CloudCLI、RMA、ds-harness-remote、codex-gateway），要么直接解包补丁官方桌面客户端（codex-web）；它们都没有把“**浏览器作为本机 Codex Desktop 的平行镜像入口**”作为一等目标。

为此，Codex Pocket 采用并独立实现了**透明 stdio ↔ WebSocket 桥（Transparent Bridge）**：让 Windows Codex Desktop 的后端以本机回环 WebSocket 监听，桌面 GUI 继续走 stdio，Pocket 网关作为同一 `app-server` 进程上的第二个 WebSocket 客户端接入，手机 ChatGPT Codex 继续走官方 Remote Control 接入同一后端。本文给出该架构在真实 Windows 11 + Store 版 Codex Desktop 上的运行证据、踩坑与修复记录，并基于调研结果给出下一步可整合模块的分级路线图。

**关键词**：OpenAI Codex、app-server、writer lock、透明桥、共享后端、Cloudflare Tunnel、远程工作台、浏览器 PWA

---

## 1. 问题定义与目标用户

### 1.1 目标用户画像

Codex Pocket 服务的不是“想在服务器上跑一个全新多租户 Agent 平台”的团队，而是**已经在自己的电脑上使用官方 Codex Desktop，并希望在离开电脑后继续同一段工作**的个人开发者。典型场景有四类：

| 场景 | 用户处境 | 对产品的硬要求 |
| --- | --- | --- |
| 外出/通勤临时交办 | 人在外面，只有手机或随身设备，家里有已登录的 Codex Desktop | 打开浏览器即可看到桌面端正在进行的会话、发补充指令、看回复，不要求手机安装新的原生 App |
| 公司受限网络办公 | 国内公司网络，不便挂代理/梯子，公司电脑不能安装软件 | 通过普通浏览器 HTTPS 访问公网固定域名；网络链路可达、WebSocket 能穿透 |
| 同事/他人/公用电脑临时借用 | 设备不受信任，用完即走，甚至可能在别人面前操作 | 登录方便但可收回，会话有效期可控，不能把本机无限制 Shell 或密钥直接暴露出去 |
| 多入口穿插使用 | 在家用 Codex Desktop，出门用手机 ChatGPT Codex 或浏览器 Pocket，回公司再用网页 | 三端看的是**同一个会话**；不会互相把对方踢下线、不会报 `already has an active writer`、不需要反复“接管/释放” |

### 1.2 约束条件

1. **网络约束**：主要使用者在中国国内互联网环境。解决方案应以标准 HTTPS/WebSocket 为主，不依赖只能在境外稳定访问的服务作为唯一通道。同时必须诚实承认：Cloudflare 免费边缘节点在国内不同省份、不同运营商（电信/联通/移动/校园网）下的延迟与丢包率存在差异，本文**不承诺任何单一隧道方案“绝对可达”**，因此保留自有域名 + VPS 反代等付费/备选路径。
2. **运行环境约束**：主力宿主机是 **Windows 11 + Windows Store 版 Codex Desktop**。这排除了大量只在 macOS 上维护 `launchd` 守护进程、AppleScript 刷新或 Unix socket 默认路径的项目。
3. **身份与数据约束**：Codex 的模型调用凭据、订阅额度、项目历史都已经在本机 `~/.codex` 中。用户不希望为了远程访问再搭一套独立的 Agent 执行环境、再维护一份历史副本。
4. **客户端零安装约束**：远程端必须能在普通现代浏览器（含 iOS Safari / Android Chrome / 公司电脑锁权限浏览器）直接使用，不强制安装手机 App、桌面客户端或浏览器插件。

---

## 2. 调研方法与证据分级

为避免“先有结论、再找证据”，本次调研分三路独立取证后交叉汇总：

1. **元数据与许可证核验**：通过 GitHub REST API（`repos/{owner}/{repo}`）实时读取默认分支 HEAD SHA、Stars、License SPDX、最近 push 时间、archived 状态；通过 `npm view` / npm registry API 与本地 esbuild 打包实测读取候选模块的版本、发布时间与 gzip 体积。所有数字均记录采集时点（2026-12-25），不写估算值冒充精确值。
2. **源码与协议核验**：对入选仓库读取 README、`ARCHITECTURE.md` / ADR 文档与核心源码文件（驱动、传输、鉴权、写锁、审批处理），而非仅看仓库 description。对官方协议，直接读取 `openai/codex` 仓库 Rust 源码（`writer_lock.rs`、`thread_lifecycle.rs`、`turn_processor.rs`、`outgoing_message.rs` 等）并在本机执行 `codex app-server generate-ts` / `generate-json-schema` 验证类型。
3. **本机隔离实证**：在独立临时线程（低成本第三方模型，如 `workbuddy-ai/kimi-k3.2-flash`）上测试多 WebSocket 客户端并发订阅、模型设置同步、引导发送（steer）、桥断开回退；**不对高配额真实会话做破坏性写锁或 `/compact` 实验**。测试完成后归档临时线程。

文中结论按证据强度区分：

- **A 级（源码或本机运行证实）**：直接给出源码路径或本地复现/测试现象。
- **B 级（目标仓库源码/文档自述，未在 Pocket 上复跑）**：明确标注“其源码/文档声称”，不把第三方未验收声明当作我们实测通过的事实。
- **推断/待验证项**：在附录与第 9 节单独列出，供后续社区验证。

---

## 3. 官方协议事实基线：为什么跨进程会“抢会话”

理解 `openai/codex` 的 `app-server` 实现后，“桌面端和手机端不抢、第三方网页和桌面端却抢”的现象就有清晰的工程解释。

### 3.1 写锁绑定在“进程”上，不绑定在“对话”上（A 级）

- `app-server` 支持多种监听方式（`codex-rs/app-server/src/main.rs`）：默认 `stdio://`，也支持 `unix://`、`ws://IP:PORT` 和 `off`。官方同时提供 `codex app-server proxy --sock <path>` 作为 stdio 与 Unix socket 的字节转发桥。
- 写锁实现在 `codex-rs/rollout/src/writer_lock.rs`：对每个线程在 `$CODEX_HOME/thread-writer-locks/<threadId>.lock` 上加 **OS 级排他文件锁**（`try_lock()`），并配 `.coordination.lock`（最长等 30 秒、50ms 轮询）清理陈旧锁。冲突时返回 JSON-RPC 错误并附带精确文案：`thread {thread_id} already has an active writer`。
- **核心推论**：
  - **同一 `app-server` 进程内的多个客户端连接**，执行 `thread/resume` 订阅同一已加载线程时，共享进程内的运行时与 writer，不互撞文件锁。
  - **两个不同的 `app-server` 进程**（例如 Codex Desktop 自己 spawn 一个、Pocket 再 spawn 一个）各自持有独立的内存运行时，resume 同一 `threadId` 必然触发 OS 文件锁冲突。

### 3.2 退订（unsubscribe）不等于立即释放写锁（A 级）

`codex-rs/app-server/src/request_processors/thread_lifecycle.rs` 与 `thread_unsubscribe.rs` 测试表明：当最后一个订阅者调用 `thread/unsubscribe` 后，线程默认进入 `UnloadingState`，等待 **`thread_unload_delay_secs`（默认 60 秒）** 才真正卸载并释放 writer。期间若重新订阅，卸载倒计时会被取消。释放判据应回读 `thread/read` 确认 `status.type === "notLoaded"`，而不是把“已发 unsubscribe”当成“已释放”。这一事实也被 `try2love/codex-mobile-bridge` 的 `release.py` 与 `codex-gateway` 的冲突降级代码独立印证（B 级源码印证）。

### 3.3 事件、审批与模型设置语义（A 级）

- **事件扇出**：线程通知按 `subscribed_connection_ids` 发给已订阅连接。官方文档承诺重新 `resume` 一个正在运行的线程时，会 best-effort 补发当前回合未完成 item 的 `item/started`（含已流式文本与最新 20,000 字符命令输出）。
- **审批先到先得**：`outgoing_message.rs` 通过 `send_request_to_connections` 向订阅连接发送服务端请求；`callbacks.remove_entry(id)` 保证**第一个有效响应消费回调，后续响应失效**，随后广播 `serverRequest/resolved`。因此一个网关如果把所有审批无脑广播给所有标签页，而前端又不按 `serverRequest/resolved` 去重，就会出现“多点一次报错”的问题。
- **引导与模型更新的精确边界**（`turn.rs`、`turn_processor.rs`、`app-server/README.md`）：
  - `turn/steer` 必须携带匹配的 `expectedTurnId`；回合已结束时报 `NoActiveTurn`（`no active turn to steer`），ID 不匹配时报 `ExpectedTurnMismatch`，压缩/审查回合不可引导时报 `ActiveTurnNotSteerable`。
  - **`thread/settings/update` 修改的是后续回合（future turns）的设置**；若要影响当前回合后续 step，协议另有 `turn/settings/update`。生效值应以 `thread/settings/updated` 通知为准，而不是 RPC 同步返回值。
  - 本机协议类型还包含 `turn/diff/updated` 与 `fileChange.changes`（含每个文件的 unified diff 文本），这些事件存在，但消费端是否渲染取决于前端实现。

### 3.4 官方 Remote Control 为什么不适合第三方网页直接重实现（A 级）

手机 ChatGPT / Codex App 与电脑 Codex Desktop 之间“同时在线、互不抢锁”，并不是手机通过公网 IP 直连了家里的某个端口，而是手机连入 OpenAI 云端中继，桌面端通过 `remote_control_url = config.chatgpt_base_url` 主动连出到同一云端中继（`app-server-transport/src/transport/remote_control/`）。

该通道使用私有 WebSocket v3 协议、基于本机 ChatGPT `AuthManager` 登录态换取 enrollment token 配对，并携带 `installation_id`、订阅游标与分片重组。让第三方网页自己重实现这套私有协议，意味着：

1. 绑定未公开的私有协议细节，官方升级随时可能变更；
2. 强依赖 OpenAI 云端中继域名在国内网络的可达性——这恰好与“国内不挂梯子直接访问”的目标冲突；
3. 网页需要处理设备密钥、配对凭据与端到端信封，安全审计成本高。

因此，**Pocket 不重新实现 Remote Control 客户端，而是让手机继续走官方 Remote Control 连进共享后端，Pocket 浏览器走本地共享后端 + 自己的公网入口**。两条入口在共享后端进程内汇合，效果等价于三方平行接入，但公网段完全由用户自己的域名和 Cloudflare/VPS 控制。

---

## 4. GitHub 相关工作调研

本节汇总对 15 个项目的核验结果。Stars、HEAD 与最近 push 时间均为 2026-12-25 实时读取，仅用于刻画调研时点快照。

### 4.1 总览对比表

| 项目 | Stars / License | 前端形态 | 后端连接方式 | 并发与写锁策略 | Windows 服务端 | 鉴权与公网方式 |
| --- | --- | --- | --- | --- | --- | --- |
| [openai/codex](https://github.com/openai/codex) | 139,992 / Apache-2.0 | CLI/TUI + app-server 协议 | 原生 `app-server`（stdio/unix/ws） | 进程级 writer lock；进程内多连接共享订阅 | 原生支持 | WS 支持 capability-token / bearer 认证；Remote Control 走 ChatGPT 云端 |
| [WGooold/Orbis](https://github.com/WGooold/Orbis) | 63 / MIT | iOS / Android 原生 App（非浏览器） | `CODEX_CLI_PATH` wrapper 拉起 WS 后端 + PATH shim（`--remote`） | 同一后端多连接 attach；冲突时提示 `session_busy` 不强抢；空闲 `unsubscribe` | 支持 Win10/11 | 扫码配对（120s 窗口）+ X25519/HKDF/AEAD E2EE；LAN 直连或自建 Relay |
| [Emanuele-web04/remodex](https://github.com/Emanuele-web04/remodex) | 3,357 / Apache-2.0 | **仅 iOS/iPadOS App** | 自起 `app-server` 或 `REMODEX_CODEX_ENDPOINT` + Desktop IPC 广播 | **owner/follower + 显式交接**：`releaseWriter` → `unsubscribe` → 轮询卸载（8s 超时） | 代码有分支，但 `launchd`/Keychain/AppleScript 偏 macOS | 自建 WS Relay 或 Tailscale；Ed25519+X25519 E2EE；扫码信任设备 |
| [try2love/codex-mobile-bridge](https://github.com/try2love/codex-mobile-bridge) | 278 / **AGPL-3.0** | Web + iOS/Android/鸿蒙原生 App | 多路并存：Desktop IPC 管道、`app-server proxy`、自定义 WS、stdio 桥 | 区分 `detached` 与 `released(notLoaded)`；部分 Desktop 持有会话仍无法释放（#77） | 支持 Win/macOS/Linux/WSL | PBKDF2(60 万次) + 二维码配对（TTL 300s）；内置 Quick Tunnel / Tailscale / VNT；云网页入口云端可见明文 |
| [morewebs/RMA](https://github.com/morewebs/RMA) | 40 / MPL-2.0 | Tauri 桌面/Android + Web | Rust daemon **每个会话单独 spawn 一个 `app-server`** | 自管会话隔离 worktree；外部原生会话**只读镜像**（`notify` + 30s 对账） | 支持（含签名外 EXE/MSI） | Cloud Relay（Noise KK）或 **QR 访客配对**：密钥放 URL `#` fragment，访客**只能收发文本，不能审批/看文件** |
| [yunhaoli24/codex-gateway](https://github.com/yunhaoli24/codex-gateway) | 41 / MIT | Nuxt 4 / Vue 3 Web + PWA | 网关按用户+Host 复用 SSH → `codex app-server proxy` → 远端 Unix socket | 捕获 `active writer` 后**降级只读快照**（不强抢）；`turn/steer`、模型重同步 | 服务端可跑 Win Docker，但受管远端**仅支持 Linux/macOS** | scrypt/Argon2id 密码、30 天 token；Docker + Nginx/Caddy/Cloudflare Tunnel；无临时访客分级 |
| [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui)（CloudCLI） | 15,124 / **AGPL-3.0** | Web + 移动浏览器 + 桌面托盘 | 对话主走 `@openai/codex-sdk`（底层 `codex exec`），另起 `app-server` 仅做 `thread/fork` 等 | 非交互 `exec` 会话，源码注释说明不支持交互审批（映射为 `approvalPolicy:'never'`） | 支持 Node 服务端 | 账号/JWT；官方另有付费 Cloud 托管 |
| [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote) | 5,173 / MIT | DSH 桌面侧栏 + Web + Android/鸿蒙 | Codex 走独立实验性 `app-server` 映射为虚拟 DSH 会话；其他 Agent 走 ACP | 承认跨进程写锁互斥，采用“只看不 resume、发消息才占用、最后观察者离开退订”，建议切前退出 Desktop | 支持 Win/macOS/Linux Host | WebRTC P2P + TURN + Relay 回退，Noise E2EE；Codex 功能默认关闭（实验性） |
| [lezi-fun/codex-webui](https://github.com/lezi-fun/codex-webui) | 65 / MIT | 本地/LAN Web UI（仿 Desktop） | 自己 `spawn("codex", ["app-server", "--stdio"])`，WS 白名单代理 | 只服务自己 spawn 的进程；跨进程 resume 同线程仍会撞锁 | README 注明 **Windows 未完整测试**（依赖 Bun + PTY） | 本机免密，LAN 模式强制 ≥12 位密码 + HttpOnly Cookie + RPC 白名单；README 禁止直接暴露公网 |
| [0xcaff/codex-web](https://github.com/0xcaff/codex-web) | 363 / **无 LICENSE 文件**（仅 package.json 标 MIT） | 浏览器运行解包补丁后的官方 Desktop Web UI | 伪造 Electron 主进程跑原 asar；默认再起 `codex`，或经脚本桥到独立 Unix socket `app-server` | 每标签创建独立 app view；跨外部进程未专门处理 writer lock | README 称 macOS/Linux（硬编码下载 macOS arm64 桌面包） | **完全无认证**；`/@fs/` 直接暴露文件系统根目录；上传 `fileSize: Infinity` |
| [nwverse/claude-codex](https://github.com/nwverse/claude-codex) | 112 / MIT | Codex Desktop（Remote SSH）或 CLI | 用 PATH shim 拦截 `app-server`，实际跑 Claude Agent SDK | 自有 SQLite 会话，不涉及 Codex writer 共享 | 不支持 Windows 服务端 | 私有 WS token 文件；无浏览器公网入口 |
| [sperictao/codex-pro-max](https://github.com/sperictao/codex-pro-max) | 41 / MIT | Tauri 桌面启动器 + CDP 注入面板 | 不连后端，向 Codex 窗口做 CDP 注入并轮询看守 `config.toml` | 不涉及 | 支持 Windows | 本地桌面工具；`v1.12.0` 已删除早期 Tailscale/dsh 远程模块 |

> 补充说明：GitHub 搜索中 Star 较高的 `wiva-hq/CodeRail`（91★）走的是 ACP 协议而非 Codex `app-server`；`davej/pocodex`（76★）与 `codex-web` 同属解包 Desktop asar 路线。由于它们不解决官方 app-server 的会话共享，未纳入主对比表。加上 `openai/codex` 与 `yunhaoli24/codex-gateway`、`lezi-fun/codex-webui` 等交叉核验对象，本轮累计实测核对了 **15 个独立仓库**。

### 4.2 三条主流路线的本质取舍

从源码看，上面这些项目虽然界面都长得像聊天软件，但底层只走了三条路线：

1. **手机 App 遥控电脑路线（Orbis、Remodex、Mobile Bridge 的原生 App 部分）**
   - 它们把“手机”当作一等客户端，使用原生 iOS/Android 能力做扫码配对、E2EE 密钥存 Keychain、APNs 推送、后台保活。
   - 代价是：**用户必须掏出安装了对应 App 并已完成配对的手机**。当你站在公司一台锁权限的 Windows 电脑前，只想打开浏览器接着聊两句时，这条路线帮不上忙。Remodex 甚至没有浏览器端。
   - 在写锁上，它们大多选择“**先释放、再交接**”（Remodex 的 `releaseWriter` + 轮询卸载、Mobile Bridge 的 `notLoaded` 判据），或者像 RMA 那样承认外部会话只能做“只读镜像”。

2. **统一多 Agent 网关路线（Mobile Bridge、CloudCLI、RMA、ds-harness-remote、codex-gateway）**
   - 目标是“一个入口管理我所有的 AI 编程工具和多台机器”。为此它们普遍自建会话表、进程池、容器或 SSH 连接池。
   - 这带来两个与 Pocket 目标相反的结果：
     - **进程隔离而非 Desktop 镜像**：它们倾向于自己 spawn `app-server` 或 `codex exec`，外部 Codex Desktop 的历史与运行状态要么进不来，要么只能只读镜像，要么靠 `fork` / resume 交接。
     - **权限模型为“自己人长期用”设计**：账号登录后即拥有在其所有 Host 上执行命令、开关 PTY、查看全部工作区的权力。RMA 虽然做了很漂亮的 QR 临时访客配对，但为了安全把访客权限砍到“只能发纯文本、不能审批、不能看文件”，遇到 Codex 提问或命令审批就卡住了。

3. **把官方桌面 UI 直接塞进浏览器（0xcaff/codex-web）**
   - 优点是 UI 100% 官方原版。
   - 缺点是工程与安全代价极高：硬编码下载特定版本 macOS 桌面包、本地维护 19 个补丁去解包修改 OpenAI 专有客户端 asar，每次 Desktop 更新都要手工重打补丁；且当前实现没有任何认证，并把 `/` 根目录挂到静态路由，和“挂到公网、在不受信任设备临时访问”的要求根本对立。此外该仓库没有 `LICENSE` 文件，代码再利用存在法律上的保留权利问题。

---

## 5. 方案推导：为什么是“透明桥 + 共享后端”

### 5.1 候选架构决策矩阵

在不重实现官方云端 Remote Control 的前提下，能让浏览器接入桌面会话本机的路径共有六条。我们按 Pocket 的目标权重（写锁零冲突 30%、Windows 可用 20%、国内网络可达 20%、维护成本 15%、临时访问安全 15%）进行评估：

| 候选路径 | 写锁/多端一致 | Windows 11 支持 | 国内公网可达 | 维护成本 | 不受信任设备安全 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| A. Pocket 自起独立 `app-server`，靠接管/释放/fork 切换 | 差：跨进程抢 writer，或被迫 fork 分支 | 好 | 好（直连自有域名） | 中 | 中 | 体验割裂，是旧版 Pocket 被抱怨的根源 |
| B. 连 Desktop 本地 IPC 总线（`\\.\pipe\codex-ipc`）+ owner/follower | 中：本质是交接而非真正平行共享，协议未公开（stream v11/13） | 有命名管道，但 Desktop 内部契约随时可变 | 好 | 高（协议逆向与版本跟踪） | 中 | 不适合做默认主链路 |
| C. 浏览器直接实现官方 Remote Control 客户端 | 好（若协议实现完全正确） | 好 | **差**：必须经 `chatgpt.com` 云端中继，国内直连不稳 | 极高（私有 WS v3 + 密钥配对） | 中 | 违背“国内不挂梯子”核心约束 |
| D. 解包补丁官方 Desktop asar 跑在 Node 里（codex-web 路线） | 取决于是否共用外部后端 | 差（官方包和补丁均按 macOS 版本制作） | 好 | **极高**（每次升级重打 19 个补丁） | **差**（仿 Electron 环境、`/@fs` 暴露） | 放弃 |
| E. 让 Pocket 直连 Desktop 原生 WS 端口 | 理论上好 | **差**：Desktop 在 Windows 上关闭本地 WS/daemon 分支（Orbis ADR-0022 指出 `process.platform !== "win32"`），只起私有 stdio | 好 | 低（如果可用） | 中 | 原生不可用，需引入启动桥 |
| **F. 透明 stdio ↔ WebSocket 桥，Pocket 作为第二客户端接入同一后端** | **好**：同进程多连接共享 writer | **好**：只拦截 `CODEX_CLI_PATH` 并补全原生参数 | **好**：公网段是 Pocket 自己的 HTTPS 域名，不经境外 Agent 中继 | **中**：只桥接 JSON-RPC 帧，不绑定 UI 内部实现 | **较好**：不伪造 Electron、不暴露根目录，沿用 Pocket 认证与 CSP | **采纳** |

### 5.2 我们借鉴了什么，又独立做了什么

必须如实说明来源：**“用 `CODEX_CLI_PATH` wrapper 把 Windows Desktop 的 `app-server` 改为 `ws://127.0.0.1:<port>` 监听，再把 GUI stdio 桥过去”这一核心思路，来自对 `WGooold/Orbis` ADR-0022 及 `codex-desktop-wrapper.ts` 的研究**（Orbis 为 MIT 许可）。

但 Orbis 的 wrapper 是为它自己的 Host/App 体系服务的，且其 ADR 中部分 Windows 条目标注“未部署/待设备验收”。Codex Pocket **没有 fork Orbis 代码**，而是在 Pocket 内独立实现了完整的桥接与镜像层，并针对真实 Windows Store Desktop 做了以下扩展和修正：

1. **原生 PE 启动器与参数逐字保留**：Electron 在 Windows 上 `spawn` 不带 shell，不能执行 `.cmd` 或 `.js` 包装器；PowerShell/cmd 转发又会破坏 `-c features...` 这类 JSON 引号。我们编写了原生 C 启动器（`bridge/native/launcher.c` → `bridge/bin/codex-pocket-launcher.exe`），用 `GetCommandLineW()` 原样搬运参数、隐藏控制台窗口调用 `node.exe bridge/desktop-bridge.mjs`。
2. **补全 `source="override"` 丢失的原生插件参数**：实测发现 Desktop 检测到 `CODEX_CLI_PATH` 被覆盖后，会跳过 `--plugin-mcp-launch-cwd`（computer-use、node_repl、artifact_session）和 `CODEX_MCP_NODE_PATH`。桥在启动真实 `codex.exe` 前自动补回这些参数与 `CODEX_APP_RUNTIME_CLI_PATH`，保证桌面端 computer-use 与插件运行时与原生完全一致（已上线实测通过）。
3. **非交互命令原样透传与失败兜底**：`--version`、`--print-startup-config`、`--startup-oauth` 等非交互调用直接 stdio 透传给真实 CLI，保证 Desktop 启动策略检查通过；桥自身启动失败时回退原生 stdio，绝不让桌面端打不开。
4. **Pocket 侧生命周期与双后端互斥**：桥端点记录在 `~/.codex/pocket-shared-bridge/bridge-endpoint.json`，Pocket 巡检端点与进程存活。Desktop 未开时 Pocket 起私有 stdio 后端保证网页随时可用；一旦检测到桥恢复，**先停掉私有后端再连入共享 WS**，防止两个后端同时持有同一线程写锁。桥端点记录 5 秒心跳自愈，且健康的共享 WS 不会因端点文件短暂缺失而误退到私有后端（R33 修复）。
5. **审批隔离与防自锁 steer**：共享模式下，Pocket 不会替桌面端/手机发起的回合应答或拒绝审批（避免把 Desktop 的审批请求拒掉或抢弹窗）；运行中发消息走 `turn/steer`，遇到后端 `no active turn to steer` 时清理过期回合状态并安全回退到新的 `turn/start`（R30/R33 修复）。

---

## 6. Pocket 架构与运行实证

### 6.1 系统拓扑

```text
                        ┌──────────────────────────────────────────┐
                        │        远程访问者（普通浏览器即可）        │
                        │  手机 Safari / 公司 Chrome / 平板 / 临时设备 │
                        └──────────────────┬───────────────────────┘
                                           │ HTTPS + WSS（标准 443，无需梯子）
                                           ▼
              ┌────────────────────────────────────────────────────┐
              │ 公网入口（三选一，用户自选）                        │
              │ ① Cloudflare Tunnel + Access + 免费域名 DPDNS（0 成本）│
              │ ② 自有域名 + Cloudflare（低成本，推荐长期）          │
              │ ③ 自有 VPS（Caddy/Nginx HTTPS）+ frp/WireGuard      │
              └──────────────────┬─────────────────────────────────┘
                                 │ 转发到 127.0.0.1:8787（不开放家庭路由器端口）
                                 ▼
              ┌────────────────────────────────────────────────────┐
              │ Codex Pocket 网关（Node.js 原生 http/ws）             │
              │ · 密码登录 / HttpOnly SameSite=Strict Cookie          │
              │ · Origin 校验 / CSP script-src 'self'                │
              │ · 只读文件预览 / 会话列表 / 审批与 steer 路由         │
              └──────────────────┬─────────────────────────────────┘
                                 │ 本机 WebSocket 客户端（JSON-RPC）
                                 ▼
   ┌──────────────────────────────────────────────────────────────────────┐
   │ 同一个官方 codex app-server 进程（ws://127.0.0.1:<动态端口>）           │
   │ 持有线程 writer lock、回合状态、模型配置、事件订阅表                    │
   └───────────┬───────────────────────────────────┬──────────────────────┘
               │ WS（由桥双向转发）                 │ 官方云端 Remote Control
               ▼                                   ▼
   ┌───────────────────────┐           ┌───────────────────────────┐
   │ Codex Desktop GUI      │           │ 手机 ChatGPT / Codex App   │
   │（继续走原生 stdio）     │           │（继续走官方配对与云端通道） │
   └───────────────────────┘           └───────────────────────────┘
```

Desktop 未运行时，Pocket 网关自动回退到自己的私有 stdio `app-server`，保证网页端 7×24 可访问。

### 6.2 真实踩坑与实证记录（非纸面推演）

共享桥上线后，我们在本机 Windows 11 上经历了四轮真实问题定位，这些案例直接验证了架构边界：

| 轮次 | 线上现象 | 根因（已取证） | 修复与证据 |
| --- | --- | --- | --- |
| R29 初次上线 | Pocket 与 Desktop 连同一后端，但 computer-use 插件行为异常 | Desktop 检测 `CODEX_CLI_PATH` override 后省略了 3 项插件 `--mcp-launch-cwd` 参数 | `buildBackendLaunch()` 补全参数与运行时环境；E2E 实测 Desktop 发消息 Pocket 不刷新实时显示、模型双向同步 |
| R30 断连热修 | 网页发第一条消息手机能看到回复，网页却收不到；第二条报 `no active turn to steer` | `ws` 库的 `ws.url` 自动补末尾 `/`，与端点文件字符串比较恒不相等，导致**每 5 秒误重连一次**且不重新 `resume` | 用 `new URL(u).href` 规范化比较；重连后自动 `ensureResumed` + 8 秒运行状态对账；stale steer 自动回退 `turn/start` |
| R32 标题滞后 | 左侧会话名一直显示旧标题 | 本地 `threads.json` 旧 `title` 覆盖了 Codex 历史索引的最新 `name` | 以 Codex 实时 `name` / `thread/name/updated` 为准，后台周期同步；166/166 单测通过 |
| R33 端点丢失 | 任务进行中模型下拉变灰无法切换；页面显示“正在处理”且曾出现引导失败 | ① 端点文件丢失触发私有后端回退，页面退回占用模式；② 前端把 `activeTurnId` 一并禁用了模型框；③ steer 回退 `turn/send` 被外层 `sending` 锁自锁 | 端点心跳 + 健康共享 WS 不因文件缺失退出；运行中允许改模型（协议上从下一回合生效）；回退携带内部标志跳过外层自锁。170/170 单测、桌面/移动端隔离回归、线上 Kimi 隔离会话实测全部通过 |

截至本文撰写（2026-12-25），R33 提交 `8303b35` 已上线生效：本机 `/health` 返回 `{"ok":true,"sharedBackend":true}`，Pocket 网关与 Desktop 桥连接到同一个 `app-server` 进程；在独立测试会话中，故意把已完成回合的 ID 传给 `turn/steer` 也能自动转新回合发出并收到模型回复，测试线程随后归档清理。

### 6.3 安全模型与诚实边界

Pocket 面向公网的安全模型是“**传输加密 + 前置身份认证 + 应用会话 + 最小化暴露面**”四层叠加：

1. **本机后端不出公网**：`app-server` 只监听 `127.0.0.1` 动态端口；Pocket 默认也只监听 `127.0.0.1:8787`。家庭路由器无需开放任何入站端口。
2. **前置认证**：推荐 Cloudflare Tunnel + Cloudflare Access（免费 Zero Trust 计划支持最多 50 个用户，邮箱一次性验证码 / GitHub / Google 登录），未授权请求在到达 Pocket 之前就被拦截。对没有域名的临时测试，仓库提供 Quick Tunnel 脚本，但明确标注“仅短时测试、无 Access 保护”。
3. **应用层认证与浏览器防护**：Pocket 自身密码（默认随机生成保存在本地 `.data/access.txt`）、`HttpOnly; SameSite=Strict` Cookie、登录挑战与 Origin 校验、严格 CSP（`script-src 'self'; style-src 'self'; frame-ancestors 'none'`）、静态资源白名单与文件路径防逃逸（拒绝 `..`、junction 逃逸与符号链接越界）。
4. **审批归属**：共享模式下 Pocket 不替其他客户端回合做审批决定，避免远程误拒桌面端操作或跨端劫持审批。

**同时，必须向部署者讲清楚当前版本的边界，不能过度承诺安全：**

- **工作台密码是共享凭据**：任何拿到 Pocket 密码（并通过 Access，如开启）的人，看到的是同一组已同步会话和工作区，并可在网页切换权限档位。它**不是多租户系统**，不要把地址随意公开给陌生人。
- **会话有效期固定 30 天**：适合个人常用设备，但对“不受信任设备临时登录”偏长。临时使用后应主动点“退出登录”；更细粒度的“8 小时/1 天临时会话 + 一次性扫码链接”已在路线图中（见第 8 节），尚未合入。
- **Cloudflare Tunnel 后的登录限流键问题**：当前登录限流读取 `req.socket.remoteAddress`。经本机 `cloudflared` 转发时该值恒为 `127.0.0.1`，极端情况下一人多次输错密码可能触发针对回环地址的限流、影响其他访客登录。修复方向（仅对可信本机代理读取 `CF-Connecting-IP`）已列入近期安全待办。
- **不提供无沙箱网页 Shell**：相比某些自带 `xterm + node-pty` 的竞品，Pocket 刻意不在公网页面直接开一个绕过 Codex 审批与沙箱的本机终端。远程执行命令应通过 Codex 会话本身的审批机制完成。

---

## 7. 产品定位：与 Orbis、Mobile Bridge 及其他方案的差异

### 7.1 定位结论

经过第 3–6 节的协议核验、15 个项目对比与真机迭代，可以给出清晰的产品定位：

> **Orbis 是「用手机 App 遥控电脑 Agent」，Mobile Bridge 是「用一个统一 App/网关管所有 AI 编程工具」；我们的 Codex Pocket 是「让浏览器成为官方 Codex Desktop 的平行镜像入口」——挂到公网后，任何设备打开浏览器就能接着桌面端的同一个会话干活，互不抢锁、模型同步，不用在电脑上装两套体系，也不用掏手机 App 账号。**

### 7.2 这个结论的论据支撑

| 对比维度 | Orbis | Mobile Bridge | codex-gateway / codex-webui | Codex Pocket |
| --- | --- | --- | --- | --- |
| 远程端主要载体 | 原生手机 App（需安装、扫码配对） | Web + 三端原生 App + 自有网关协议 | Web / PWA | **纯浏览器 Web（含手机/平板/桌面浏览器）** |
| 在电脑上运行的 Agent 体系 | Orbis Host + wrapper/shim | Python 网关 + 自有客户端连接池 | 远端 daemon/SSH 或自起单个 stdio 进程 | **官方 Codex Desktop 原生后端（仅加一层透明启动桥）** |
| 与桌面端正在用的会话关系 | 共享后端后 attach，非原生端仍受会话冲突提示约束 | 尽力 attach，部分 Desktop 持有会话释放不了，或需释放/重连 | gateway 撞锁降级只读；webui 跨进程撞锁 | **共享同一 `app-server` 进程，同线程同上下文平行订阅与续写，不 fork** |
| 历史与上下文来源 | App 自己维护的会话索引 | 网关聚合的各客户端会话 | 各自后端/远端守护进程会话 | **直接就是本机 Codex `~/.codex` 的真实历史与实时回合** |
| 模型设置一致性 | 需要轮询等待生效设置 | 支持模型设置 RPC | 重连时刷新设置 | **`thread/settings/updated` 实时同步；运行中改模型写入后续回合生效** |
| 国内无梯子公网访问 | 自建 Relay 或 LAN，非浏览器场景 | 支持 Quick Tunnel / VNT 等，云网页入口部分链路云端可见明文 | 官方推荐 Cloudflare Tunnel | **标准 HTTPS 反代本机 8787，Cloudflare Access + DPDNS 免费方案完整内置文档** |
| 不受信任设备临时使用 | 需要带自己的已配对手机 | 配对码可撤销，但原生体验围绕手机 App | 账号密码登录后权限很大、有效期长 | **浏览器即开即用、用完即退；近期路线图加入一次性链接 + 短时效会话** |

一句话概括：**别人要么在做一个“更强的远程遥控器”，要么在做一个“更大的 Agent 聚合平台”；Pocket 专注做一件事——把你桌面上那个已经登录好、跑着上下文的 Codex，原封不动地投射到任何一台设备的浏览器里。**

---

## 8. 可整合开源模块评估与开放路线图

调研的目的不仅是证明现有方案合理，也是为了发现还能补强的短板。本节结合竞品源码亮点与 npm 生态实测，评估下一批可以吸收进 Pocket 的模块。**以下内容为经评估的路线图建议；除明确标注“已上线”的项外，均尚未在本轮直接合入生产代码**，以避免未经充分测试的依赖破坏现有共享后端稳定性。

### 8.1 Pocket 当前功能缺口实测

- **Diff 展示简陋**：`public/app.js` 中 `fileChange` 目前只渲染为「文件更改」折叠块，展开是 `JSON.stringify(item)` 原文，且未消费 `turn/diff/updated` 事件。
- **代码块无语法高亮**：`public/markdown.js` 的 fence 仅做 HTML 转义与复制按钮（`markdown.bundle.js` 当前 45.2 KB gzip），没有 `eval`、内联样式或外链图片自动加载，XSS 面控制良好。
- **临时会话粒度粗**：登录态固定 30 天，没有一次性二维码/链接兑换短时效会话的能力。
- **缺少任务完成离线提醒**：页面关闭后无法收到“任务完成 / 等待审批”的系统级推送。

### 8.2 候选模块实测与分级结论

gzip 体积为用 Pocket 自带 esbuild 对浏览器 ESM 实际打包压缩测得；CSP 兼容性以 Pocket 现有 `script-src 'self'; style-src 'self'` 为准检验。

| 候选模块 | License / 版本快照 | 实测体积/成本 | 分级结论 | 核心理由与前置条件 |
| --- | --- | --- | --- | --- |
| **[diff2html](https://github.com/rtfpessoa/diff2html)** | MIT / 3.8.24 | JS 17.8 KB + CSS 3.1 KB（关闭内置高亮） | **建议近期接入** | 能把 Codex `fileChange.changes` 与 `turn/diff/updated` 渲染成真正的行内 diff。注意：Codex 裸 `@@` hunk 需补 `--- a/...` / `+++ b/...` 文件头再喂给它；实测 XSS 内容被转义；移动端强制 `line-by-line` 并限制单文件最大行数；纯 class 配色兼容 CSP。无需单装 `diff` 包（`diff2html` 已内置依赖）。 |
| **[highlight.js](https://github.com/highlightjs/highlight.js)**（core + 常用语言子集） | BSD-3-Clause / 11.13.0 | core + 16 语言约 25.2 KB gzip | **建议近期接入** | 输出仅 `<span class>`，无内联 `style`、无 `eval`，直接兼容现有 CSP。禁止全量导入（319 KB），按需打包 12–16 种常用语言并限制单块 ≤100 KB 防 ReDoS。 |
| **协议 Schema 校验（`codex app-server generate-json-schema` + [ajv](https://github.com/ajv-validator/ajv)）** | Apache-2.0 / ajv MIT 8.20.0 | ajv 仅服务端，不进浏览器包 | **建议近期接入** | `generate-json-schema` 输出 draft-07 Schema，与 ajv 原生兼容。用途有二：① CI/构建期对比协议字段快照，升级 Codex 时提前发现字段变更；② 服务端入站参数白名单校验（宽松处理后端下发的未知新增字段，避免误杀灰度新事件）。 |
| **一次性临时链接 + 二维码（[uqr](https://github.com/unjs/uqr)）** | MIT / 0.1.3 | 4.4 KB gzip，纯 JS 无依赖 | **建议近期接入** | 直接对标并超越 RMA 的 QR 访客体验，但保留完整审批能力：已登录设备生成一次性票据（服务端只存 SHA-256 摘要、2–5 分钟有效、核销即焚）；票据放 URL hash（`#t=...`）不进代理访问日志，页面 `history.replaceState` 清除后兑换；可签发 **8 小时或 1 天** 短时效会话，并提供“退出其他设备”按钮。 |
| **登录限流识别 `CF-Connecting-IP`**（自研小改动） | 自有代码 | 0 新依赖 | **建议立即修复（安全前置项）** | 仅在确认连接来自本机回环 `cloudflared` 时信任 `CF-Connecting-IP` 作为限流键，避免 Tunnel 下全员共享 `127.0.0.1` 导致一人试错全员 429。 |
| **[web-push](https://github.com/web-push-libs/web-push)**（Web Push + VAPID） | MPL-2.0 / 4.0.0 | 纯服务端依赖；需新增 `sw.js` | **列入路线图** | 桌面浏览器和 iOS 16.4+「添加到主屏幕」PWA 体验较好；通知文案只写「有任务/审批待处理」不带敏感路径，点击打开会话页，**绝不提供 URL 一键批准**。硬约束：国内 Android Chrome 推送底层依赖 FCM，无代理环境不可达——国内 Android 只能以页面在线 WebSocket 提醒 + 标题角标为主。 |
| **借鉴 [yunhaoli24/codex-gateway](https://github.com/yunhaoli24/codex-gateway) 的 `active-writer` 只读降级策略** | MIT（借鉴设计思路） | 无新依赖 | **列入路线图（仅用于非共享回退模式）** | 在 Pocket 未连上共享桥、退回私有后端时，如果用户打开一个正被其他进程写入的线程，不报错死磕，而是像 `codex-gateway` 的 `thread-open-service.ts` 一样降级为只读时间线并明确提示“只读预览，未抢占写锁”。共享模式下本就不需要此降级。 |
| **借鉴 [lezi-fun/codex-webui](https://github.com/lezi-fun/codex-webui) 的首屏分页与 RPC 最小化思想** | MIT（借鉴设计思路） | 无新依赖 | **列入路线图** | 长会话首屏只渲染最近若干轮、向上滚动再分页；复核 Pocket 暴露给前端的 WebSocket RPC 白名单，收紧与远程工作台无关的高权限接口。 |
| **[Shiki](https://github.com/shikijs/shiki)** | MIT / 4.8.2 | 单主题精简也约 125 KB gzip | **不建议接入** | 默认 `codeToHtml` 输出大量内联 `style="..."`，会被 Pocket 现有 `style-src 'self'` 直接拦截导致颜色失效；改用 token class 自建映射成本高且体积大，性价比不如 highlight.js。 |
| **[CodeMirror 6](https://github.com/codemirror/dev)**（`@codemirror/view`） | MIT | view 单包 81 KB gzip，完整包 124 KB | **不建议接入** | 它是可编辑代码编辑器，Pocket 当前只需要只读代码块高亮；底层 `style-mod` 在部分环境回退动态插入 `<style>`，与严格 CSP 冲突。 |
| **[ntfy](https://github.com/binwiederhier/ntfy)** | Apache-2.0（服务端） | 需额外运维 Go 服务与手机 App | **不建议接入** | 不是纯浏览器方案。国内 Android ROM 杀前台服务导致自托管 ntfy 延迟；iOS 受系统限制，自建 ntfy 即时推送仍需转发到境外 `ntfy.sh` 走 APNs，国内访问不稳定。 |
| **[node-pty](https://github.com/microsoft/node-pty) + [@xterm/xterm](https://github.com/xtermjs/xterm.js)** | MIT | xterm 约 88.6 KB gzip + 原生模块 | **不建议接入（尤其公网）** | 技术上 Windows ConPTY 可跑通，但安全上是决定性否决项：它给持有 Cookie 的远程访客一个**无沙箱、无 Codex 审批的本机用户 Shell**，与“在不受信任设备临时使用”直接冲突；还有 OSC 52 剪贴板劫持与原生编译回退风险。 |
| **[@openai/codex-sdk](https://www.npmjs.com/package/@openai/codex-sdk)** | Apache-2.0 / 0.180.0 | 拉入约 491 MB 原生 CLI 二进制 | **不建议接入** | 它是面向脚本编排的高层 `Codex`/`Thread` 封装（底层多为 `codex exec`），不开放 Pocket 需要的多路复用 `app-server` 订阅与审批路由，且会重复捆绑一套 Codex 二进制。 |

### 8.3 建议落地顺序

1. **第一梯队（安全与高频体验，零重型依赖）**：修复 Tunnel 下登录限流 IP 识别（待实施，见 `TODO.md`）；接入 `diff2html` 行内 diff 预览与按需 `highlight.js` 代码高亮（**两项均已合入并上线**，见下文实施记录）。
2. **第二梯队（临时访问体验闭环）**：`uqr` 一次性二维码/链接 + 8 小时/1 天短时效会话 + 会话设备管理页，让“公司电脑临时用一下”真正做到用完自动失效。
3. **第三梯队（健壮性与提醒）**：非共享模式下的只读降级保护、`generate-json-schema` + ajv 协议契约测试；在实测验证桌面与 iOS 主屏 PWA 到达率后再决定是否开启 `web-push`。

社区可以按仓库 `TODO.md` 中的公开清单认领上述任一项；任何新模块合入都必须满足 Pocket 的两条底线：**不引入内联脚本/样式绕过 CSP、不把无审批的本机执行能力暴露给网页 Cookie 持有者。**

---

## 9. 局限性与待验证项

为保持学术与工程严谨，以下事项本研究**尚未完成端到端实证**，不作为已证结论：

1. **Cloudflare 在国内不同运营商的真实可达率**：本机与部分网络环境已验证通过，但电信/联通/移动跨省份晚高峰的丢包与延迟未做大规模多点测量。部署指南因此同时提供自有 VPS 方案。
2. **Remodex 在 Windows 下 `\\.\pipe\codex-ipc` 的实际表现**：其源码含 Windows 命名管道分支，但官方服务脚本与文档以 macOS 为主；本次未在 Pocket 环境中实跑 Remodex。
3. **Desktop IPC 非公开契约的稳定性**：`codex-mobile-bridge` 源码专门校验 IPC stream 版本（v11/v13），说明该内部协议会随 Desktop 版本变动。相比之下 Pocket 的透明桥转发的是公开 `app-server` JSON-RPC 协议，但 `CODEX_CLI_PATH` 的补全参数仍需在 Desktop 大版本升级后例行回归。
4. **官方 `turn/start` 在活跃回合下的行为版本差异**：`openai/codex` HEAD 源码中 `turn/start` 内部调用 `start_or_steer_turn`，但不同已发布 CLI 版本行为可能不同。Pocket 网关显式判断 `activeTurns` 并调用 `turn/steer` 而不依赖该隐式行为，正是为了兼容旧版本。
5. **`uqr` 的实际集成效果**：一次性二维码/临时票据链接的体积与 CSP 兼容性已在临时目录打包验证，但尚未合入 Pocket 主界面。

### 版本实施注记（R35，2026-12-25）

本文第 8 节建议的 `diff2html` 行内 diff 预览与 `highlight.js` 按需语法高亮已完成工程化落地并通过完整回归：

- **协议与数据归一化（`public/diff.js`）**：同时支持单条 `fileChange.changes`、`item/fileChange/patchUpdated` 流式补丁更新，以及整回合聚合的 `turn/diff/updated`。实测协议中 `add`/`delete` 的 `diff` 为纯文件原文而非 unified diff，代码按行补 `+`/`-` 前缀并生成 `/dev/null` 头；`update` 的裸 `@@` hunk 自动补 `--- a/...` 与 `+++ b/...`（含 `move_path` 重命名）；无法归一化为合法 diff 的内容回退纯文本展示。单文件限 1,200 行、单补丁 512 KB、单次最多 40 个文件，防止大补丁卡死移动端。
- **渲染与按需加载（`public/markdown.js`）**：`diff2html.min.css` 与 `diff.bundle.js`（约 67.8 KB）仅在用户展开「文件更改」或收到聚合 diff 时动态加载；关闭 `diff2html` 内置的 `highlightCode` 与 `style` 内联样式，配色全部由浅/深色纯 class 样式表提供。代码块语言标签经 `^[A-Za-z0-9+#._-]{1,24}$` 白名单过滤后写入 `data-lang`。
- **按需语法高亮（`public/highlight.js`）**：使用 `highlight.js/lib/core` 注册 18 种常用语言（JS/TS/Python/Bash/PowerShell/JSON/CSS/XML/Markdown/Diff/SQL/Rust/C/C++/C#/Go/Java/YAML）与常用别名，打包为独立的 `highlight.bundle.js`（约 100.5 KB 原始大小）按需加载；单块超过 100,000 字符或未知语言直接回退纯转义文本。
- **安全与验证结果**：`diff2html` 输出与 `highlight.js` 输出均不含内联 `style`、`<script>` 或事件属性；`npm.cmd test`（173/173）、`npm.cmd run check`、`git diff --check` 及桌面/移动端隔离浏览器交互回归（`scripts/check-browser-interactions.mjs` 新增 `diff-and-code-highlight` 阶段，检查实际渲染出的 `.d2h-diff-table`、代码块 `.hljs-*` 高亮 span 和无内联样式）全部通过。

---

## 10. 结论

远程使用 Codex 的难点，从来不是“写一个网页聊天框”，而是**尊重官方运行时已经建立的进程边界、写锁模型和用户既有工作流**。

对 GitHub 上 15 个相关项目的源码调研表明：围绕 Codex 的远程方案大多走向两端——一端是绑定特定手机 App 与配对体系的遥控器，另一端是另起进程、聚合多套 Agent 的重型网关；直接给浏览器用的轻量实现，要么跨进程撞写锁，要么在安全和维护成本上不可持续。

Codex Pocket 的价值在于找到了一条中间且务实的工程路径：**不替换官方 Desktop、不逆向重实现云端私有协议、不解包篡改客户端 bundle，只在启动链加一层透明的 stdio ↔ WebSocket 桥，让浏览器与 Desktop、手机 App 共享同一个官方后端进程。** 在这个底座之上，Pocket 提供国内网络友好的 HTTPS 公网接入（Cloudflare Tunnel / Access + 免费或自有域名，或自有 VPS）、浏览器内联文件预览、原生 `/compact` 与技能面板、Claude 风格界面以及面向临时访问的安全加固路线。

对于“只想在离开电脑时，打开任何一个浏览器接着桌面上的 Codex 继续干活”的用户，这正是 Pocket 要解决、也已经跑通的核心问题。

---

## 附录 A：参考链接与实测索引

### 官方与主要竞品仓库
1. OpenAI Codex（协议与 writer lock 权威源码）：https://github.com/openai/codex （调研 HEAD `f8cc658`）
   - 写锁：`codex-rs/rollout/src/writer_lock.rs`
   - 生命周期/卸载：`codex-rs/app-server/src/request_processors/thread_lifecycle.rs`
   - Steer 与设置：`codex-rs/app-server-protocol/src/protocol/v2/turn.rs`、`app-server` 请求处理模块
   - 审批回调：`codex-rs/app-server/src/outgoing_message.rs`
   - Remote Control：`codex-rs/app-server-transport/src/transport/remote_control/`
2. WGooold/Orbis（透明桥思路来源 ADR-0022，MIT）：https://github.com/WGooold/Orbis （`4382389`）
3. try2love/codex-mobile-bridge（AGPL-3.0）：https://github.com/try2love/codex-mobile-bridge （`ae665c0`）
4. 0xcaff/codex-web（无 LICENSE 文件）：https://github.com/0xcaff/codex-web （`92156d1`）
5. Emanuele-web04/remodex：https://github.com/Emanuele-web04/remodex （`c06dcb1`）
6. morewebs/RMA：https://github.com/morewebs/RMA （`8be1391`）
7. yunhaoli24/codex-gateway：https://github.com/yunhaoli24/codex-gateway （`fa1cd2b`）
8. siteboon/claudecodeui：https://github.com/siteboon/claudecodeui （`fc003ea`）
9. liguobao/ds-harness-remote：https://github.com/liguobao/ds-harness-remote （`5d30327`）
10. lezi-fun/codex-webui：https://github.com/lezi-fun/codex-webui （`02ca1c7`）
11. nwverse/claude-codex：https://github.com/nwverse/claude-codex （`309b54a`）
12. sperictao/codex-pro-max：https://github.com/sperictao/codex-pro-max （`e0a17e9`）

### 部署与域名生态
- Cloudflare Tunnel / Zero Trust Access：https://www.cloudflare.com/products/tunnel/ 、https://www.cloudflare.com/zero-trust/products/access/
- DigitalPlat FreeDomain（DPDNS 免费二级域名）：https://dash.domain.digitalplat.org/
- diff2html：https://github.com/rtfpessoa/diff2html
- highlight.js：https://github.com/highlightjs/highlight.js
- ajv：https://github.com/ajv-validator/ajv
- uqr：https://github.com/unjs/uqr
- web-push：https://github.com/web-push-libs/web-push

## 附录 B：复现本项目基线验证的命令

在项目根目录执行（无需登录或发送模型请求）：

```powershell
npm.cmd run check
npm.cmd test
node scripts/check-browser-interactions.mjs
node scripts/check-browser-interactions.mjs --mobile
```

查看本机共享桥连接状态（不打印凭据）：

```powershell
Invoke-WebRequest -UseBasicParsing http://127.0.0.1:8787/health
Get-Content "$env:USERPROFILE\.codex\pocket-shared-bridge\bridge-endpoint.json"
```
