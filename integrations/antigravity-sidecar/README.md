# Pip Desktop for Antigravity

Pip Desktop 是 Antigravity 的可选 Sidecar。它把 Pip 的第一条消息提交到你在 Antigravity 桌面版中选定的项目。会话创建和后续操作由 Antigravity 管理。

## 安装与启用

1. 安装 Antigravity 桌面版，并确认启动它的用户环境可以在 `PATH` 找到 Node.js 22 或以上。
2. 可先在 Pip 仓库根目录用 Antigravity CLI 验证，再使用官方插件命令安装。

   ```powershell
   agy plugin validate .\integrations\antigravity-sidecar --strict
   agy plugin install .\integrations\antigravity-sidecar
   ```

3. 打开 Antigravity 桌面版，在 **Customizations → Installed** 检查已安装的 Pip Desktop 插件。
4. 为 `pip-desktop/bridge` 选定 Antigravity 项目并显式启用。Google 文档中的配置入口是 `~/.gemini/config/config.json`，在已有的 `sidecars` 对象中添加以下条目，保留该对象的其他条目。`projectId` 是 Antigravity 项目的 ID。

   ```json
   "pip-desktop/bridge": {
     "enabled": true,
     "projectId": "<Antigravity 项目 ID>"
   }
   ```

5. 打开 Antigravity 桌面版，再回到 Pip 查看桌面插件的连接状态。输入首条消息并提交后，到绑定的 Antigravity 项目中查看会话。

官方文档见 [Sidecars](https://antigravity.google/docs/sidecars/)、[创建插件](https://antigravity.google/docs/build-plugins/)、[安装插件](https://antigravity.google/docs/plugins/)。

## 行为

- Sidecar 使用 Antigravity 自动提供的 `agentapi new-conversation` 命令，并由 Antigravity 按已绑定项目路由。Pip 的提交结果只表示命令完成，无会话 ID 或自动关联的运行记录。
- Sidecar 使用 Antigravity 分配的数据目录，只向同一台电脑的回环地址发布临时端口。关闭 Sidecar 后旧连接失效，再启用时会生成新的连接凭据。
- 将 `pip-desktop/bridge` 的 `enabled` 设为 `false` 并重启 Antigravity 桌面版，即可停止接收新请求。会话继续保存在 Antigravity 中。

独立测试使用临时目录和模拟提交，从 Pip 仓库根目录运行 `node --test integrations/antigravity-sidecar/bridge.test.mjs`。
