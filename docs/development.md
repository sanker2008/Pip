# Pip 开发与会话验证

## 本地启动

安装 Node.js 22 或以上，并在运行 Pip 的用户环境中安装、登录要测试的执行引擎。Antigravity 可用 `agy acp --login` 登录。运行完整测试需要 PATH 中有 `openssl`，Windows 可以临时把 Git for Windows 自带的 OpenSSL 所在目录加入当前终端的 PATH。

```sh
npm ci
npm run check
npm test
npm start -- --host 127.0.0.1 --port 18766 --workspace .
```

打开终端显示的实际监听地址，用终端显示的八位配对码连接。调试已有安装时，给源码实例设置独立的 `PIP_RUNTIME_DIR`，并选用空闲端口与临时项目目录。独立运行目录保存 Pip 的状态。两套引擎仍使用当前系统用户的登录状态，会写入各自的测试会话。桌面构建、共享 Codex 入口和系统要求见[桌面工作台](desktop.md)。

## 会话与任务经过哪些模块

| 环节 | 入口与职责 |
| --- | --- |
| 会话页面 | [`web/app.js`](../web/app.js) 根据当前引擎加载列表。会话内用 SSE 接收完整运行状态和增量补丁。草稿按会话 ID 保存，页面刷新后可恢复。 |
| HTTP 路由 | [`server.mjs`](../server.mjs) 负责服务装配、来源检查、认证和本机控制。认证后分别进入[会话与项目路由](../lib/thread-routes.mjs)或[工作台与交付文件路由](../lib/workbench-routes.mjs)。请求体解析、大小限制和响应压缩由 [http-json](../lib/http-json.mjs) 处理。 |
| 引擎选择 | [Engines](../lib/engines.mjs) 统一会话列表、项目和执行器选择。`/api/threads` 和 `/api/projects` 未指定引擎时使用 Codex；未知引擎不回退。带会话 ID 的操作与 `/api/events` 按 ID 路由，Antigravity ID 带 `agy-` 前缀。 |
| 会话实时事件 | [`RunEvents`](../lib/run-events.mjs) 管理 SSE 连接、心跳、背压和引擎订阅。相同会话共享跟踪，每个连接独立保存权限过滤后的快照。消息删除或重排时发送完整 `run`；最后一个连接断开时释放跟踪。 |
| 头像资源 | [`avatar-catalog.js`](../web/avatar-catalog.js) 只定义共享路径和背景校验，不依赖 DOM 或翻译模块。网关与中继按目录提供资源，后端统一通过 [`readPreset`](../lib/avatar-assets.mjs) 异步读取白名单内的文件。 |
| Codex | [`lib/conversations.mjs`](../lib/conversations.mjs) 通过 [`lib/codex.mjs`](../lib/codex.mjs) 接入共享 App Server。App Server 管理会话、项目与历史。正在生成时，实时运行状态与分页历史分别读取，首轮历史尚未写入时仍可接收 SSE。 |
| Antigravity | [`lib/agy-acp.mjs`](../lib/agy-acp.mjs) 启动官方 `agy acp` 并经标准输入输出交换 JSON-RPC。[`lib/agy-conversations.mjs`](../lib/agy-conversations.mjs) 保存 Pip 会话与 ACP 会话 ID 的对应关系。重启后优先用 `session/resume`，根据 CLI 声明的能力也可用 `session/load`。模型和图片能力取自 ACP，权限选择仅在 Pip 本机桌面会话中提供。 |
| 工作台 | [Workbench](../lib/workbench.mjs) 负责会话绑定、请求分发及快照。[Bot 管理](../lib/workbench-bots.mjs) 处理资料与跨设备版本合并；[群聊协调](../lib/workbench-rooms.mjs) 处理分工、追问、总结与上下文。 |
| Bot 派工 | [调度器](../lib/workbench-scheduler.mjs) 管理排队、并发、派发和恢复。重启后按轮次 ID 或客户端消息 ID 对账，不自动重发。已确认的轮次需连续两次完整遍历都找不到才标记中断；临时读取错误不计作缺失。附件无法读取时不提交残缺的任务。 |
| 持久化 | [WorkbenchState](../lib/workbench-state.mjs) 保留 v1 格式。普通编辑和同步合并都先刷写临时文件、原子替换，再更新内存。写入失败不发布新状态，关闭后拒绝迟到的提交。损坏的数据不会自动清空或回滚到可能重复派发任务的旧快照。 |
| Bot 同步 | [`lib/bot-sync.mjs`](../lib/bot-sync.mjs) 使用本地同步密钥派生凭据和 AES-256-GCM 密钥，仅同步 Bot 身份、勾选技能、头像和 `scope: "bot"` 通用记忆到自建中继的 `/link/sync/<vaultId>` 端点（[`relay/server.mjs`](../relay/server.mjs)）。 |
| 桌面交接 | [Pip Desktop Sidecar](../integrations/antigravity-sidecar/README.md) 将首条消息交给绑定的 Antigravity 桌面项目，之后在 Antigravity 桌面续聊。该入口与 Pip 内的 ACP 会话各自维护。 |

默认源码运行目录为 `.runtime/`。`workbench-<port>.json` 保存 Bot、项目绑定、安排与运行记录；`bot-memory-<port>.json` 保存长期记忆与工作履历；`bot-sync-<port>.json` 保存端到端同步状态；`agy-projects-<port>.json` 和 `agy-threads-<port>.json` 分别保存 Pip 的 Antigravity 项目及历史。保留同一运行目录和端口，便于重启后读取原记录。

## 用真实引擎复测

1. 从浏览器配对，打开「会话」，在 Codex 下新建测试会话。给出短提示，只要求返回一段固定文本。确认生成时有状态变化，回复出现在对话中，刷新后还能读到。用新会话再测一次，在运行中刷新页面，确认首轮历史尚未写入时页面仍可打开。
2. 在「Bot 团队」建立 Antigravity Bot，绑定临时项目目录，提交立即执行的任务。确认「运行记录」收到结果，并能打开该任务对应的项目会话。切到「会话 → Antigravity」也应看到该会话。
3. 给两条会话分别输入不同草稿。切换引擎并重开原会话，检查草稿是否各自恢复。再重启 Pip 后台，保持相同运行目录和端口，在两条原会话里各发一条短消息，确认历史和新回复都在同一条会话中。
4. 在两套引擎各起一条测试消息，生成过程中点击「停止本轮」，确认状态离开执行中，并读回保存的中断状态。Codex 还可在测试会话验证重命名、归档和从归档恢复。
5. 如需验证桌面交接，先用 `agy plugin validate ./integrations/antigravity-sidecar --strict` 校验插件，再按[安装说明](../integrations/antigravity-sidecar/README.md)启用并绑定测试项目。确认 Pip 显示已连接，提交首条消息后到目标项目确认实际创建的会话。

提交已返回成功时，仍需核对最终状态及实际回复。Codex 的模型列表由 App Server 提供，某个模型能出现在列表中，实际调用仍取决于本机配置的供应商。遇到供应商 503，可选已实测能出回复的模型，在原会话复测。Antigravity 的已保存历史可从 Pip 回读，续聊仍取决于原 ACP 会话可恢复。

## 2026 年 12 月 2 日验证记录

| 范围 | 结果 |
| --- | --- |
| Windows 真实引擎 | Codex 和 Antigravity 都完成了首次回复、流式更新、停止和中断状态回读。重启后台后，两条原会话继续收到新回复。Codex 重命名、归档和恢复通过。Antigravity Bot 任务结果关联到原项目会话。 |
| 浏览器 | 独立 Playwright 会话验证配对、引擎切换、草稿隔离、续聊及刷新回读，覆盖 1440 和 390 像素宽度。 |
| 自动化与构建 | `npm run check` 通过。`npm test` 有 38 项通过，Windows 跳过 1 项 Unix socket 测试。局域网和配对 HTTPS 中继回归通过。Windows 桌面构建和下载目标测试通过。 |
| 兼容性发现 | 修复了 Windows 的命令行启动找不到已安装 Codex，以及 Codex 首轮生成期间读取历史返回 502。本机 Codex 供应商对 `gpt-5.4-mini` 返回 503，换用可用模型后在原会话续聊成功。 |
| 待实机验证 | Antigravity Sidecar 通过官方 CLI 严格校验与本地自动化，本机桌面交接当时未连接。macOS WKWebView、真实手机和 Antigravity 桌面权限交互仍待实机验证。 |

## 2026 年 12 月 3 日 Bot 记忆验证记录

本次实现每个 Bot 独立保存、自动提炼和复用经验，支持用户修正、删除及导入导出。使用入口、数据格式和能力边界见 [Bot 记忆与成长](bot-memory.md)。

| 范围 | 结果 |
| --- | --- |
| 自动化 | `npm run check` 检查 66 个 JavaScript 源文件通过。`npm test` 共 86 项，85 项通过、1 项 Windows 不适用的 Unix socket 测试跳过、0 项失败；后续局域网及配对 HTTPS 中继测试通过，覆盖新增页面模块传输和记忆 API。 |
| 浏览器 | 独立 Chromium 加载实际记忆界面模块，使用模拟 API 验证查看、修正、删除、JSON 导入导出、项目映射、离线提示、异步请求隔离及 320/390 像素深色布局，无页面错误。该检查不等于真实后端的完整浏览器联调。 |
| Codex 真实引擎 | 使用 `gpt-6.1-sol`，首轮教会“蓝莓协议＝先列两条检查项，再给结论”，自动保存 1 条记忆。重新从磁盘加载记忆并通过工作台创建全新会话后，不重述协议，新会话仍按两条检查项及结论回答，并明确没有执行检查、状态待检查。测试会话已归档，客户端已关闭。 |
| Antigravity 真实引擎 | 使用 `gemini-4-neon`，首轮自动保存“纸鹤约定”。关闭客户端并重新加载记忆后，第二个全新 ACP 会话通过 Pip 注入的记忆正确采用两条检查项及结论格式，明确缺少实际检查依据。共两次真实请求，测试客户端已关闭。 |
| 生效范围 | 已完成源码和隔离测试；未替换已安装客户端、未重启现有服务。运行更新后的版本才会启用本次功能。跨设备迁移通过 JSON 导入导出完成，自动网络同步尚未实现。 |

真实引擎测试记录保存在本地忽略目录 `.runtime/memory-live-1796271720563/result.json` 与 `.runtime/memory-agy-live-1796271997531/result.json`。测试使用独立工作目录与新会话，未操作现有用户会话或安装版服务。
