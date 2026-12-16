# Pip 桌面工作台

## macOS

支持 macOS 14 及以上。构建机需要 Xcode Command Line Tools、Node.js 22 及以上。应用内置已按 SHA-256 校验的 Node.js 24 运行时。使用机器需要安装并登录所选引擎的 CLI。Codex 支持读取 Codex 或 ChatGPT 桌面版自带的 CLI。在项目目录运行：

```sh
npm ci
npm run desktop:mac
```

产物为 `dist/Pip.app`。可将它移入“应用程序”，双击进入工作台。窗口使用系统 WKWebView。Pip 默认监听本机，应用首次启动创建 `~/Documents/Pip Workspace`。在「设置 → 连接」点击「开启局域网配对」，Pip 会自动选择网络并显示二维码和配对码。同一页可配置 HTTPS 中继或填写 Codex 可执行文件。公网设备可在「设置 → 远程设备」扫码配对、核对数字、修改备注或撤销授权。配置好 HTTPS 中继后，可在「设置 → Bot 同步」创建或加入端到端加密同步组，在多台电脑之间同步 Bot 身份、勾选技能和通用记忆。Pip 菜单会直接切换到相应页面。

关闭窗口或退出界面后，后台继续处理已安排的工作。选择“Pip → 停止后台服务”可停止执行。更改 Codex 程序或替换应用前先停止后台，重新打开即可启动新版。后台日志和持久数据位于 `~/Library/Application Support/Pip/runtime`。自定义启动时可设置 `PIP_RUNTIME_DIR`、`PIP_WORKSPACE` 及 `PIP_PORT`。

本地构建使用 ad hoc 签名。对外分发时应使用发布者自己的 Developer ID 签名和公证。应用包含当前 CPU 架构的代码和图片依赖，需在相应架构构建。

## Windows

右键 Pip 托盘图标，勾选「任务提醒」（默认关闭）。托盘程序和本机后台运行时，即使工作台窗口已隐藏，也可接收任务完成、失败和等待授权的 Windows 通知。单条点击进入运行详情，多条同时到达时打开运行列表。通知不展示任务正文、文件路径或授权内容。开启前的提醒不会补发。系统勿扰模式可能隐藏弹窗；此功能不向手机推送。

支持 Windows x64、.NET Framework 4.8 和 Microsoft Edge WebView2 Evergreen Runtime。开发机还需要 Node.js 22 及以上。在 PowerShell 的项目目录运行：

```powershell
npm ci
.\desktop\package.ps1
```

安装 `dist\Pip-Setup.exe` 后，从开始菜单打开 Pip。安装程序包含后台需要的 Node.js 和依赖。使用 Codex Bot 时，可以在连接设置里指定 Codex 程序位置。使用 Antigravity Bot 时，在本机安装官方 Antigravity CLI 并运行 `agy acp --login`。开发时也可以运行 `.\desktop\build.ps1` 后双击项目根目录的 `Pip.exe`。首次构建会从 NuGet 取得固定版本的 WebView2 SDK，并验证 SHA-256。

工作台使用内嵌 WebView2。「设置 → 常规」可设置 Windows 登录启动并重启 Codex 桌面。Codex 未运行时，「重启 Codex」会启动它。工作台通过 Windows 原生入口打开 Codex 桌面，由 Codex 自己启动桌面运行时。需要让桌面和 Pip 实时共享同一个 App Server 时，可以在安装目录显式运行 `.\open-desktop.ps1`，共享模式依赖 Pip 后台，桌面专用工具可能受限。

「设置 → 连接 → 开启局域网配对」会自动选网络并显示二维码和配对码。「设置 → 远程设备」可配对、修改备注或撤销授权。「设置 → Bot 同步」可在配置 HTTPS 中继后跨电脑同步 Bot 身份、勾选技能和通用记忆。右键点击 Pip 托盘图标可进入连接设置或重新连接工作台。桌面程序通过本机命名管道取得登录会话，在手机上仍须配对。关闭工作台后可从托盘再次打开，安装目录的 `.\stop.ps1 -SharedBackend` 可停止后台。升级前退出桌面界面并停止后台。

Windows 和 macOS 默认使用 8765。端口被其他进程占用时，Pip 会自动选择可用端口，二维码会指向实际的配对地址。自建中继服务器的网页资源需随工作台升级，部署步骤见 [自建中继](self-host-relay.md)。
