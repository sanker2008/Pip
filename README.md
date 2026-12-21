# Pip

Pip 是一个本地运行的 Bot 工作台。你可以给编剧、美术等角色选择执行引擎并填写工作说明，在不同项目里安排工作，回到原会话继续修改，也可以用自己的已配对手机查看进度和交付文件。

## 启动

在 Mac 上安装 Node.js 22+、Xcode Command Line Tools，并在选用的执行引擎中登录。进入项目目录运行：

```sh
npm ci
npm run desktop:mac
```

该命令构建并打开 `dist/Pip.app`。Windows x64 可以在 PowerShell 里运行 `npm ci` 和 `.\desktop\package.ps1`，然后安装 `dist\Pip-Setup.exe`。桌面窗口直接进入 Bot 工作台。平台要求、远程设备设置和后台服务管理见[桌面使用说明](docs/desktop.md)。

仅从浏览器使用时，在工作电脑上运行：

```sh
npm ci
npm start -- --workspace "/path/to/your/project"
```

打开终端显示的地址，输入本机的 8 位一次性配对码（每次成功配对后自动轮换，最多保留 5 个本人设备会话）。默认监听 `127.0.0.1:8765`。同一局域网的手机可以在桌面连接设置中点击「开启局域网配对」后扫码配对；终端启动时也可传入 `--host <本机局域网 IPv4>`。

## 用 Tailscale 跨网配对

在电脑和手机上安装 Tailscale，连接到同一个 tailnet。在 Pip 桌面端打开「设置 → 连接 → Tailscale 配对」，点击「允许 Tailscale 访问」。手机扫描二维码或打开显示的地址，输入 8 位配对码即可访问。此方式无需配置公网中继。使用自定义 Tailscale 访问策略时，请允许手机访问页面显示的电脑地址和 TCP 端口。

开关默认关闭，开启后会记住选择。电脑的 Tailscale 暂时离线时，Pip 会等待网络恢复。局域网、中继和 Tailscale 可以同时使用，关闭 Tailscale 入口只会断开通过该入口建立的连接。

## 分派工作

在「设置 → 常规 → 界面语言」选择简体中文或 English。首次配对也可以切换语言。每台设备分别记住选择，已有伙伴、任务和聊天内容保留原文。

1. 在「Bot 团队」创建角色，选择 Codex 或 Antigravity 并填写工作说明。Codex Bot 的模型和技能来自本机 Codex；Antigravity Bot 使用本机 Antigravity 技能，会话提供可选模型。
2. 打开 Bot，绑定已有项目，或添加一个包含多个本地目录的新项目。「项目会话」中可以按目录安排工作、打开会话。不同 Bot 和工作目录分别维护自己的会话。
3. 填写交付要求，选择立即、指定时间或每日执行。立即提交后会打开本次运行。每日计划跟随工作电脑的时区。关闭工作台窗口后，后台进程会继续执行。电脑休眠或关机期间错过的每日计划在恢复后补执行一次。
4. 在「运行记录」查看进度和下载交付，也可以回同一 Bot 会话继续修改。手机已有运行记录时默认打开这一页。让 Bot 在回复中用 Markdown 链接列出生成的文件，Pip 可以把项目目录中的剧本、图片等交付给桌面或手机。文件留在执行机器，移动或删除原文件会影响下载。

「会话」可以切换 Codex 和 Antigravity。Pip 的 Codex 会话通过官方支持的 `codex app-server --listen stdio://` 协议在本地按需连接，支持续聊、实时回复、发送和停止、模型切换、重命名、归档和恢复，以及收发图片。Windows 与 macOS 的桌面控制默认采用原生独立运行时启动官方 Codex 桌面应用。WSL 工作区按已绑定项目按需唤醒（或通过 `PIP_ENABLE_WSL=1` / 连接设置开启全量发现）。

## Bot 记忆

Bot 会在通过 Pip 完成工作和续聊时提炼有来源的经验、新知识与用户要求，下次任务按项目读取相关记忆。重启或新建会话后仍可接续。伙伴详情中的「记忆与成长」可查看来源、修正、删除，以及导入导出记忆；自动总结会标明待验证，不把完成次数当成熟练程度。使用方法、迁移和当前边界见 [Bot 记忆与成长](docs/bot-memory.md)。

## Bot 同步

多台电脑可以通过自建 HTTPS 中继端到端加密同步「Bot 本身」：**名称、执行引擎与模型、工作说明、勾选的技能清单、头像/配色，以及不绑定项目的通用记忆（`scope: "bot"`）**；各台电脑上的本地项目绑定、对话线程、群聊、定时计划、运行记录与项目记忆互不覆盖。如果某台电脑尚未安装 Bot 已勾选的技能，Pip 会保留该勾选项并在详情与编辑页标为「本机未安装」。

配置自建中继后，在一台电脑的「设置 → Bot 同步」点击「创建新同步组」生成 `pip-sync-v1-...` 同步密钥，在另一台电脑粘贴同一密钥点击「加入并同步」即可。同步数据在客户端用该密钥派生密钥压缩并经 AES-256-GCM 加密后上传，中继仅存储密文。详细原理、冲突合并与排查见 [Bot 同步](docs/bot-sync.md)。

## Antigravity

**在 Pip 派工和续聊。** 在工作电脑上安装 Google 官方 Antigravity CLI，用 `agy acp --login` 完成官方登录。在 Pip 创建 Antigravity Bot，选择工作目录，提交第一项工作。Pip 通过本机 `agy acp` 使用公开协议处理会话和工作安排。模型和图片能力由当前 ACP 会话提供。若 Antigravity 请求权限，需在 Pip 桌面原会话中逐次批准或拒绝。

**交到 Antigravity 桌面。** [安装并启用 Pip Desktop Sidecar](integrations/antigravity-sidecar/README.md)，在 Antigravity 绑定目标项目。Pip 桌面中的「在 Antigravity 桌面新建会话」提交首条消息，后续在 Antigravity 桌面查看和继续。Sidecar 项目绑定和 Pip ACP 项目分别设置。

Pip 以开源个人工作台方式接入本机未修改的官方运行时：Google 与 OpenAI 登录、模型权限和配额分别由官方 Antigravity CLI 与 Codex CLI 管理，工作台的已配对设备（限最多 5 台）仅供当前登录账户本人使用，严禁多人共用或转售个人订阅权益。按 [Google Antigravity 附加条款](https://antigravity.google/terms)第 6 条，受支持的集成直接运行官方 Antigravity 并通过 [ACP](https://antigravity.google/docs/cli/acp/) 或官方扩展接口交互；按 OpenAI `codex app-server` 开发者规范，`app-server` 内置认证仅限本地或开源应用由账户本人使用，不得用于商业收费或托管云服务。

## 远程与持久数据

Pip 自带局域网入口、HTTPS 中继、设备配对和撤销，以及远程启动或重启 Codex 的控制。公网中继需要自己部署，部署和升级见[自建中继](docs/self-host-relay.md)。

命令行服务默认使用仓库的 `.runtime/`；Mac 桌面默认使用 `~/Library/Application Support/Pip/runtime`。已有 Codex 会话保存在本机 Codex 存储中。升级自建中继时，请同步升级中继的服务和网页资源，保留原域名、设备身份与签名密钥。

## 开发和验证

后端和中继使用 Node.js。Bot、工作安排和运行记录由本机后台进程持久化。网页工作台由桌面和手机共用；Windows 使用 WebView2，macOS 使用 WKWebView。

```sh
npm ci
npm run check
npm test
```

自动化覆盖 Bot 和项目绑定、定时调度和恢复、产出下载、图片传输，以及设备授权与撤销。Windows 构建流程还会实际安装程序并打开桌面工作台。会话架构、真实引擎的复测步骤和最近一次验证结果见[开发与会话验证](docs/development.md)。
