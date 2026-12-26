# Telegram Cloud Drive 本地客户端 (`tcd-client`)

配合云端 Cloudflare Workers（受限轻量网页 / 图床 / 公开分享网关）使用的 Go 本地客户端引擎：

- **MTProto 直连 Telegram**：单文件最高支持 **2 GB** 上传与下载，流量完全不经过 Cloudflare Workers，支持 SOCKS5 / HTTP 代理与 Telegram 媒体专用 DC 连接池。
- **Local-First SQLite 镜像**：通过云端 `GET /api/sync` 增量同步目录树，本地浏览、搜索与 WebDAV `PROPFIND` 全部零云端请求、毫秒级响应。
- **本地 WebDAV + `Range` 流媒体**：挂载 `/dav/` 到资源管理器 / Rclone / PotPlayer / VLC / Infuse，支持任意拖动进度条（`206 Partial Content`）。

## 1. 准备与编译

需要 Go 1.24+（纯 Go 依赖，无需 CGO）：

```powershell
cd client
go build -o bin/tcd-client.exe ./cmd/tcd-client
```

## 2. 配置（双 Bot 隔离推荐）

复制示例配置为 `client/config.toml`（已加入 `.gitignore`）：

```powershell
Copy-Item config.example.toml config.toml
```

编辑 `config.toml`：
- `[cloud]`：填入云端 Worker 地址（本地联调可填 `http://127.0.0.1:8787`）与 `ADMIN_TOKEN`。
- `[telegram]`：
  - `api_id` / `api_hash`：前往 [my.telegram.org](https://my.telegram.org) 申请。
  - `bot_token`：**强烈建议使用独立的 Bot B**（与云端 Worker 的 Bot A 分开），并把 Bot B 加入同一个存储频道授予管理员权限（发消息、删消息）。
  - `storage_chat_id`：与云端 `TELEGRAM_STORAGE_CHAT_ID` 一致（例如 `-1001234567890`）。
- `[proxy]`：如需代理，可填 `socks5://127.0.0.1:1080` 或 `http://127.0.0.1:7890`。

## 3. 首次绑定私有存储频道

私有频道在 MTProto 协议下需要缓存一次 `access_hash`：

```powershell
.\bin\tcd-client.exe bind-channel
```

若几秒内未自动捕获，在存储频道中发任意一条消息（或从网页端传一个小文件），客户端会自动捕获并持久化到本地 SQLite，以后无需重复绑定。

## 4. 常用命令

```powershell
# 启动本地守护进程（Web UI + 本地 WebDAV + 流媒体代理）
.\bin\tcd-client.exe serve

# 仅以云端索引模式启动（不连接 Telegram，便于联调同步）
.\bin\tcd-client.exe serve --cloud-only

# 增量同步 / 全量重建本地镜像
.\bin\tcd-client.exe sync
.\bin\tcd-client.exe sync --full

# 离线查看目录与统计
.\bin\tcd-client.exe ls /
.\bin\tcd-client.exe status

# 创建目录 / MTProto 上传（≤2 GB）/ 下载 / 删除
.\bin\tcd-client.exe mkdir /Movies/4K
.\bin\tcd-client.exe upload D:\demo.mp4 /Movies/4K/
.\bin\tcd-client.exe download /Movies/4K/demo.mp4 D:\downloads\
.\bin\tcd-client.exe rm /Movies/4K/demo.mp4
```

启动 `serve` 后默认监听 `http://127.0.0.1:8788`：
- 本地管理界面：`http://127.0.0.1:8788/`
- 本地 WebDAV 挂载点：`http://127.0.0.1:8788/dav/`
- 播放器直连流地址：`http://127.0.0.1:8788/stream/<entry_id>`
