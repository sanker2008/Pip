# Pip Desktop for Antigravity

Pip Desktop 是 Antigravity 的可选 Sidecar。它把 Pip 的第一条消息提交到你在 Antigravity 桌面版中选定的项目。会话创建和后续操作由 Antigravity 管理。

## 安装与启用

1. 安装 Antigravity 桌面版（建议 2.39 及以上版本），并确认启动它的用户环境可以在 `PATH` 找到 Node.js 22 或以上。
2. 可先在 Pip 仓库根目录用 Antigravity CLI 验证，再使用官方插件命令安装到全局插件目录（`~/.gemini/config/plugins/`）：

   ```powershell
   agy plugin validate .\integrations\antigravity-sidecar --strict
   agy plugin install .\integrations\antigravity-sidecar
   ```

3. 打开 Antigravity 桌面版，在左侧栏点击 **Plugins**（旧版显示为 **Customizations**）→ **Installed**，找到已安装的 **Pip Desktop** 插件。
4. 点击 **Pip Desktop** 右侧菜单（**⋮**）并选择 **Enable**，按照 Antigravity 官方权限审查弹窗确认启用。插件内置的 Sidecar（`pip-desktop/bridge`）会自动跟随插件启用状态运行，并由 Antigravity 自动创建和绑定专属项目（无需、也不建议手动直接编辑 `~/.gemini/config/config.json` 跳过审查弹窗）。
5. 如需将 Sidecar 会话路由到指定的已有项目 ID，可在插件启用后按官方 [Sidecars 文档](https://antigravity.google/docs/sidecars/) 检查对应项目的 `projectId` 绑定；再回到 Pip 查看桌面插件连接状态，提交首条消息后即可在绑定的 Antigravity 项目中查看会话。

官方文档见 [Sidecars](https://antigravity.google/docs/sidecars/)、[创建插件](https://antigravity.google/docs/build-plugins/)、[安装插件](https://antigravity.google/docs/plugins/)。

## 行为

- Sidecar 使用 Antigravity 自动提供的 `agentapi new-conversation` 命令，并由 Antigravity 按已绑定项目路由。Pip 的提交结果只表示命令完成，无会话 ID 或自动关联的运行记录。
- Sidecar 使用 Antigravity 分配的数据目录（`ANTIGRAVITY_EXECUTABLE_DATA_DIR`），只向同一台电脑的回环地址 `127.0.0.1` 发布临时端口并校验随机密钥与请求头。关闭插件后旧连接失效，再启用时会生成新的连接凭据。
- 在 Antigravity 桌面版的 **Plugins → Installed** 中停用 **Pip Desktop** 插件即可停止接收新请求；已创建的会话继续保存在 Antigravity 中。

独立测试使用临时目录和模拟提交，从 Pip 仓库根目录运行 `node --test integrations/antigravity-sidecar/bridge.test.mjs`。
