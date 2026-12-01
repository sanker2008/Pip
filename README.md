# Pip

Pip 是一个本地运行的 Bot 工作台。你可以给编剧、美术等角色分别配置模型、技能和工作说明，在不同项目里安排工作，回到原会话继续修改，也可以用已配对的手机查看进度和交付文件。

## 启动

在 Mac 上安装 Node.js 22+、Xcode Command Line Tools，并登录 Codex。进入项目目录运行：

```sh
npm ci
npm run desktop:mac
```

该命令构建并打开 `dist/Pip.app`。Windows x64 可以在 PowerShell 里运行 `npm ci` 和 `.\desktop\package.ps1`，然后安装 `dist\Pip-Setup.exe`。桌面窗口直接进入 Bot 工作台。平台要求、远程设备设置和后台服务管理见[桌面使用说明](docs/desktop.md)。

仅从浏览器使用时，可在已安装并登录 Codex 的电脑上运行：

```sh
npm ci
npm start -- --workspace "/path/to/your/project"
```

打开终端显示的地址，输入本机的 8 位配对码。默认监听 `127.0.0.1:8765`。同一局域网的手机可以在桌面连接设置中选择网卡后配对；终端启动时也可传入 `--host <本机局域网 IPv4>`。

## 分派工作

1. 在「Bot 团队」创建角色，为它选择模型、启用的技能并填写工作说明。模型和技能来自本机 Codex 的可用目录。
2. 打开 Bot，绑定已有项目，或添加一个包含多个本地目录的新项目。不同 Bot 和项目工作目录分别维护自己的会话。
3. 在「工作安排」填写交付要求，选择立即、指定时间或每日执行。每日计划跟随工作电脑的时区。关闭工作台窗口后，后台进程会继续执行。电脑休眠或关机期间错过的每日计划在恢复后补执行一次。
4. 在「运行记录」查看状态、回复和交付文件，或打开完整会话继续修改。让 Bot 在回复中用 Markdown 链接列出生成的文件，Pip 可以把项目目录中的剧本、图片等交付给桌面或手机。文件留在执行机器，移动或删除原文件会影响下载。

「Codex 会话」也可以直接进入普通会话。支持原会话续聊、实时回复、追加和停止、模型切换、重命名、归档和恢复，以及收发图片。共享桌面连接使用同一个 Codex App Server。需要额外交互或权限的任务应在 Codex 桌面处理。

## 远程与迁移

Pip 自带局域网入口、HTTPS 中继、设备配对和撤销，以及远程启动或重启 Codex 的控制。公网中继需要自己部署，部署和升级见[自建中继](docs/self-host-relay.md)。

从 Codex Link 切换时，先结束正在运行的工作并停止旧服务。在首次启动 Pip 前，可用迁移工具导入同一端口的持久数据：

```sh
npm run import:link -- --from "/path/to/codex-link" --to "/path/to/pip/runtime" --port 8765
```

命令行服务默认使用仓库的 `.runtime/`；Mac 桌面默认使用 `~/Library/Application Support/Pip/runtime`。已有 Codex 会话保存在原用户的 Codex 存储中。要继续使用已授权手机的公网入口，请升级中继的服务和网页资源，保留原域名、设备身份、签名密钥。局域网连接还需保持原主机地址和端口。迁移工具会报告冲突，原安装仍保留。

## 开发和验证

后端和中继使用 Node.js。Bot、工作安排和运行记录由本机后台进程持久化。网页工作台由桌面和手机共用；Windows 使用 WebView2，macOS 使用 WKWebView。

```sh
npm ci
npm run check
npm test
```

自动化覆盖 Bot 和项目绑定、定时调度和恢复、产出下载、图片传输，以及设备授权与撤销。Windows 构建流程还会实际安装程序并打开桌面工作台。共享会话和远程连接基于 Codex Link 的实现。
