# Pip 桌面工作台

## macOS

支持 macOS 14 及以上。构建机需要 Xcode Command Line Tools、Node.js 22 及以上。应用内置已按 SHA-256 校验的 Node.js 24 运行时。使用机器需要已经登录的 Codex CLI，支持读取 Codex 或 ChatGPT 桌面版自带的 CLI。在项目目录运行：

```sh
npm ci
npm run desktop:mac
```

产物为 `dist/Pip.app`。可将它移入“应用程序”，双击进入工作台。窗口使用系统 WKWebView。Pip 默认监听本机，应用首次启动创建 `~/Documents/Pip Workspace`。在“Pip → 连接设置”中可选择局域网网卡、查看手机配对码、填写自建 HTTPS 中继地址及 Codex 可执行文件。保存后网页入口会重新连接。公网设备在“Pip → 远程设备”中扫码、核对数字、授权或撤销。

关闭窗口或退出界面后，后台继续处理已安排的工作。选择“Pip → 停止后台服务”可停止执行。更改 Codex 程序或替换应用前先停止后台，重新打开即可启动新版。后台日志和持久数据位于 `~/Library/Application Support/Pip/runtime`。自定义启动时可设置 `PIP_RUNTIME_DIR`、`PIP_WORKSPACE` 及 `PIP_PORT`。

本地构建使用 ad hoc 签名。对外分发时应使用发布者自己的 Developer ID 签名和公证。应用包含当前 CPU 架构的代码和图片依赖，需在相应架构构建。

## Windows

支持 Windows x64、.NET Framework 4.8 和 Microsoft Edge WebView2 Evergreen Runtime。开发机还需要 Node.js 22 及以上。在 PowerShell 的项目目录运行：

```powershell
npm ci
.\desktop\package.ps1
```

安装 `dist\Pip-Setup.exe` 后，从开始菜单打开 Pip。安装程序包含后台需要的 Node.js 和依赖。电脑需要安装并登录 Codex，可在连接设置里指定程序位置。开发时也可以运行 `.\desktop\build.ps1` 后双击项目根目录的 `Pip.exe`。首次构建会从 NuGet 取得固定版本的 WebView2 SDK，并验证 SHA-256。

工作台使用内嵌 WebView2。菜单“Pip → 连接设置与设备”保留局域网与远程控制面板，可查看配对码、更换网卡、设置自建中继、批准及撤销远程设备、打开或重启共享 Codex。桌面程序通过本机命名管道取得登录会话，在手机上仍须配对。关闭工作台后可从托盘再次打开；安装目录的 `.\stop.ps1 -SharedBackend` 可停止后台。升级前退出桌面界面并停止后台。

## 迁移

旧服务和 Pip 使用同一默认端口 8765。在切换前完成活动任务，退出旧服务，再从旧运行目录导入持久状态。Windows 安装版提供 `runtime\node.exe scripts\import-link.mjs --from "<旧安装路径>"`，macOS 应用内的工具位于 `Pip.app/Contents/Resources/service/scripts/import-link.mjs`。已有冲突会单独报告。自建中继服务器的网页资源也需随工作台升级，部署步骤见 [自建中继](self-host-relay.md)。
