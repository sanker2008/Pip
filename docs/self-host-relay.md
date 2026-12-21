# 自建 HTTPS 中继

有多台电脑时，点「查看任务概览」按需获取各台的执行、排队和等待授权数量。三类互不重复。每次点击每台只请求一次 `GET /api/workbench/activity`，最多并发三台，单次超时 5 秒。按钮时间表示最近一次查询结束时间，不自动刷新。旧版电脑需更新后台，概览不会回退到下载完整的工作台记录。

同一浏览器在同一个中继域名下分别扫码配对多台电脑后，可在「设置 → 常规 → 切换电脑」进入另一台工作台。当前电脑离线时，也能从连接页切换。名称后的六位编号用于区分同名电脑。列表仅在该浏览器中保存电脑名称与中继路径标识，不保存密钥；每台电脑独立验证配对。选择「从列表移除」只隐藏快捷入口，不会撤销授权。撤销请在目标电脑的「设置 → 远程设备」操作。升级时需同步更新中继静态文件与路由。

手机浏览器通过自建中继连接运行 Pip 的电脑。Codex 和登录状态留在工作电脑，服务器只运行 Pip 中继和 HTTPS 反向代理。部署者使用自己的域名，访问流量走自己的服务器。

下面以使用 systemd 的 Ubuntu 服务器为例。把命令和配置中的 `relay.example.com` 换成自己的域名。建议使用独立子域名，因为桌面端填写的是 HTTPS 根地址。

## 1. 准备域名和服务器

- 给域名设置指向服务器公网 IPv4 的 A 记录。若同时使用 AAAA 记录，确认服务器的 IPv6 可达，并给下方 Nginx 配置加上 `listen [::]:80;`。
- 云安全组和系统防火墙开放 TCP `80` 和 `443`。保留已有的 SSH 管理规则。中继默认端口 `18776` 仅供本机 Nginx 使用。
- 在服务器安装 Node.js 22 或更新版本及 npm，确认 `command -v node`、`node --version` 和 `npm --version`。准备一个系统服务用户可执行的 Node.js 路径，例如 `/usr/bin/node`。
- 获取完整项目源码并进入项目根目录。确认包含 `relay/`、`web/`、`lib/access.mjs` 和 npm 锁文件。

## 一键安装或升级（推荐）

在 Ubuntu / Debian 服务器进入完整项目源码根目录，直接运行内置脚本 [`scripts/install-relay.sh`](../scripts/install-relay.sh)（首次安装传入你的 HTTPS 根地址；后续升级可省略域名参数，脚本会保留原有签名密钥和已同步的加密数据）：

```bash
sudo bash scripts/install-relay.sh https://relay.example.com
```

脚本会自动安装生产依赖、创建 `pip-relay` 系统用户、写入 [`relay/pip-relay.service.example`](../relay/pip-relay.service.example) 到 systemd 并做本机回环自检。随后只需跳到第 3 步配置 Nginx（可直接参考模板 [`relay/nginx.conf.example`](../relay/nginx.conf.example)）和 Certbot HTTPS 证书即可。

如果希望完全手动部署或自定义路径，可按下面第 2 步逐项执行。

## 2. 手动安装并启动中继

在项目根目录用普通用户安装依赖，再将中继运行文件复制到服务器目录。

```bash
npm ci --omit=dev
sudo useradd --system --user-group --shell /usr/sbin/nologin pip-relay
sudo install -d -m 0755 /opt/pip-relay/lib
sudo cp -R relay web node_modules package.json /opt/pip-relay/
sudo install -m 0644 lib/access.mjs /opt/pip-relay/lib/access.mjs
```

服务账号已存在时，可以跳过 `useradd`。第一次部署时执行以下命令生成 Cookie 签名密钥。环境文件由 root 持有，权限为 `0600`。备份并保留该密钥，替换密钥后手机需要重新配对。

```bash
sudo install -d -m 0750 /etc/pip-relay
sudo bash -c '
  set -e
  umask 077
  if [ ! -e /etc/pip-relay/relay.env ]; then
    key=$(openssl rand -hex 32)
    printf "PIP_RELAY_ORIGIN=https://relay.example.com\nPIP_RELAY_COOKIE_KEY=%s\nPORT=18776\n" "$key" \
      > /etc/pip-relay/relay.env
  fi
'
```

将 [`relay/pip-relay.service.example`](../relay/pip-relay.service.example) 保存为 `/etc/systemd/system/pip-relay.service`。如果 Node.js 装在其他系统路径，修改 `ExecStart` 中的可执行文件路径。

```ini
[Unit]
Description=Pip Relay
After=network.target

[Service]
Type=simple
User=pip-relay
Group=pip-relay
StateDirectory=pip-relay
WorkingDirectory=/opt/pip-relay
EnvironmentFile=/etc/pip-relay/relay.env
ExecStart=/usr/bin/node /opt/pip-relay/relay/server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pip-relay
sudo systemctl status pip-relay --no-pager
```

## 3. 配置 Nginx 和 HTTPS

Ubuntu 可安装 Nginx 和 Certbot 的 Nginx 插件。服务器已有 Certbot 时，沿用原安装方式。

```bash
sudo apt update
sudo apt install nginx certbot python3-certbot-nginx
```

将 [`relay/nginx.conf.example`](../relay/nginx.conf.example) 复制为 `/etc/nginx/sites-available/pip-relay`，并将其中的 `relay.example.com` 换成你的域名。Ubuntu 默认在 `http` 块中加载 `sites-enabled`。两个 `map` 和限流配置与 `server` 同级；如果同台服务器已有其他站点使用了相同的 `map` 或 `limit_req_zone` 名称，请改为不冲突的命名。

```nginx
map $http_upgrade $pip_connection_upgrade {
    default upgrade;
    ''      close;
}

map $uri $pip_entry_ip {
    default "";
    /link/connect $binary_remote_addr;
    "~^/link/[a-f0-9]{32}/claim$" $binary_remote_addr;
}

limit_req_zone $pip_entry_ip zone=pip_entry:10m rate=1r/s;

server {
    listen 80;
    server_name relay.example.com;

    location /link/ {
        limit_req zone=pip_entry burst=20 nodelay;
        limit_req_status 429;
        access_log off;
        client_max_body_size 13m;

        proxy_pass http://127.0.0.1:18776;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $pip_connection_upgrade;

        proxy_buffering off;
        proxy_read_timeout 120s;
    }

    location / {
        return 404;
    }
}
```

`proxy_pass` 保留原始 `/link/` 路径和查询参数。WebSocket 用于连接工作电脑，关闭响应缓冲可让浏览器及时收到 SSE 事件。示例只对电脑连接和手机配对提交限流，并关闭了 `/link/` 的访问日志，减少记录设备地址。

```bash
sudo ln -s /etc/nginx/sites-available/pip-relay /etc/nginx/sites-enabled/pip-relay
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx
sudo certbot --nginx --redirect -d relay.example.com
sudo certbot renew --dry-run
```

## 4. 验证并连接客户端

在服务器上请求回环地址，再从外部请求 HTTPS 地址。前两条命令都应返回 `200`，第三条用于检查 Bot 同步接口是否就绪（未创建同步仓时返回 `404` 且响应头包含 `x-pip-sync: 1`）。

```bash
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18776/link/00000000000000000000000000000000/
curl -fsS -o /dev/null -w '%{http_code}\n' https://relay.example.com/link/00000000000000000000000000000000/
curl -sS -D - -o /dev/null https://relay.example.com/link/sync/0000000000000000000000000000000000000000000000000000000000000000 | grep -iE '^(HTTP/|x-pip-sync:)'
```

1. 打开电脑端 Pip 的 **设置 → 连接**，填入 `https://relay.example.com`，点击 **测试中继** 检查 HTTPS 入口；测试成功后点击 **保存配置** → **应用连接**。
2. 如需手机公网访问，进入 **设置 → 远程设备**，开启远程访问并生成配对二维码，用手机扫码并在电脑端确认配对。换域名后需要使用新的二维码。
3. 如需在多台电脑间同步 Bot，进入 **设置 → Bot 同步** 创建或加入同步组，详情见 [Bot 同步](bot-sync.md)。

如果想让安装包默认使用自己的域名，在装有 Node.js 和 npm 的 Windows x64 构建机上，从项目根目录运行下面两条命令，输出文件为 `dist/Pip-Setup.exe`。构建通用版时省略 `-RelayOrigin` 参数。使用现有安装包时，可在「连接设置」修改地址，或清空并保存以停用中继；重启网页服务后生效。

```powershell
npm ci
.\desktop\package.ps1 -RelayOrigin https://relay.example.com
```

## 升级与备份

升级中继服务时，在服务器拉取新源码后执行（不带域名参数以保留原配置）：

```bash
sudo bash scripts/install-relay.sh
```

服务器需要备份保留的状态只有两处：

- `/etc/pip-relay/relay.env`：包含 `PIP_RELAY_ORIGIN` 和手机配对 Cookie 签名密钥 `PIP_RELAY_COOKIE_KEY`；更换该密钥会导致已配对手机需要重新扫码。
- `/var/lib/pip-relay/sync/`（或自定义的 `PIP_RELAY_DATA_DIR`）：存放端到端加密的 Bot 同步仓库密文。

## 排查问题

| 现象 | 检查项 |
| --- | --- |
| 本机测试返回连接错误 | 用 `sudo journalctl -u pip-relay -n 50 --no-pager` 查看启动日志，检查 Node.js 路径、依赖文件和环境文件。 |
| 外部 HTTPS 请求失败 | 检查 DNS、云安全组、防火墙和证书，运行 `sudo nginx -t` 检查生效配置。 |
| 网页能打开，设置页显示中继离线 | 检查工作台是否已点击「应用连接」或重启后台，以及 Nginx 是否原样转发 `/link/connect` 和 WebSocket 升级请求。 |
| 手机提交配对返回 `403` | 检查服务器的 `PIP_RELAY_ORIGIN` 是否与手机打开的 HTTPS 根地址完全一致，再在电脑上生成新的二维码。 |
| 图片上传返回 `413` 或回复长时间不刷新 | 确认前置代理均允许 13 MiB 请求体，并检查 Nginx 的 `proxy_buffering off` 设置。 |
| Bot 同步提示中继版本较旧 | 服务端缺少 `X-Pip-Sync: 1` 响应头，使用最新代码重新运行 `sudo bash scripts/install-relay.sh` 升级即可。 |
| Bot 同步返回 `503` 存储不可写 | 检查 systemd 单元是否配置了 `StateDirectory=pip-relay`，或环境变量 `PIP_RELAY_DATA_DIR` 对应目录对 `pip-relay` 用户可写。 |
| 服务器执行 `npm ci` 报 `EALLOWREMOTE` | 若使用了非官方镜像，可传入对应的 `--registry=...` 与锁文件保持一致。 |

## 公开部署前

中继会终止 TLS 并转发会话内容，应使用自己信任的服务器。手机查看会话仍受电脑端的配对和撤销控制（单台电脑最多配对 5 台本人移动设备，谨守 OpenAI 与 Google Antigravity 个人账号单用户条款，切勿多人共用）。中继默认限制最多同时接入 16 台主机（可通过 `PIP_RELAY_MAX_HOSTS` 调整），并支持在 `relay.env` 中配置 `PIP_RELAY_ALLOWED_HOSTS=<32位主机路径标识1>,<32位主机路径标识2>` 白名单，确保自建中继仅允许你本人的电脑连接。公网部署时应关注带宽和流量费用。

Bot 同步功能同样复用现有 `/link/` 反向代理入口（路径为 `/link/sync/<vaultId>`），无需修改 Nginx 配置。中继仅保存端到端加密后的密文，默认存放在 `/var/lib/pip-relay/sync`（由 `StateDirectory=pip-relay` 提供写权限，也可通过环境变量 `PIP_RELAY_DATA_DIR` 指定其他目录）。

分享项目时，确保给对方的是包含中继实现的源码版本。服务器环境文件、电脑的 `.runtime/` 和本地打包生成的 `distribution.json` 都应留在各自环境。
